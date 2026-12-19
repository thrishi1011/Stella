const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  TaskState,
  MAX_FACTS,
  MAX_VALUE_CHARS,
  MAX_LOG,
  MAX_SUMMARY_CHARS,
} = require("../app/task-state");
const { Gemini } = require("../app/gemini");
const { liveModels } = require("../app/providers");
const { google, router } = require("../app/gemini-wire");

test("TaskState enforces fact caps, value length caps, ring buffer, and secret filtering", () => {
  const ts = new TaskState();
  ts.setGoal("Open Settings, go to About, memorize specs, find best local model");
  ts.setPlan(["Open Settings", "Go to About", "Memorize specs", "Search HF"]);
  ts.updatePhase({ index: 1, status: "done", note: "Settings opened" });
  ts.updatePhase({ index: 2, status: "active" });

  // Normal PC specs are accepted.
  assert.equal(ts.remember("pc_ram", "16.0 GB DDR5 5600 MT/s").saved, true);
  assert.equal(ts.remember("pc_cpu", "Intel Core i7-13700H").saved, true);

  // Obvious secrets are rejected.
  assert.equal(ts.remember("bad", "sk-1234567890abcdef").saved, false);
  assert.equal(ts.remember("bad2", "api_key: xyz123").saved, false);

  // Value length capped.
  ts.remember("long", "x".repeat(MAX_VALUE_CHARS + 100));
  assert.equal(ts.facts.get("long").length, MAX_VALUE_CHARS);

  // Fact count capped (evicts oldest).
  for (let i = 0; i < MAX_FACTS + 5; i++) ts.remember("k" + i, "v" + i);
  assert.equal(ts.facts.size, MAX_FACTS);
  assert.equal(ts.facts.has("pc_ram"), false);

  // Action log ring buffer capped.
  for (let i = 0; i < MAX_LOG + 10; i++) {
    ts.recordAction({ step: "click:" + i, outcome: "changed" });
  }
  assert.equal(ts.log.length, MAX_LOG);
  assert.equal(ts.recentLog(8).length, 8);
  assert.equal(ts.recentLog(8).at(-1).step, "click:" + (MAX_LOG + 9));

  // Summary stays <= MAX_SUMMARY_CHARS.
  const summary = ts.summary();
  assert.ok(summary.length <= MAX_SUMMARY_CHARS);
  assert.match(summary, /Goal:/);
  assert.match(summary, /Phases:/);
  assert.match(summary, /\[x\] Open Settings/);
  assert.match(summary, /\[>\] Go to About/);
  assert.match(summary, /Facts:/);
  assert.match(summary, /Recent:/);
});

test("TaskState reset clears phases/log/failures and keeps facts only when requested", () => {
  const ts = new TaskState();
  ts.setGoal("Old goal");
  ts.setPlan(["Step 1"]);
  ts.remember("pc_ram", "32 GB");
  ts.recordFailure("click:Home");
  ts.reset("New goal", { keepFacts: true });
  assert.equal(ts.goal, "New goal");
  assert.equal(ts.phases.length, 0);
  assert.equal(ts.getFailures("click:Home"), 0);
  assert.equal(ts.facts.get("pc_ram"), "32 GB");

  ts.reset("Fresh goal", { keepFacts: false });
  assert.equal(ts.facts.size, 0);
});

test("gemini-wire declares remember and task_state on both google and router wires", () => {
  const gSetup = google("AIza-test", liveModels.gemini[0], "", { hasBrain: true }).setup();
  const gNames = gSetup.setup.tools[0].functionDeclarations.map((d) => d.name);
  assert.ok(gNames.includes("desktop"));
  assert.ok(gNames.includes("plan_task"));
  assert.ok(gNames.includes("remember"));
  assert.ok(gNames.includes("task_state"));

  const rSetup = router("sk-or-test", "google/gemini-2.5-flash", "").setup();
  const rNames = rSetup.session.tools.map((t) => t.name);
  assert.ok(rNames.includes("desktop"));
  assert.ok(rNames.includes("remember"));
  assert.ok(rNames.includes("task_state"));
});

test("Gemini handles remember and task_state locally without desktop actions and appends summary to tool results", async () => {
  const sent = [];
  const actions = [];
  class FakeSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      queueMicrotask(() => {
        this.emit("open");
        this.emit("message", JSON.stringify({ setupComplete: {} }));
      });
    }
    send(data) {
      sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  }
  const flush = () => new Promise((r) => setTimeout(r, 15));
  const bot = new Gemini(
    "AIza-test",
    {
      provider: "gemini",
      model: liveModels.gemini[0],
      preferences: "",
      frame: async () => "data:image/jpeg;base64,QUJD",
      observe: async () => "",
      act: async (steps) => {
        actions.push(steps);
        return "The screen changed.";
      },
      done: () => {},
      error: (e) => {
        throw Error(e);
      },
      status: () => {},
      cancel: () => {},
      arm: () => {},
    },
    FakeSocket,
  );
  await bot.ask("Check PC specs");
  bot.ws.emit(
    "message",
    JSON.stringify({
      toolCall: {
        functionCalls: [
          {
            id: "plan-1",
            name: "task_state",
            args: { action: "set_plan", phases: ["Open Settings", "Read specs"] },
          },
          {
            id: "mem-1",
            name: "remember",
            args: { key: "pc_ram", value: "16 GB" },
          },
        ],
      },
    }),
  );
  await flush();
  assert.equal(actions.length, 0);
  const stateResp = sent.at(-1).toolResponse.functionResponses;
  assert.equal(stateResp.length, 2);
  assert.equal(stateResp[0].scheduling, undefined);
  assert.match(stateResp[1].response.output, /Saved pc_ram: 16 GB/);
  assert.match(stateResp[1].response.output, /\[Task state\]/);
  assert.match(stateResp[1].response.output, /pc_ram: 16 GB/);

  // Subsequent desktop tool result also carries the task state summary.
  bot.ws.emit(
    "message",
    JSON.stringify({
      toolCall: {
        functionCalls: [
          {
            id: "desk-1",
            name: "desktop",
            args: { steps: [{ action: "wait", effect: "none" }] },
          },
        ],
      },
    }),
  );
  await flush();
  assert.equal(actions.length, 1);
  const deskResp = sent.at(-1).toolResponse.functionResponses[0].response.output;
  assert.match(deskResp, /\[Task state\]/);
  assert.match(deskResp, /pc_ram: 16 GB/);
  assert.match(deskResp, /Open Settings/);

  // "continue" keeps facts across turns.
  await bot.ask("continue");
  const contText = sent.at(-1).clientContent.turns[0].parts[1].text;
  assert.match(contText, /pc_ram: 16 GB/);
  bot.close();
});
