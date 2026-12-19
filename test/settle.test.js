const test = require("node:test");
const assert = require("node:assert/strict");
const { waitForStable, settleLimits } = require("../app/controls/settle");
const { Guard } = require("../app/controls/guard");
const { Access } = require("../app/controls/platform");
const { validate } = require("../app/commands");

const bounds = { x: 0, y: 0, width: 1200, height: 800 };
const click = { action: "click", x: 500, y: 500 };

test("waitForStable waits through unchanged frames until screen changes and stabilizes", async () => {
  const frames = ["A", "A", "B", "B", "B"];
  let idx = 0;
  let clock = 0;
  const result = await waitForStable({
    read: async () => frames[Math.min(idx++, frames.length - 1)],
    baseline: "A",
    minMs: 250,
    maxMs: 2500,
    intervalMs: 120,
    stableFrames: 2,
    delay: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  assert.equal(result.frame, "B");
  assert.equal(result.stable, true);
  assert.ok(result.elapsedMs >= 250 && result.elapsedMs < 2500);
});

test("waitForStable stays until maxMs when screen never changes", async () => {
  let clock = 0;
  const result = await waitForStable({
    read: async () => "A",
    baseline: "A",
    minMs: 250,
    maxMs: 2500,
    intervalMs: 120,
    stableFrames: 2,
    delay: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  assert.equal(result.frame, "A");
  assert.equal(result.stable, true);
  assert.equal(result.elapsedMs, 2500);
});

test("waitForStable respects abort signal and calls takeover check", async () => {
  const controller = new AbortController();
  let checks = 0;
  let clock = 0;
  await assert.rejects(
    waitForStable({
      read: async () => "A",
      baseline: "A",
      intervalMs: 120,
      maxMs: 2500,
      signal: controller.signal,
      check: async () => {
        checks += 1;
        if (checks === 3) controller.abort();
      },
      delay: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    }),
    { name: "AbortError" },
  );
  assert.equal(checks, 3);
});

test("waitForStable propagates takeover errors from check()", async () => {
  let checks = 0;
  let clock = 0;
  await assert.rejects(
    waitForStable({
      read: async () => "A",
      baseline: "A",
      intervalMs: 120,
      maxMs: 2500,
      check: async () => {
        checks += 1;
        if (checks === 2) throw Error("Paused · You took control");
      },
      delay: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    }),
    /You took control/,
  );
  assert.equal(checks, 2);
});

test("settleLimits gives open actions a longer window than clicks", () => {
  assert.equal(settleLimits({ action: "click" }).maxMs, 2500);
  for (const action of ["open", "open_app", "open_url", "gmail_compose"])
    assert.equal(settleLimits({ action }).maxMs, 4000, action);
});

test("Guard.after reports changed for [A, A, B, B, B] and no visible change for [A, A, A, A]", async () => {
  const sequence = ["A", "A", "B", "B", "B"];
  let i = 0;
  let checks = 0;
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access({ snapshot: () => null, matches: () => false }, 120),
    read: async () => sequence[Math.min(i++, sequence.length - 1)],
    patchMatches: (a, b) => a === b,
    approve: async () => true,
    showLabel: () => {},
    delay: async () => {},
    reviewMode: () => "never",
  });
  await guard.observe("A");
  const out = await guard.after(click, false, async () => {
    checks += 1;
  });
  assert.match(out, /screen changed/);
  assert.equal(guard.unverified, false);
  assert.equal(guard.takeFrame(), "B");
  assert.ok(checks >= 2);

  await guard.observe("A");
  guard.read = async () => "A";
  const sameOut = await guard.after(click, false);
  assert.match(sameOut, /No visible change/);
  assert.equal(guard.unverified, true);
  assert.equal(guard.takeFrame(), "A");
});

test("commands.validate accepts optional seconds on wait (1–10)", () => {
  assert.deepEqual(validate([{ action: "wait", effect: "none" }]), [
    { action: "wait", effect: "none" },
  ]);
  assert.deepEqual(
    validate([{ action: "wait", seconds: 3, effect: "none" }]),
    [{ action: "wait", seconds: 3, effect: "none" }],
  );
  assert.throws(
    () => validate([{ action: "wait", seconds: 0.5, effect: "none" }]),
    /Wait 1–10 seconds/,
  );
  assert.throws(
    () => validate([{ action: "wait", seconds: 11, effect: "none" }]),
    /Wait 1–10 seconds/,
  );
});
