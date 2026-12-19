const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadDotEnv } = require("../app/env");
const { Brain } = require("../app/brain");
const { takeProviderEnvironment } = require("../app/providers");
const { Gemini } = require("../app/gemini");

test("loadDotEnv skips empty placeholders, preserves existing env, and takeProviderEnvironment isolates brain keys", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stella-env-"));
  const file = path.join(dir, ".env");
  try {
    fs.writeFileSync(
      file,
      [
        "# comment",
        "GEMINI_API_KEY=",
        'GEMINI_BRAIN_API_KEY="AIzaTestBrain123"',
        "GEMINI_BRAIN_MODEL=gemini-4-carbon # strongest model",
        "GEMINI_BRAIN_EFFORT='high'",
        "EXISTING_VAR=from-file",
      ].join("\n"),
    );
    const env = { EXISTING_VAR: "already-set", PATH: "keep" };
    loadDotEnv(file, env);
    assert.equal(env.GEMINI_API_KEY, undefined);
    assert.equal(env.GEMINI_BRAIN_API_KEY, "AIzaTestBrain123");
    assert.equal(env.GEMINI_BRAIN_MODEL, "gemini-4-carbon");
    assert.equal(env.GEMINI_BRAIN_EFFORT, "high");
    assert.equal(env.EXISTING_VAR, "already-set");

    const isolated = takeProviderEnvironment(env);
    assert.equal(isolated.GEMINI_BRAIN_API_KEY, "AIzaTestBrain123");
    assert.equal(isolated.GEMINI_BRAIN_MODEL, "gemini-4-carbon");
    assert.equal(isolated.GEMINI_BRAIN_EFFORT, "high");
    assert.equal(env.GEMINI_BRAIN_API_KEY, undefined);
    assert.equal(env.PATH, "keep");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Brain sends high-reasoning Gemini request with screenshot and falls back on 429/503/404", async () => {
  const seen = [];
  const brain = new Brain("AIzaTestBrainKey", {
    model: "gemini-4-neon",
    effort: "high",
    request: async (url, init) => {
      const body = JSON.parse(init.body);
      seen.push({ url, model: body.model, effort: body.reasoning_effort });
      if (body.model === "gemini-4-neon") {
        return new Response("quota exceeded", { status: 429 });
      }
      if (body.model === "gemini-4-hydrogen") {
        return new Response("high demand", { status: 503 });
      }
      return Response.json({
        choices: [{ message: { content: "1. Click editor at 500,500\n2. Type code" } }],
      });
    },
  });
  const plan = await brain.think({
    goal: "Write and run C++ code",
    frame: "data:image/jpeg;base64,Ymx1ZQ==",
    hints: '[["button","Run",700,200]]',
  });
  assert.match(plan, /Click editor/);
  assert.equal(seen.length, 3);
  assert.equal(seen[0].model, "gemini-4-neon");
  assert.equal(seen[0].effort, "high");
  assert.equal(seen[1].model, "gemini-4-hydrogen");
  assert.equal(seen[2].model, "gemini-3.8-flash");

  // Cached fallback is reused directly on next call.
  await brain.think({ goal: "Next step" });
  assert.equal(seen.length, 4);
  assert.equal(seen[3].model, "gemini-3.8-flash");
});

test("Gemini Live exposes plan_task when Brain is active and auto-escalates failed actions", async () => {
  const brainCalls = [];
  const sent = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.listeners = new Map();
      queueMicrotask(() => {
        this.emit("open");
      });
    }
    on(event, fn) {
      this.listeners.set(event, fn);
    }
    emit(event, payload) {
      this.listeners.get(event)?.(payload);
    }
    send(raw) {
      sent.push(JSON.parse(raw));
    }
    close() {
      this.readyState = 3;
    }
  }
  const blue = "data:image/jpeg;base64,Ymx1ZQ==";
  let ws;
  const bot = new Gemini(
    "AIzaLiveKey",
    {
      provider: "gemini",
      model: "gemini-4-live",
      preferences: "",
      frame: async () => blue,
      arm() {},
      cancel() {},
      done() {},
      error(m) {
        throw Error(m);
      },
      status() {},
      act: async () => "The click step did not work: No visible change.",
      brain: async (req) => {
        brainCalls.push(req);
        return "Click Run at 720, 210";
      },
    },
    function Socket(url) {
      ws = new FakeWS(url);
      return ws;
    },
  );
  const asking = bot.ask("Run the code");
  await new Promise((r) => setTimeout(r, 10));
  const setup = sent[0].setup;
  assert.equal(setup.tools[0].functionDeclarations.length, 2);
  assert.equal(setup.tools[0].functionDeclarations[1].name, "plan_task");
  ws.emit("message", Buffer.from(JSON.stringify({ setupComplete: {} })));
  await asking;

  // Explicit plan_task call
  await bot.receive({
    calls: [{ id: "p1", name: "plan_task", args: { goal: "Run C++ code" } }],
  });
  assert.equal(brainCalls.length, 1);
  assert.equal(brainCalls[0].goal, "Run C++ code");
  assert.match(
    sent.at(-1).toolResponse.functionResponses[0].response.output,
    /Click Run at 720, 210/,
  );

  // Automatic brain escalation on failed desktop step
  await bot.receive({
    calls: [{ id: "d1", name: "desktop", args: { steps: [{ action: "click", x: 500, y: 500 }] } }],
  });
  assert.equal(brainCalls.length, 2);
  const toolOut = sent.at(-1).toolResponse.functionResponses[0].response.output;
  assert.match(toolOut, /Gemini Brain Guidance/);
  assert.match(toolOut, /Click Run at 720, 210/);
  bot.close();
});
