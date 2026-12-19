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

test("Brain sends reasoning request with screenshot and falls back on 429/503/404", async () => {
  const seen = [];
  let clock = 1000;
  const sleeps = [];
  const brain = new Brain("AIzaTestBrainKey", {
    model: "gemini-4-neon",
    effort: "medium",
    now: () => clock,
    jitter: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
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
  // neon (429), hydrogen (503), hydrogen (503 retry), flash (200)
  assert.equal(seen.length, 4);
  assert.deepEqual(sleeps, [800]);
  assert.equal(seen[0].model, "gemini-4-neon");
  assert.equal(seen[0].effort, "medium");
  assert.equal(seen[1].model, "gemini-4-hydrogen");
  assert.equal(seen[2].model, "gemini-4-hydrogen");
  assert.equal(seen[3].model, "gemini-3.8-flash");

  // Cached fallback is reused directly on next call.
  await brain.think({ goal: "Next step" });
  assert.equal(seen.length, 5);
  assert.equal(seen[4].model, "gemini-3.8-flash");
});

test("Brain circuit breaker honors Retry-After, blocks zero-fetch when all blocked, and recovers", async () => {
  const { parseRetryAfter, DEFAULT_EFFORT, RATE_LIMIT_MAX_MS } = require("../app/brain");
  assert.equal(DEFAULT_EFFORT, "medium");
  assert.equal(parseRetryAfter("90", 0), 90_000);
  const futureDate = new Date(10_000 + 45_000).toUTCString();
  assert.equal(parseRetryAfter(futureDate, 10_000), 45_000);
  assert.equal(parseRetryAfter("invalid", 0), null);

  let clock = 0;
  let fetches = 0;
  const statuses = [];
  const brain = new Brain("AIzaTestBrainKey", {
    model: "gemini-4-hydrogen",
    now: () => clock,
    jitter: () => 0,
    sleep: async (ms) => {
      clock += ms;
    },
    onStatus: (s) => statuses.push(s),
    request: async (_url, init) => {
      fetches++;
      const body = JSON.parse(init.body);
      if (clock < 120_000) {
        if (body.model === "gemini-4-hydrogen") {
          return new Response("limited", {
            status: 429,
            headers: { "Retry-After": "90" },
          });
        }
        return new Response("busy", { status: 503 });
      }
      return Response.json({
        choices: [{ message: { content: "Recovered plan" } }],
      });
    },
  });

  // First call: hydrogen 429 (blocked 90s), flash 503 x2 (blocked 20s) -> returns structured blocked result.
  const first = await brain.think({ goal: "Do task" });
  assert.equal(first.status, "brain_unavailable");
  assert.equal(first.reason, "rate_limited");
  assert.equal(fetches, 3);
  assert.match(first.message, /rate limited/i);
  assert.ok(statuses.includes("Brain busy, continuing without it"));

  // Second call during block window: ZERO network calls!
  clock += 5_000;
  const second = await brain.think({ goal: "Do task again" });
  assert.equal(second.status, "brain_unavailable");
  assert.equal(second.reason, "rate_limited");
  assert.equal(fetches, 3);

  // After 20s, flash recovers first (hydrogen still blocked until 90s).
  clock = 125_000;
  const recovered = await brain.think({ goal: "Try after recovery" });
  assert.equal(recovered, "Recovered plan");
  assert.equal(fetches, 4);
  assert.ok(RATE_LIMIT_MAX_MS === 5 * 60_000);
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
  assert.equal(setup.tools[0].functionDeclarations.length, 4);
  assert.equal(setup.tools[0].functionDeclarations[1].name, "plan_task");
  assert.equal(setup.tools[0].functionDeclarations[2].name, "remember");
  assert.equal(setup.tools[0].functionDeclarations[3].name, "task_state");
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

  // First failed desktop step must NOT auto-escalate Brain (conservative escalation).
  await bot.receive({
    calls: [{ id: "d1", name: "desktop", args: { steps: [{ action: "click", x: 500, y: 500 }] } }],
  });
  assert.equal(brainCalls.length, 1);

  // Interleave with wait so consecutive duplicate check lets the 2nd failure execute.
  await bot.receive({
    calls: [{ id: "w1", name: "desktop", args: { steps: [{ action: "wait" }] } }],
  });
  await bot.receive({
    calls: [{ id: "d2", name: "desktop", args: { steps: [{ action: "click", x: 500, y: 500 }] } }],
  });
  assert.equal(brainCalls.length, 2);
  const toolOut = sent.at(-1).toolResponse.functionResponses[0].response.output;
  assert.match(toolOut, /Gemini Brain Guidance/);
  assert.match(toolOut, /Click Run at 720, 210/);
  bot.close();
});

test("Brain includes taskState, attempt log, and previous advice in prompt", async () => {
  let sentText = "";
  const brain = new Brain("AIzaTestBrainKey", {
    model: "gemini-4-hydrogen",
    request: async (_url, init) => {
      const body = JSON.parse(init.body);
      sentText = body.messages[1].content[0].text;
      return Response.json({
        choices: [{ message: { content: "1. Use click_id 14 to open About." } }],
      });
    },
  });
  await brain.think({
    goal: "Find PC specs",
    context: "Stuck on Settings Home",
    taskState: "Goal: Find PC specs\nFacts:\n  - os: Windows 11",
    history: [
      { step: "click:target:home", target: "Home", outcome: "unchanged", result: "No visible change" },
    ],
    previousAdvice: ["Type 'about' in search box."],
    hints: '[[14,"listitem","About",200,300]]',
  });
  assert.match(sentText, /Task state:/);
  assert.match(sentText, /os: Windows 11/);
  assert.match(sentText, /Attempt log/);
  assert.match(sentText, /click:target:home/);
  assert.match(sentText, /Previous Brain advice:/);
  assert.match(sentText, /Type 'about'/);
});

test("Brain falls back cleanly when first model times out within total budget", async () => {
  const models = [];
  const brain = new Brain("AIzaTestBrainKey", {
    model: "gemini-4-hydrogen",
    firstModelMs: 60,
    totalBudgetMs: 500,
    request: async (_url, init) => {
      const body = JSON.parse(init.body);
      models.push(body.model);
      if (body.model === "gemini-4-hydrogen") {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 400);
          init.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(init.signal.reason || Error("aborted"));
          });
        });
        return new Response("too late", { status: 504 });
      }
      return Response.json({
        choices: [{ message: { content: "Use fallback plan." } }],
      });
    },
  });
  const plan = await brain.think({ goal: "Test fallback" });
  assert.equal(plan, "Use fallback plan.");
  assert.deepEqual(models, ["gemini-4-hydrogen", "gemini-3.8-flash"]);
});

