const test = require("node:test"),
  assert = require("node:assert/strict");
const { Listener } = require("../app/wake");
const { local } = require("../app/commands");
test("live wake accepts a named shortcut but never arms unprefixed follow-ups", () => {
  const s = new Listener();
  assert.equal(s.hear("Hey Stella, open Chrome", 1, true), "open chrome");
  assert.equal(s.hear("open calculator", 2, true), undefined);
  assert.equal(s.hear("Hey Stella", 3, true), "wake");
  assert.equal(s.hear("stop", 4, true), "stop");
});
test("standby ignores incidental commands", () => {
  const s = new Listener();
  assert.equal(s.hear("open chrome"), undefined);
  assert.equal(s.hear("hey stella don't open chrome"), undefined);
});
test("wake and follow-ups expire after silence", () => {
  const s = new Listener();
  assert.equal(s.hear("Hey stela", 0), "wake");
  assert.equal(s.hear("open calculator", 29000), "open calculator");
  assert.equal(s.hear("scroll down", 46000), "scroll down");
  assert.equal(s.hear("open chrome", 76001), undefined);
});
test("combined, capability question, sleep and stop", () => {
  const s = new Listener();
  assert.equal(s.hear("Hey Stella, notepad kholo"), "open notepad");
  assert.equal(s.hear("what can you do"), "help");
  assert.equal(s.hear("go to sleep"), "sleep");
  assert.equal(s.hear("open notepad"), undefined);
  assert.equal(s.hear("stop"), "stop");
});
test("only known non-destructive shortcuts accepted", () => {
  const s = new Listener();
  s.hear("hey stella");
  for (const x of [
    "open notepad",
    "open calculator",
    "open chrome",
    "scroll down",
    "scroll up",
  ])
    assert.ok(local(s.hear(x)));
  for (const x of ["click", "type yes", "press enter", "delete", "send"])
    assert.equal(s.hear(x), undefined);
});

test("Hi Stella and Hello Stella wake Stella too", () => {
  const { Listener } = require("../app/wake");
  const listener = new Listener();
  assert.equal(listener.hear("Hi Stella", 0), "wake");
  assert.equal(listener.hear("hello stella open notepad", 1), "open notepad");
});

test("pickRecognizer follows en-US, en-IN, en-GB, en-AU, en-CA, then any en-* order", () => {
  const { pickRecognizer } = require("../app/wake");
  assert.equal(pickRecognizer(["en-IN", "en-US"]), "en-US");
  assert.equal(pickRecognizer(["en-GB", "en-IN"]), "en-IN");
  assert.equal(pickRecognizer(["en-AU", "en-GB"]), "en-GB");
  assert.equal(pickRecognizer(["en-CA", "en-AU"]), "en-AU");
  assert.equal(pickRecognizer(["fr-FR", "en-CA"]), "en-CA");
  assert.equal(pickRecognizer(["fr-FR", "en-NZ"]), "en-NZ");
  assert.equal(pickRecognizer(["fr-FR", "hi-IN"]), null);
  assert.equal(pickRecognizer([]), null);
});

test("cloud mode accepts Hey Stella <anything> and wildcard ellipsis, including accent variants", () => {
  const s = new Listener();
  assert.equal(s.hear("Hey Stella ...", 1, true), "wake");
  assert.equal(s.hear("hey stellar ...", 2, true), "wake");
  assert.equal(s.hear("Hey Stella, open Settings and go to About", 3, true), "wake");
  assert.equal(s.hear("a stella open settings", 4, true), "wake");
  assert.equal(s.hear("hey estela", 5, true), "wake");
  assert.equal(s.hear("hey stalla", 6, true), "wake");
  // Ordinary words alone must NEVER wake Stella.
  for (const ordinary of ["hello", "hi", "hey", "ok", "okay", "stellar", "settings", "a"]) {
    assert.equal(s.hear(ordinary, 10, true), undefined, ordinary);
    assert.equal(s.hear(ordinary, 10, false), undefined, ordinary);
  }
});

test("classifyWakeError distinguishes permanent vs retryable errors", () => {
  const { classifyWakeError } = require("../app/wake");
  const noRec = classifyWakeError("ERROR no-recognizer hi-IN,fr-FR");
  assert.equal(noRec.permanent, true);
  assert.equal(noRec.code, "no-recognizer");
  assert.match(noRec.message, /hi-IN,fr-FR/);

  const noMic = classifyWakeError("ERROR no-microphone No audio input");
  assert.equal(noMic.permanent, true);
  assert.equal(noMic.code, "no-microphone");

  const busy = classifyWakeError("ERROR device-busy microphone in use");
  assert.equal(busy.permanent, false);
  assert.equal(busy.code, "device-busy");

  const blocked = classifyWakeError("ERROR blocked ExecutionPolicy");
  assert.equal(blocked.permanent, true);
  assert.equal(blocked.code, "blocked");
});

