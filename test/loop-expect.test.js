const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { validate } = require("../app/commands");
const { checkExpect } = require("../app/controls/expect");
const { Gemini } = require("../app/gemini");
const { liveModels } = require("../app/providers");

function setupGemini(t, opts = {}) {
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
  const bot = new Gemini(
    "AIza-test",
    {
      provider: "gemini",
      model: liveModels.gemini[0],
      preferences: "",
      frame: async () => "data:image/jpeg;base64,QUJD",
      observe: async () => "",
      front: () => ({ id: "settings.exe", name: "Settings" }),
      done: () => {},
      error: (e) => {
        throw Error(e);
      },
      status: () => {},
      cancel: () => {},
      arm: () => {},
      ...opts,
      act: async (steps) => {
        actions.push(steps);
        return opts.act ? opts.act(steps, actions.length) : "The screen changed.";
      },
    },
    FakeSocket,
  );
  t.after(() => bot.close());
  return { bot, sent, actions };
}

const flush = () => new Promise((r) => setTimeout(r, 15));

test("loop of unchanged clicks is blocked on the 3rd attempt", async (t) => {
  const { bot, sent, actions } = setupGemini(t, {
    act: async () => "No visible change near the click. Do not repeat.",
  });
  await bot.ask("Open About in Settings");
  const sendCall = async (id, steps) => {
    bot.ws.emit(
      "message",
      JSON.stringify({
        toolCall: { functionCalls: [{ id, name: "desktop", args: { steps } }] },
      }),
    );
    await flush();
    bot.ws.emit("message", JSON.stringify({ serverContent: { turnComplete: true } }));
  };
  const home = { action: "click_id", id: 1, effect: "none" };
  // Interleave with wait so consecutive deep-equal repeat check does not hide loop tracking.
  await sendCall("c1", [home]);
  await sendCall("w1", [{ action: "wait", effect: "none" }]);
  await sendCall("c2", [home]);
  await sendCall("w2", [{ action: "wait", effect: "none" }]);
  await sendCall("c3", [home]);

  assert.equal(actions.filter((s) => s[0].action === "click_id").length, 2);
  const out = sent.at(-1).toolResponse.functionResponses[0].response.output;
  assert.match(out, /Loop blocked/);
  assert.match(out, /DIFFERENT strategy/);
});

test("mixed batch is blocked if ANY step is over its failure limit", async (t) => {
  const { bot, sent, actions } = setupGemini(t, {
    act: async (steps) =>
      steps[0].action === "click"
        ? "No visible change near the click."
        : "The screen changed.",
  });
  await bot.ask("Navigate Settings");
  const sendCall = async (id, steps) => {
    bot.ws.emit(
      "message",
      JSON.stringify({
        toolCall: { functionCalls: [{ id, name: "desktop", args: { steps } }] },
      }),
    );
    await flush();
    bot.ws.emit("message", JSON.stringify({ serverContent: { turnComplete: true } }));
  };
  const bad = { action: "click", x: 100, y: 100, target: "Home", effect: "none" };
  const fresh = { action: "scroll", dy: 300, effect: "none" };
  await sendCall("1", [bad]);
  await sendCall("w1", [{ action: "wait", effect: "none" }]);
  await sendCall("2", [bad]);
  await sendCall("w2", [{ action: "wait", effect: "none" }]);
  const beforeCount = actions.length;
  await sendCall("3", [fresh, bad]);
  assert.equal(actions.length, beforeCount);
  assert.match(
    sent.at(-1).toolResponse.functionResponses[0].response.output,
    /Loop blocked/,
  );
});

test("4th total attempt of the same click triggers auto-Brain", async (t) => {
  let brainCalls = 0;
  const { bot, sent } = setupGemini(t, {
    act: async () => "The screen changed.",
    brain: async () => {
      brainCalls++;
      return "Try using the search box instead.";
    },
  });
  await bot.ask("Click item repeatedly");
  const sendCall = async (id, steps) => {
    bot.ws.emit(
      "message",
      JSON.stringify({
        toolCall: { functionCalls: [{ id, name: "desktop", args: { steps } }] },
      }),
    );
    await flush();
    bot.ws.emit("message", JSON.stringify({ serverContent: { turnComplete: true } }));
  };
  const btn = { action: "click_id", id: 3, effect: "none" };
  for (let i = 1; i <= 4; i++) {
    await sendCall("c" + i, [btn]);
    await sendCall("w" + i, [{ action: "wait", effect: "none" }]);
  }
  await sendCall("c5", [btn]);
  assert.ok(brainCalls >= 1);
  assert.match(
    sent.at(-1).toolResponse.functionResponses[0].response.output,
    /Try using the search box instead/,
  );
});

test("commands.validate accepts valid expect conditions and rejects empty/invalid ones", () => {
  assert.deepEqual(
    validate([
      {
        action: "click_id",
        id: 2,
        expect: { text_visible: "About your PC", window_title_contains: "Settings" },
        effect: "none",
      },
    ])[0].expect,
    { text_visible: "About your PC", window_title_contains: "Settings" },
  );
  assert.throws(
    () => validate([{ action: "wait", expect: {}, effect: "none" }]),
    /Invalid expect condition/,
  );
  assert.throws(
    () => validate([{ action: "wait", expect: "Settings", effect: "none" }]),
    /Invalid expect condition/,
  );
});

test("checkExpect handles pass, fail, title check, and OCR-unavailable gracefully", async () => {
  const pass = await checkExpect(
    { text_visible: "About your PC", window_title_contains: "Settings" },
    {
      frame: "data:image/jpeg;base64,QUJD",
      activeTitle: () => "Windows Settings",
      readOcr: async () => ({
        words: [{ text: "About" }, { text: "your" }, { text: "PC" }],
      }),
    },
  );
  assert.equal(pass.ok, true);

  const failText = await checkExpect(
    { text_visible: "About your PC" },
    {
      frame: "data:image/jpeg;base64,QUJD",
      readOcr: async () => ({ words: [{ text: "Home" }, { text: "System" }] }),
    },
  );
  assert.equal(failText.ok, false);
  assert.equal(failText.message, 'Expected "About your PC" not visible.');

  const failTitle = await checkExpect(
    { window_title_contains: "Settings" },
    { activeTitle: () => "Google Chrome" },
  );
  assert.equal(failTitle.ok, false);
  assert.equal(failTitle.message, 'Expected "Settings" not visible.');

  const noOcr = await checkExpect(
    { text_visible: "About your PC" },
    {
      frame: "data:image/jpeg;base64,QUJD",
      readOcr: async () => null,
    },
  );
  assert.equal(noOcr.ok, true);
  assert.equal(noOcr.skippedOcr, true);
  assert.match(noOcr.message, /OCR unavailable/);
});
