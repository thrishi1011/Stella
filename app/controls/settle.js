const { setTimeout: wait } = require("node:timers/promises");

const OPEN_ACTIONS = new Set([
  "open",
  "open_app",
  "open_url",
  "gmail_compose",
]);

function settleLimits(step) {
  const isOpen = step && OPEN_ACTIONS.has(step.action);
  return {
    minMs: 250,
    maxMs: isOpen ? 4000 : 2500,
    intervalMs: 120,
    stableFrames: 2,
  };
}

/**
 * Poll `read()` until the screen settles, respecting abort signal and takeover check.
 *
 * When `baseline` is provided:
 * - If the current frame differs from `baseline` and `stableFrames` consecutive
 *   reads match each other after `minMs`, return immediately (`stable: true`).
 * - If the current frame still matches `baseline`, keep polling until either it
 *   changes and stabilizes or `maxMs` elapses.
 *
 * Returns `{ frame, stable, reads, elapsedMs }`.
 */
async function waitForStable({
  read,
  same = (a, b) => a === b,
  baseline,
  minMs = 250,
  maxMs = 2500,
  intervalMs = 120,
  stableFrames = 2,
  signal,
  check,
  delay = wait,
  now = () => performance.now(),
} = {}) {
  const hasBaseline = baseline !== undefined;
  const matches = (a, b) => a === b || !!same(a, b);
  const started = now();
  const isRealDelay = delay === wait;
  let elapsed = 0;
  const elapsedNow = () =>
    isRealDelay ? Math.max(elapsed, now() - started) : elapsed;

  const sleep = async (ms) => {
    if (ms > 0) {
      await (isRealDelay
        ? delay(ms, undefined, signal ? { signal } : undefined)
        : delay(ms));
      elapsed += ms;
    }
    signal?.throwIfAborted();
    if (check) await check();
    signal?.throwIfAborted();
  };

  signal?.throwIfAborted();
  if (check) await check();
  signal?.throwIfAborted();

  let frame = await read();
  signal?.throwIfAborted();
  let reads = 1;
  let run = 1;

  while (elapsedNow() < maxMs) {
    const stillBaseline = hasBaseline && matches(baseline, frame);
    if (!stillBaseline && run >= stableFrames && elapsedNow() >= minMs) {
      return { frame, stable: true, reads, elapsedMs: elapsedNow() };
    }
    const remaining = maxMs - elapsedNow();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining));
    const next = await read();
    signal?.throwIfAborted();
    reads += 1;
    if (matches(frame, next)) {
      run += 1;
      frame = next;
    } else {
      run = 1;
      frame = next;
    }
  }

  return {
    frame,
    stable: run >= stableFrames,
    reads,
    elapsedMs: elapsedNow(),
  };
}

module.exports = { waitForStable, settleLimits, OPEN_ACTIONS };