test("WakeManager handles READY, wildcard wake, permanent error without retry, Stop re-arm, migration, and pending reset", async () => {
  const { EventEmitter } = require("node:events");
  const { PassThrough } = require("node:stream");
  const { WakeManager, PENDING_TIMEOUT_MS } = require("../app/wake-manager");

  const files = new Map();
  const fsImpl = {
    readFileSync: (p) => {
      if (!files.has(p)) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
      return files.get(p);
    },
    writeFileSync: (p, v) => files.set(p, String(v)),
    appendFileSync: (p, v) => files.set(p, (files.get(p) || "") + String(v)),
    statSync: (p) => ({ size: (files.get(p) || "").length }),
    renameSync: (a, b) => {
      files.set(b, files.get(a) || "");
      files.delete(a);
    },
  };

  const timers = [];
  let nextTimerId = 1;
  const setTimeoutFn = (fn, ms) => {
    const t = { id: nextTimerId++, fn, ms, cleared: false, unref() {} };
    timers.push(t);
    return t;
  };
  const clearTimeoutFn = (t) => {
    if (t) t.cleared = true;
  };

  const children = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    children.push(child);
    return child;
  };

  const events = [];
  const heard = [];
  let active = false;
  const mgr = new WakeManager({
    userData: "/fake",
    scriptPath: "wake.ps1",
    enabled: true,
    spawnImpl,
    fsImpl,
    isActive: () => active,
    canLive: () => true,
    onEvent: (k, t) => events.push([k, t]),
    onHeard: async (h) => heard.push(h),
    setTimeoutFn,
    clearTimeoutFn,
  });

  // Default null pref -> auto-enables live and saves "live".
  assert.equal(mgr.maybeAutoWake(), true);
  assert.equal(mgr.wakePref, "live");
  assert.equal(children.length, 1);

  children[0].stdout.write("RECOGNIZER en-IN\nREADY\n");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(mgr.recognizer, "en-IN");
  assert.equal(mgr.wakeState, "armed");

  // Wildcard wake phrase triggers onHeard("wake").
  children[0].stdout.write("HEARD hey stellar ...\n");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(heard.length, 1);
  assert.equal(heard[0].cmd, "wake");

  // Stop without turnOff keeps wakeMode and allows re-arm.
  mgr.stop();
  assert.equal(mgr.wakeMode, "live");
  assert.equal(children[0].killed, true);
  mgr.scheduleRearm(700);
  const rearm = timers.filter((t) => !t.cleared && t.ms === 700).at(-1);
  assert.ok(rearm);
  rearm.fn();
  assert.equal(children.length, 2);

  // Permanent error stops retrying immediately and logs to wake.log.
  children[1].stdout.write("ERROR no-recognizer hi-IN\n");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(mgr.wakeState, "error");
  assert.equal(mgr.wakeMode, null);
  assert.match(mgr.wakeError, /hi-IN/);
  assert.equal(timers.filter((t) => !t.cleared && t.ms === 1500).length, 0);
  const path = require("node:path");
  assert.ok(files.get(path.join("/fake", "wake.log")));

  // Stuck pending auto-resets after timeout.
  mgr.setPending(true);
  assert.equal(mgr.pending, true);
  const pTimer = timers.find((t) => !t.cleared && t.ms === PENDING_TIMEOUT_MS);
  pTimer.fn();
  assert.equal(mgr.pending, false);

  // Toggle off persists "off" and prevents auto-wake.
  mgr.saveWake("off");
  mgr.stop({ turnOff: true });
  assert.equal(mgr.maybeAutoWake(), false);

  // One-time migration: local -> live when direct voice is available.
  const migratedFiles = new Map([[path.join("/mig", "stella-wake.txt"), "local"]]);
  const migEvents = [];
  const migMgr = new WakeManager({
    userData: "/mig",
    scriptPath: "wake.ps1",
    enabled: true,
    spawnImpl,
    fsImpl: {
      ...fsImpl,
      readFileSync: (p) => {
        if (!migratedFiles.has(p)) throw Object.assign(Error("ENOENT"), { code: "ENOENT" });
        return migratedFiles.get(p);
      },
      writeFileSync: (p, v) => migratedFiles.set(p, String(v)),
      appendFileSync: (p, v) => migratedFiles.set(p, (migratedFiles.get(p) || "") + String(v)),
      statSync: (p) => ({ size: (migratedFiles.get(p) || "").length }),
    },
    canLive: () => true,
    onEvent: (k, t) => migEvents.push([k, t]),
    setTimeoutFn,
    clearTimeoutFn,
  });
  assert.equal(migMgr.maybeAutoWake(), true);
  assert.equal(migMgr.wakePref, "live");
  assert.ok(migEvents.some(([, msg]) => /now starts AI voice/.test(msg)));

  mgr.destroy();
  migMgr.destroy();
});
