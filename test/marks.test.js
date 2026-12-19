const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { validate } = require("../app/commands");
const { Guard, Changed, needsReview, mutates } = require("../app/controls/guard");
const { Access } = require("../app/controls/platform");
const { controlMap, numberControls, markBoxes, hints } = require("../app/controls/map");
const { Gemini } = require("../app/gemini");
const { liveModels } = require("../app/providers");

const bounds = { x: 0, y: 0, width: 1000, height: 1000 };
const controls = [
  { id: "a".repeat(64), role: "listitem", name: "About", x: 100, y: 200, width: 120, height: 40 },
  { id: "b".repeat(64), role: "button", name: "Home", x: 100, y: 100, width: 120, height: 40 },
];

test("click_id validates id, optional button and count, and stays reviewed & mutating", () => {
  assert.deepEqual(
    validate([{ action: "click_id", id: 1, effect: "none" }]),
    [{ action: "click_id", id: 1, effect: "none" }],
  );
  assert.deepEqual(
    validate([{ action: "click_id", id: 2, button: "right", count: 1, effect: "none" }]),
    [{ action: "click_id", id: 2, button: "right", count: 1, effect: "none" }],
  );
  assert.deepEqual(
    validate([{ action: "click_id", id: 3, count: 2, effect: "none" }]),
    [{ action: "click_id", id: 3, count: 2, effect: "none" }],
  );
  assert.throws(() => validate([{ action: "click_id", id: 0, effect: "none" }]), /Invalid control id/);
  assert.throws(() => validate([{ action: "click_id", id: 1.5, effect: "none" }]), /Invalid control id/);
  assert.throws(() => validate([{ action: "click_id", id: 201, effect: "none" }]), /Invalid control id/);
  assert.throws(() => validate([{ action: "click_id", id: 1, button: "middle", effect: "none" }]), /Invalid mouse button/);
  assert.throws(() => validate([{ action: "click_id", id: 1, count: 3, effect: "none" }]), /Invalid click count/);
  assert.throws(() => validate([{ action: "click_id", id: 1, button: "right", count: 2, effect: "none" }]), /double right-click/);
  assert.equal(needsReview({ action: "click_id", id: 1 }), true);
  assert.equal(mutates({ action: "click_id", id: 1 }), true);
});

test("numberControls and markBoxes match hints order and keep names/native IDs out of markBoxes", () => {
  const list = controlMap({ window: "w", controls }, bounds);
  const numbered = numberControls(list);
  const boxes = markBoxes(numbered);
  const rows = JSON.parse(hints(list).slice(hints(list).indexOf("[[")));
  assert.equal(numbered.length, 2);
  // Home (y=100) comes before About (y=200)
  assert.equal(numbered[0].name, "Home");
  assert.equal(numbered[0].id, 1);
  assert.equal(numbered[1].name, "About");
  assert.equal(numbered[1].id, 2);
  assert.deepEqual(rows.map((r) => r.slice(0, 3)), [
    [1, "button", "Home"],
    [2, "listitem", "About"],
  ]);
  for (const box of boxes) {
    assert.deepEqual(Object.keys(box).sort(), ["h", "id", "left", "top", "w"]);
  }
});

test("Guard.resolveId resolves valid IDs to center clicks and rejects unknown or stale IDs", async () => {
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access({ snapshot: () => ({ window: "w", controls }), matches: () => true }, 120),
    read: async () => "clean-frame",
    patchMatches: (a, b) => a === b,
    approve: async () => true,
    showLabel: () => {},
    delay: async () => {},
    reviewMode: () => "never",
  });
  await guard.observe("clean-frame", true);
  const resolved = guard.resolveId({ action: "click_id", id: 2, effect: "none" });
  assert.equal(resolved.action, "click");
  assert.equal(resolved.target, "About");
  assert.equal(resolved.x, 160);
  assert.equal(resolved.y, 220);
  assert.equal("id" in resolved, false);

  const dbl = guard.resolveId({ action: "click_id", id: 1, count: 2, effect: "none" });
  assert.equal(dbl.action, "double_click");
  assert.equal(dbl.target, "Home");

  const right = guard.resolveId({ action: "click_id", id: 1, button: "right", effect: "none" });
  assert.equal(right.action, "right_click");

  assert.throws(
    () => guard.resolveId({ action: "click_id", id: 99, effect: "none" }),
    (e) => e instanceof Changed && /Unknown control id 99/.test(e.message),
  );

  // Guard's clean frame is separate from any mark box lookup.
  assert.equal(guard.observation.frame, "clean-frame");
  assert.equal(guard.latestMarks("other-frame").length, 0);
  assert.equal(guard.latestMarks("clean-frame").length, 2);

  // After a screen-mutating action invalidates the map, resolveId rejects stale IDs.
  await guard.after({ action: "click", x: 160, y: 220 }, false);
  assert.throws(
    () => guard.resolveId({ action: "click_id", id: 2, effect: "none" }),
    (e) => e instanceof Changed && /No current numbered controls/.test(e.message),
  );
});

test("Gemini sends annotated frame to model while keeping screen.previous clean", async () => {
  const sent = [];
  const cleanFrame = "data:image/jpeg;base64,Q0xFQU4=";
  const markedFrame = "data:image/jpeg;base64,TUFSS0VE";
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
      frame: async () => cleanFrame,
      observe: async () => "Untrusted screen data only. Controls: [[1,\"button\",\"Home\",160,120]]",
      annotate: async (frame) => {
        assert.equal(frame, cleanFrame);
        return markedFrame;
      },
      act: async () => "Executed",
      done: () => {},
      error: () => {},
      status: () => {},
      cancel: () => {},
      arm: () => {},
    },
    FakeSocket,
  );
  await bot.ask("Open About");
  assert.equal(bot.screen.previous, cleanFrame);
  const turn = sent.find((m) => m.clientContent);
  assert.equal(
    turn.clientContent.turns[0].parts[0].inlineData.data,
    "TUFSS0VE",
  );
  assert.notEqual(
    turn.clientContent.turns[0].parts[0].inlineData.data,
    "Q0xFQU4=",
  );
  bot.close();
});