test("Gemini Brain heartbeat keeps session alive and clears on success, error, and barge", async () => {
  const sent = [];
  class FakeWS {
    constructor() {
      this.readyState = 1;
      this.listeners = new Map();
      queueMicrotask(() => this.emit("open"));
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
  let mode = "ok";
  let releaseAbort;
  const bot = new Gemini(
    "AIzaLiveKey",
    {
      provider: "gemini",
      model: "gemini-4-live",
      preferences: "",
      frame: async () => "data:image/jpeg;base64,Ymx1ZQ==",
      arm() {},
      cancel() {},
      done() {},
      error() {},
      status() {},
      act: async () => "Executed",
      brain: async (req) => {
        if (mode === "ok") {
          assert.ok(req.taskState.includes("Test heartbeat"));
          assert.ok(Array.isArray(req.history));
          assert.ok(Array.isArray(req.previousAdvice));
          return "Plan OK";
        }
        if (mode === "error") throw Error("rate limit");
        await new Promise((resolve) => {
          releaseAbort = resolve;
          req.signal.addEventListener("abort", resolve, { once: true });
        });
        return "";
      },
    },
    FakeWS,
  );
  let ws;
  const orig = bot.Socket;
  bot.Socket = function Socket() {
    ws = new orig();
    return ws;
  };
  const asking = bot.ask("Test heartbeat");
  await new Promise((r) => setTimeout(r, 10));
  ws.emit("message", Buffer.from(JSON.stringify({ setupComplete: {} })));
  await asking;

  // Success path clears heartbeat.
  await bot.receive({ calls: [{ id: "h1", name: "plan_task", args: { goal: "Test" } }] });
  assert.equal(bot.brainHeartbeat, null);

  // Error path returns structured brain_unavailable message and clears heartbeat.
  mode = "error";
  await bot.receive({ calls: [{ id: "h2", name: "plan_task", args: { goal: "Test" } }] });
  assert.equal(bot.brainHeartbeat, null);
  const errOut = sent.at(-1).toolResponse.functionResponses[0].response.output;
  assert.match(errOut, /brain_unavailable/);
  assert.match(errOut, /rate limit/);

  // Barge-in clears heartbeat immediately.
  mode = "hang";
  const pending = bot.receive({ calls: [{ id: "h3", name: "plan_task", args: { goal: "Test" } }] });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(bot.brainHeartbeat);
  bot.barge();
  assert.equal(bot.brainHeartbeat, null);
  releaseAbort?.();
  await pending;
  bot.close();
});
