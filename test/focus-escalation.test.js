const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { appMatchesFront } = require("../app/launcher");
const { Guard } = require("../app/controls/guard");
const { Access } = require("../app/controls/platform");
const { Gemini } = require("../app/gemini");
const { liveModels } = require("../app/providers");

test("appMatchesFront recognizes Settings and common apps on Windows", () => {
  assert.equal(appMatchesFront("settings", { id: "SystemSettings.exe", name: "Settings" }), true);
  assert.equal(appMatchesFront("settings", { id: "ApplicationFrameHost.exe", name: "Settings" }), true);
  assert.equal(appMatchesFront("chrome", { id: "chrome.exe", name: "Google Chrome" }), true);
  assert.equal(appMatchesFront("vscode", { id: "Code.exe", name: "Visual Studio Code" }), true);
  assert.equal(appMatchesFront("settings", { id: "chrome.exe", name: "Google Chrome" }), false);
  assert.equal(appMatchesFront("", { id: "SystemSettings.exe", name: "Settings" }), false);
  assert.equal(appMatchesFront("settings", null), false);
});

test("Guard.after with focused=true does not mark unverified or say No visible change", async () => {
  const guard = new Guard({
    bounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    access: new Access({ snapshot: () => null, matches: () => false }, 120),
    read: async () => "same-frame",
    patchMatches: (a, b) => a === b,
    approve: async () => true,
    showLabel: () => {},
    delay: async () => {},
    reviewMode: () => "never",
  });
  await guard.observe("same-frame");
  const out = await guard.after(
    { action: "open_app", text: "settings" },
    false,
    async () => {},
    { focused: true },
  );
  assert.equal(out, "");
  assert.equal(guard.unverified, false);
  assert.equal(guard.retry, null);
  assert.equal(guard.takeFrame(), "same-frame");
});

test("Gemini never auto-escalates on Focused or first No visible change, and enforces 15s gap", async (t) => {
  let brainCalls = 0;
  let nextOutput = "Focused settings. It is already in front.";
  class FakeSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      queueMicrotask(() => {
        this.emit("open");
        this.emit("message", JSON.stringify({ setupComplete: {} }));
      });
    }
    send() {}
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
      act: async () => nextOutput,
      brain: async () => {
        brainCalls++;
        return "Brain advice " + brainCalls;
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
  t.after(() => bot.close());
  await bot.ask("Open Settings and go to About");

  const call = async (id, steps) => {
    bot.ws.emit(
      "message",
      JSON.stringify({
        toolCall: { functionCalls: [{ id, name: "desktop", args: { steps } }] },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    bot.ws.emit("message", JSON.stringify({ serverContent: { turnComplete: true } }));
  };

  // Focused result with "No visible change" must never escalate.
  nextOutput = "Focused settings No visible change.";
  await call("f1", [{ action: "open_app", text: "settings", effect: "none" }]);
  await call("w1", [{ action: "wait", effect: "none" }]);
  await call("f2", [{ action: "open_app", text: "settings", effect: "none" }]);
  assert.equal(brainCalls, 0);

  // First click failure must not escalate.
  nextOutput = "No visible change near the click.";
  await call("c1", [{ action: "click", x: 100, y: 100, target: "Home", effect: "none" }]);
  assert.equal(brainCalls, 0);

  // Second consecutive failure of the same step DOES escalate.
  await call("w2", [{ action: "wait", effect: "none" }]);
  await call("c2", [{ action: "click", x: 100, y: 100, target: "Home", effect: "none" }]);
  assert.equal(brainCalls, 1);

  // Another repeated failure inside the 15s gap must NOT escalate again.
  await call("d1", [{ action: "click", x: 200, y: 200, target: "Other", effect: "none" }]);
  await call("w3", [{ action: "wait", effect: "none" }]);
  await call("d2", [{ action: "click", x: 200, y: 200, target: "Other", effect: "none" }]);
  assert.equal(brainCalls, 1);
});
