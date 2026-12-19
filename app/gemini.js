const WebSocket = require("ws");
const { isDeepStrictEqual } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { validate, local, recoverableToolError } = require("./commands");
const { matchLabel, readWords } = require("./pointing");
const { isLoud } = require("./speech");
const { google, router } = require("./gemini-wire");
const { liveModels } = require("./providers");
const { operations: windowOps } = require("./window-control");
const { missedClick } = require("./controls/guard");
const { TaskState } = require("./task-state");

const jpeg = "data:image/jpeg;base64,";
const frameInterval = 1000;
// Raised from 120/12/5 now that Phase 5 attempt-based loop detection is active.
const MAX_STEPS_PER_TURN = 300;
const MAX_BRAIN_ROUNDS = 30;
const MAX_AUTO_BRAIN = 12;
const AUTO_BRAIN_MIN_GAP_MS = 15000;
const BRAIN_HEARTBEAT_MS = 5000;

function stepKey(s, platform = process.platform, windowName = "") {
  if (!s || ["wait", "label", "box", "line"].includes(s.action)) return null;
  const winSuffix = windowName ? "@w:" + String(windowName).trim().toLowerCase() : "";
  if (s.action === "press") {
    const text =
      platform === "darwin"
        ? s.text
        : s.text.replace(/\bprimary\+/g, "ctrl+");
    return "press:" + text;
  }
  if (s.action === "click_id") {
    return "click_id:" + s.id + winSuffix;
  }
  if (s.action.includes("click")) {
    if (s.target)
      return s.action + ":target:" + s.target.trim().toLowerCase() + winSuffix;
    if (Number.isFinite(s.x) && Number.isFinite(s.y))
      return (
        s.action +
        ":pos:" +
        Math.round(s.x / 12) +
        "," +
        Math.round(s.y / 12) +
        winSuffix
      );
    return s.action + winSuffix;
  }
  if (s.action === "open" || s.action === "open_app" || s.action === "open_url")
    return s.action + ":" + String(s.text || "").toLowerCase();
  return s.action + ":" + (s.text ?? s.dy ?? "");
}

function repeatLimit(key) {
  if (
    key.startsWith("open:") ||
    key.startsWith("open_app:") ||
    key.startsWith("open_url:") ||
    key.startsWith("type:") ||
    /^press:(?:ctrl|primary|meta)\+[tn]$/.test(key)
  )
    return 2;
  if (key.includes("click")) return 4;
  return 16;
}

// Before the socket opens, a transport error says nothing about the API key.
// Match only known codes. The error text can contain a credential or URL.
function openingFailure(code) {
  switch (code) {
    case "ECONNREFUSED":
      return "The Gemini Live connection was refused. Check your network or proxy settings.";
    case "ENETUNREACH":
    case "EHOSTUNREACH":
    case "ENETDOWN":
      return "Could not reach Gemini Live. Check your network or proxy settings.";
    case "CERT_NOT_YET_VALID":
    case "CERT_HAS_EXPIRED":
    case "CERT_REVOKED":
    case "CERT_UNTRUSTED":
    case "CERT_REJECTED":
    case "CERT_SIGNATURE_FAILURE":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_GET_ISSUER_CERT":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "Could not verify the Gemini Live server certificate. Check your device clock or contact your network administrator.";
    default:
      return "Gemini Live connection failed. Try again.";
  }
}

// One capture at a time. Skip unchanged background frames.
// A tool result must never be paired with a frame taken before the action.
class ScreenStream {
  constructor(frame, send, error) {
    this.frame = frame;
    this.send = send;
    this.error = error;
    this.lastSent = -Infinity;
    this.controller = new AbortController();
  }
  close() {
    clearTimeout(this.timer);
    this.controller.abort();
    this.previous = null;
  }
  async update(inline = false, preferCached = false) {
    const { signal } = this.controller;
    while (this.reading) await this.reading;
    if (signal.aborted) return;
    clearTimeout(this.timer);
    this.reading = this.capture(signal, inline, preferCached);
    try {
      return await this.reading;
    } finally {
      this.reading = null;
      if (!signal.aborted && this.continuous)
        this.timer = setTimeout(
          () => this.update().catch(this.error),
          frameInterval,
        );
    }
  }
  async capture(signal, inline, preferCached = false) {
    let frame = await this.frame(this.continuous && !preferCached);
    // Gemini's ordered content and tool responses accept an inline image.
    // This keeps a new observation tied to the exact request that needs it.
    if (inline && !signal.aborted) {
      if (!frame?.startsWith(jpeg))
        throw Error("Missing Gemini Live screen frame.");
      this.previous = frame;
      return frame.slice(jpeg.length);
    }
    if (signal.aborted || !frame || this.previous === frame) return;
    const wait = this.lastSent + frameInterval - performance.now();
    if (wait > 0) {
      // A just-completed action may still have the same view. In that case
      // we already returned above, without holding up the tool response.
      await delay(Math.ceil(wait), null, { signal }).catch(() => {});
      if (signal.aborted) return;
      frame = await this.frame(this.continuous);
    }
    if (signal.aborted || !frame || this.previous === frame) return;
    if (!frame.startsWith(jpeg))
      throw Error("Gemini Live needs a JPEG screen frame.");
    this.send(frame.slice(jpeg.length));
    this.lastSent = performance.now();
    this.previous = frame;
  }
}

class Gemini {
  constructor(key, callbacks, Socket = WebSocket) {
    Object.assign(this, callbacks);
    this.Socket = Socket;
    this.direct = this.provider === "gemini";
    if (!liveModels[this.provider]?.includes(this.model))
      throw Error("Choose a Gemini Live model in Settings.");
    if (
      !key ||
      (!this.direct && !key.startsWith("sk-or-")) ||
      (this.direct && key.startsWith("sk-"))
    )
      throw Error(
        this.direct
          ? "Add a Google Gemini API key in Settings."
          : "Add an OpenRouter API key in Settings.",
      );
    this.wire = (this.direct ? google : router)(
      key,
      this.model,
      this.preferences,
      { hasBrain: typeof this.brain === "function" },
    );
    this.rate = this.wire.rate;
    this.seen = new Set();
    this.taskState = new TaskState();
    this.stoppedForSteps = false;
  }
  async voiceReady() {
    await this.connect();
  }
  connect() {
    if (this.closed) return Promise.resolve();
    return (this.connection ??= this.open());
  }
  open(retry = true) {
    return new Promise((resolve, reject) => {
      const { url, headers } = this.wire;
      const ws = (this.ws = new this.Socket(url, {
        headers,
        perMessageDeflate: false,
        handshakeTimeout: 10000,
      }));
      const current = () => !this.closed && ws === this.ws;
      const fail = (message) => {
        if (!current()) return;
        if (this.ready) this.fail(message);
        else {
          reject(Error(message));
          this.disconnect();
        }
      };
      const setup = () => this.send(this.wire.setup(this.handle));
      this.finishConnect = resolve;
      this.timeout = setTimeout(
        () => fail("Gemini Live connection timed out."),
        15000,
      );
      const retryHandshake = () => {
        // No session was established, so no input or action is replayed.
        this.finishConnect = null;
        this.disconnect({ keepDeadline: true });
        const retrying = delay(400).then(() =>
          this.closed || this.connection !== retrying
            ? undefined
            : this.open(false),
        );
        this.connection = retrying;
        resolve(retrying);
      };
      let opened = false;
      ws.on("open", () => {
        opened = true;
        if (current() && this.direct) setup();
      });
      ws.on("error", (error) => {
        if (!current()) return;
        // The socket URL may contain a key. Never display the raw error.
        // ws emits a code-less handshake timeout before the setup timer fires.
        if (
          !opened &&
          (error?.code === "ETIMEDOUT" ||
            error?.message === "Opening handshake has timed out")
        )
          return fail("Gemini Live connection timed out.");
        switch (error?.code) {
          case "ECONNRESET":
            if (retry && !opened) return retryHandshake();
            return fail(
              "Gemini Live connection was reset. Check your network and try again.",
            );
          case "ENOTFOUND":
          case "EAI_AGAIN":
            return fail(
              "Could not resolve the Gemini Live server. Check your network and DNS.",
            );
          default:
            if (!opened) {
              const message = openingFailure(error?.code);
              return fail(this.tr?.(message) ?? message);
            }
            fail(
              "Gemini Live connection failed. Check your network and API key.",
            );
        }
      });
      ws.on("unexpected-response", (_, res) => {
        res.resume();
        if (!current()) return;
        if (retry && res.statusCode === 503) return retryHandshake();
        fail(
          {
            401: "Check your Gemini Live provider key.",
            402: "OpenRouter needs more credits.",
            403: "Check your API key and access to this Live model.",
            429: "Gemini Live rate limit reached. Try again shortly.",
            503: "Gemini Live is temporarily unavailable. Try again shortly.",
          }[res.statusCode] ||
            "Gemini Live refused the connection (" + res.statusCode + ").",
        );
      });
      ws.on("close", (code) =>
        fail(
          code === 1008 || code === 1007
            ? "Check your API key and access to " + this.model + "."
            : "Gemini Live disconnected. Start again to reconnect.",
        ),
      );
      ws.on("message", (data) => {
        if (!current()) return;
        let event;
        try {
          event = this.wire.read(JSON.parse(data));
        } catch {
          return fail("Invalid Gemini Live message.");
        }
        if (event.error)
          return fail(
            "Gemini Live request failed. Check model access and quota.",
          );
        if (event.setup) return setup();
        if (event.ready && !this.ready) {
          clearTimeout(this.timeout);
          this.ready = true;
          this.finishConnect = null;
          this.screen = new ScreenStream(
            this.frame,
            (data) => this.send(this.wire.image(data)),
            (e) => fail(e.message),
          );
          if (this.streaming) this.startVideo();
          resolve();
          return;
        }
        if (this.ready) this.receive(event).catch((e) => fail(e.message));
      });
    });
  }
  send(message) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(message));
  }
  startVideo() {
    const screen = this.screen;
    screen.continuous = true;
    screen.update().catch((e) => {
      if (screen === this.screen) this.fail(e.message);
    });
  }
  audio(bytes) {
    if (this.closed || !this.ready) return;
    const data = Buffer.from(bytes);
    if (data.length !== this.rate / 25) return;
    if (!this.streaming) {
      this.streaming = true;
      this.startVideo();
    }
    // Bound the backlog on a slow uplink. Acting on seconds-old input is unsafe.
    if (this.ws.bufferedAmount > 1024 * 1024)
      return this.fail("Gemini Live upload stalled. Check your connection.");
    this.send(this.wire.audio(data.toString("base64")));
    // Some utterances get no server event at all. Use the 20 ms microphone
    // blocks only for feedback, never to authorize a desktop action.
    if (!this.turn && this.missed) {
      if (isLoud(data)) {
        this.inputRun = (this.inputRun || 0) + 1;
        if (this.inputRun >= 8 || this.quietBlocks != null)
          this.quietBlocks = 0;
      } else {
        this.inputRun = 0;
        if (this.quietBlocks != null && ++this.quietBlocks >= 300) {
          this.quietBlocks = null;
          this.speaking = false;
          this.missed();
          this.renewIfIdle();
        }
      }
    }
    // OpenRouter can deliver speech_stopped without a speech_started event.
    // Cancel a running batch locally while the provider detects the new turn.
    if (!this.direct && this.turn) {
      this.loud = isLoud(data) ? this.loud + 1 : 0;
      if (this.loud >= 4) this.barge();
    }
  }
  begin() {
    this.inputRun = 0;
    this.quietBlocks = null;
    this.turn?.controller.abort();
    const turn = (this.turn = {
      rounds: 0,
      reply: "",
      controller: new AbortController(),
    });
    this.loud = 0;
    this.arm();
    this.prepare?.();
    this.status("Thinking…");
    this.deadline(turn);
    return turn;
  }
  // Count only pauses after delivered characters. Reserving time for the
  // whole string would also extend approval waits and stalled actions.
  typingPause(ms) {
    if (this.turn?.pending) this.turn.pacing += ms;
  }
  deadline(turn) {
    clearTimeout(this.timer);
    turn.pacing = 0;
    const expire = () => {
      if (this.turn !== turn) return;
      if (turn.pacing) {
        this.timer = setTimeout(expire, turn.pacing);
        turn.pacing = 0;
        return;
      }
      this.fail("Gemini Live timed out. Start again to retry.");
    };
    this.timer = setTimeout(expire, 30000);
  }
  async ask(text) {
    if (this.closed) return;
    const isContinue =
      this.stoppedForSteps || /^\s*continue\b/i.test(String(text || ""));
    this.stoppedForSteps = false;
    if (isContinue) {
      this.taskState.setGoal(this.taskState.goal || text);
    } else {
      this.taskState.reset(text, { keepFacts: false });
    }
    const turn = this.begin();
    turn.preparing = true;
    await this.connect();
    if (this.turn !== turn) return;
    const data = await this.screen.update(this.direct);
    if (this.turn !== turn) return;
    if (!this.screen.previous?.startsWith(jpeg))
      throw Error("Gemini Live needs a JPEG screen frame.");
    this.expect(turn, text);
    const hint = this.observe && (await this.observe(this.screen.previous));
    if (this.turn !== turn) return;
    turn.observed = true;
    turn.preparing = false;
    let imageData = data;
    if (data && this.annotate && this.screen.previous?.startsWith(jpeg)) {
      const marked = await this.annotate(this.screen.previous);
      if (this.turn !== turn) return;
      if (marked?.startsWith(jpeg)) imageData = marked.slice(jpeg.length);
    }
    const stateBlock = this.taskState.hasTrackedState()
      ? "[Task state]\n" + this.taskState.summary()
      : "";
    const messageText = [stateBlock, hint, text].filter(Boolean).join("\n");
    for (const message of this.wire.text(messageText, imageData))
      this.send(message);
  }
  // Only constrain the next tool call. A transcript never triggers input by itself.
  expect(turn, raw) {
    if (turn.rounds || typeof raw !== "string") return;
    const text = raw
      .trim()
      .replace(/[.!?]+$/, "")
      .trim();
    const step = local(text, this.language);
    turn.builtin =
      step?.action === "scroll" ||
      ["save_screenshot", "select_file", "attach_file"].includes(
        step?.action,
      ) ||
      /^press space$/i.test(text) ||
      windowOps.includes(step?.action)
        ? step
        : null;
    turn.target = /^(?:point (?:at|to)|highlight) (?:the )?(.{1,120})$/i.exec(
      text,
    )?.[1];
    if (turn.target && this.screen?.previous) {
      turn.reading = this.findLabel(
        this.screen.previous,
        turn.target,
        turn.controller.signal,
        turn,
      );
    }
  }
  // Transcript fragments refine the target on one frame. Read its words once
  // per turn, so the cache ends with the turn.
  findLabel(frame, text, signal, turn = {}) {
    if (turn.ocr?.frame !== frame)
      turn.ocr = { frame, words: this.readWords(frame, signal) };
    return turn.ocr.words.then(
      (r) => r && matchLabel(r.words, text, r.width, r.height),
    );
  }
  readWords(frame, signal) {
    return readWords(frame, signal);
  }
  async receive(e) {
    if (e.resume) this.handle = e.resume.resumable ? e.resume.newHandle : null;
    if (e.renew) {
      this.renew = true;
      return this.renewIfIdle();
    }
    if (e.cost != null) this.cost?.(e.cost);
    if (e.started) this.speaking = true;
    if (
      this.turn?.pending &&
      e.started &&
      !e.interrupted &&
      !e.cancelled?.some((id) => this.turn?.pending?.has(id)) &&
      !e.transcript?.trim()
    ) {
      this.stopAudio?.();
      return;
    }
    if (
      e.started ||
      e.interrupted ||
      e.cancelled?.some((id) => this.turn?.pending?.has(id))
    ) {
      this.barge();
      // A new utterance may arrive alongside cancellation of the previous one.
      if (!e.transcript?.trim()) return;
      e = { spoken: true, transcript: e.transcript };
    }
    if (e.spoken && this.streaming) {
      this.speaking = false;
      if (!this.turn) this.begin();
    }
    const turn = this.turn;
    // Never let a frame, a greeting or a late response initiate desktop input.
    if (!turn || turn.preparing) return;
    if (e.transcript && this.streaming) {
      // Google streams input transcription in fragments; OpenRouter sends it whole.
      turn.heard = this.direct
        ? (turn.heard || "") + e.transcript
        : e.transcript;
      this.expect(turn, turn.heard);
      this.heard?.(turn.heard);
      this.deadline(turn);
    }
    if (turn.toolTurn && !turn.pending && (e.delta || e.audio?.length))
      turn.toolTurn = false;
    if (this.streaming && e.audio?.length) {
      for (const chunk of e.audio) {
        if (isLoud(chunk)) turn.audible = true;
        this.playAudio?.(chunk);
      }
      this.deadline(turn);
    }
    if (e.delta) {
      turn.reply += e.delta;
      this.status(turn.reply);
      // Audio playback can outlast the transcript by more than a second.
      if (!turn.previewed && !turn.rounds && turn.reply.trim()) {
        turn.previewed = true;
        this.preview?.(turn.reply);
      }
      this.deadline(turn);
    }
    if (e.calls?.length) return this.execute(turn, e.calls);
    if (e.done) {
      // Native NON_BLOCKING tools close the originating model turn before
      // generating a follow-up. The router folds the calls into response.done.
      if (turn.toolTurn) {
        turn.toolTurn = false;
        return;
      }
      if (turn.pending) return;
      turn.controller.abort();
      this.turn = null;
      clearTimeout(this.timer);
      const reply = turn.reply.trim();
      if (this.streaming && !turn.rounds && !reply && !turn.audible) {
        if (this.missed) this.missed();
        else this.done("Didn’t catch that. Try again?");
      } else
        this.done(
          reply || (turn.audible && !turn.rounds ? "Voice reply" : "Done"),
        );
      this.renewIfIdle();
    }
  }
  renewIfIdle() {
    if (!this.renew || this.turn || this.speaking || this.closed) return;
    this.renew = false;
    this.disconnect();
    this.connect().catch((err) => this.fail(err.message));
  }
  async callBrain(turn, { goal, context, frame }) {
    clearInterval(this.brainHeartbeat);
    const heartbeat = setInterval(() => {
      if (this.turn === turn && !this.closed) this.deadline(turn);
    }, BRAIN_HEARTBEAT_MS);
    heartbeat.unref?.();
    this.brainHeartbeat = heartbeat;
    try {
      const advice = await this.brain({
        goal,
        context,
        frame,
        taskState: this.taskState.summary(),
        history: this.taskState.recentLog(12),
        previousAdvice: [...this.taskState.advice],
        signal: turn.controller.signal,
      });
      if (advice && typeof advice === "object" && advice.status === "brain_unavailable") {
        this.status("Brain busy, continuing without it");
        return advice.message || JSON.stringify(advice);
      }
      if (advice) this.taskState.addAdvice(advice);
      return advice;
    } finally {
      clearInterval(heartbeat);
      if (this.brainHeartbeat === heartbeat) this.brainHeartbeat = null;
    }
  }
  runStateTool(call) {
    if (call.name === "remember") {
      const res = this.taskState.remember(call.args?.key, call.args?.value);
      return res.saved
        ? `Saved ${res.key}: ${res.value}`
        : `Not saved: ${res.reason}`;
    }
    if (call.name === "task_state") {
      const args = call.args || {};
      if (args.action === "set_plan") {
        const phases = this.taskState.setPlan(args.phases);
        return `Plan saved (${phases.length} phases).`;
      }
      if (args.action === "update_phase") {
        const phase = this.taskState.updatePhase({
          index: args.phase_index,
          title: args.title,
          status: args.status,
          note: args.note,
        });
        return phase
          ? `Phase updated: ${phase.title} [${phase.status}].`
          : "Phase not found. Use phase_index (1-based) or a phase title.";
      }
      return "Current task state:";
    }
    return "";
  }
  async execute(turn, calls) {
    if (calls.every((c) => this.seen.has(c.id))) return;
    const single = !!(turn.builtin || turn.target);
    if (single && turn.pending) return;
    const stateOnly =
      !single &&
      calls.length > 0 &&
      calls.every((c) => c?.name === "remember" || c?.name === "task_state");
    if (stateOnly && !turn.pending) {
      const results = [];
      for (const c of calls) {
        if (typeof c.id !== "string" || !c.id || this.seen.has(c.id))
          throw Error("Invalid Gemini Live tool call.");
        this.seen.add(c.id);
        const msg = this.runStateTool(c);
        results.push({
          id: c.id,
          name: c.name,
          response: { output: msg },
        });
      }
      const summary = this.taskState.summary();
      if (summary)
        results.at(-1).response.output += "\n[Task state]\n" + summary;
      turn.toolTurn = this.direct;
      this.deadline(turn);
      for (const message of this.wire.results(results, null, false))
        this.send(message);
      return;
    }
    // Split out any remember/task_state calls bundled alongside desktop/plan_task.
    const bundledState = [];
    if (!single && !turn.pending) {
      calls = calls.filter((c) => {
        if (c?.name === "remember" || c?.name === "task_state") {
          if (typeof c.id !== "string" || !c.id || this.seen.has(c.id))
            throw Error("Invalid Gemini Live tool call.");
          this.seen.add(c.id);
          bundledState.push({
            id: c.id,
            name: c.name,
            response: { output: this.runStateTool(c) },
          });
          return false;
        }
        return true;
      });
    }
    // A call that overlaps a running one, or one past the step limit, is
    // answered as skipped. Closing the session would end hands-free voice.
    if (turn.pending || turn.rounds + calls.length > MAX_STEPS_PER_TURN) {
      const fresh = calls.filter((c) => typeof c.id === "string" && c.id);
      for (const c of fresh) this.seen.add(c.id);
      const output = turn.pending
        ? "Skipped: another action is still running. Wait for its result."
        : "Stopped after many steps. Tell the user in one short sentence what is left.";
      if (fresh.length)
        for (const message of this.wire.results(
          fresh.map((c) => ({
            id: c.id,
            name: "desktop",
            response: { output },
          })),
          null,
          true,
        ))
          this.send(message);
      if (turn.pending) return;
      this.turn = null;
      turn.controller.abort();
      clearTimeout(this.timer);
      this.stoppedForSteps = true;
      this.done("Stopped after many steps. Say continue to go on.");
      this.renewIfIdle();
      return;
    }
    const ids = new Set();
    const brainCalls =
      typeof this.brain === "function"
        ? calls.filter((c) => c?.name === "plan_task")
        : [];
    if (brainCalls.length && !single) {
      for (const c of calls) {
        if (
          !["desktop", "plan_task"].includes(c.name) ||
          typeof c.id !== "string" ||
          !c.id ||
          ids.has(c.id) ||
          this.seen.has(c.id)
        )
          throw Error("Invalid Gemini Live tool call.");
        ids.add(c.id);
      }
      if (
        (turn.brainRounds || 0) >= MAX_BRAIN_ROUNDS ||
        turn.rounds + calls.length > MAX_STEPS_PER_TURN
      ) {
        for (const id of ids) this.seen.add(id);
        this.deadline(turn);
        for (const message of this.wire.results(
          calls.map((c) => ({
            id: c.id,
            name: c.name,
            response: {
              output: "You already have a plan. Execute the next desktop step now.",
            },
          })),
          null,
          true,
        ))
          this.send(message);
        return;
      }
      turn.brainRounds = (turn.brainRounds || 0) + 1;
      turn.pending = ids;
      turn.toolTurn = this.direct;
      turn.rounds += calls.length;
      for (const id of ids) this.seen.add(id);
      try {
        this.deadline(turn);
        const data = await this.screen.update(this.direct, true);
        if (this.turn !== turn) return;
        const results = [];
        for (const c of calls) {
          if (c.name !== "plan_task") {
            results.push({
              id: c.id,
              name: c.name,
              response: {
                output: "Skipped: execute after reading the plan_task output.",
              },
            });
            continue;
          }
          let advice;
          try {
            advice = await this.callBrain(turn, {
              goal: String(c.args?.goal || turn.heard || "Complete the user request"),
              context: String(c.args?.context || ""),
              frame: this.screen.previous,
            });
          } catch (err) {
            const reason = String(err?.message || "error");
            console.warn("[stella] brain error:", reason);
            advice = JSON.stringify({
              status: "brain_unavailable",
              reason,
              next: "Continue directly with desktop actions, inspect the latest screenshot, and use click_id/read_screen/zoom as needed.",
            });
          }
          if (this.turn !== turn) return;
          results.push({
            id: c.id,
            name: "plan_task",
            response: { output: advice || "Inspect the screen and proceed." },
          });
        }
        this.status("Thinking…");
        turn.pending = null;
        this.deadline(turn);
        for (const message of this.wire.results(results, data)) this.send(message);
      } catch (e) {
        if (this.turn === turn) throw e;
      }
      return;
    }
    let replan;
    const batches = calls.map((c) => {
      if (
        c.name !== "desktop" ||
        typeof c.id !== "string" ||
        !c.id ||
        ids.has(c.id) ||
        this.seen.has(c.id)
      )
        throw Error("Invalid Gemini Live tool call.");
      ids.add(c.id);
      // An exact spoken close request identifies the app. Never pass a
      // generic Alt+F4 keystroke to whichever app happens to be focused.
      const steps = c.args?.steps;
      if (
        turn.builtin?.action === "close_window" &&
        Array.isArray(steps) &&
        steps.length === 1 &&
        steps[0]?.action === "press" &&
        typeof steps[0].text === "string" &&
        /^alt\s*\+\s*f4$/i.test(steps[0].text)
      )
        return validate([turn.builtin]);
      try {
        return validate(steps);
      } catch (error) {
        const hint = !single && (turn.replan || 0) < 3 && recoverableToolError(steps, error);
        if (!hint) throw error;
        replan ??= hint;
        return null;
      }
    });
    if (replan) {
      turn.replan = (turn.replan || 0) + 1;
      for (const id of ids) this.seen.add(id);
      const data = this.screen?.previous?.startsWith(jpeg)
        ? this.screen.previous.slice(jpeg.length)
        : null;
      this.deadline(turn);
      for (const message of this.wire.results(
        calls.map((c) => ({ id: c.id, name: "desktop", response: { output: replan } })),
        data,
        !data,
      ))
        this.send(message);
      return;
    }
    if (!this.screen.previous && this.streaming && this.screen.reading) {
      await this.screen.reading;
      if (this.turn !== turn || turn.pending) return;
    }
    if (!this.screen.previous)
      throw Error("Waiting for a screen image. Retry your request.");
    if (single) {
      const first = batches[0][0];
      if (turn.builtin) {
        // Use the named window instead of sending a shortcut to the wrong app.
        const windowOp = windowOps.includes(turn.builtin.action);
        if (
          first.action !== turn.builtin.action &&
          !(
            turn.builtin.action === "save_screenshot" &&
            first.action === "copy_region"
          ) &&
          !(windowOp && ["click", "press", "move"].includes(first.action))
        )
          throw Error("Action did not match the spoken command.");
        batches[0] = validate([turn.builtin]);
      } else if (!["label", "box"].includes(first.action)) {
        throw Error("A pointing request can only draw a marker.");
      } else batches[0] = [first];
    }
    // Live providers can retry an action with a new call ID before the
    // updated screen arrives. Don't apply an identical input twice.
    const activeWindow =
      typeof this.front === "function" ? this.front()?.id || "" : "";
    const repeat =
      batches.flat().some((s) => s.action !== "wait") &&
      isDeepStrictEqual(turn.previous, batches);
    turn.attempts ??= new Map();
    const loopKeys = batches
      .flat()
      .map((s) => stepKey(s, process.platform, activeWindow))
      .filter(Boolean);
    const failedLoopKeys = loopKeys.filter(
      (k) =>
        (turn.attempts.get(k)?.failed || 0) >= 2 ||
        this.taskState.getFailures(k) >= 2,
    );
    const overTotalKeys = loopKeys.filter(
      (k) => (turn.attempts.get(k)?.total || 0) >= repeatLimit(k),
    );
    const repeatedLoop =
      !single &&
      !turn.retriedMiss &&
      (failedLoopKeys.length > 0 || overTotalKeys.length > 0);
    const forceBrainForLoop = overTotalKeys.length > 0;
    if ((repeat && turn.skipped) || (repeatedLoop && turn.loopSkipped)) {
      this.turn = null;
      clearTimeout(this.timer);
      this.done("Paused a repeated action. Ask to continue.");
      this.renewIfIdle();
      return;
    }
    turn.previous = batches;
    turn.skipped = repeat;
    turn.loopSkipped = repeatedLoop;
    turn.history ??= new Map();
    turn.pending = ids;
    turn.toolTurn = this.direct;
    turn.rounds += calls.length;
    for (const id of ids) this.seen.add(id);
    const results = [...bundledState];
    try {
      // Live audio has no initial text turn. Keep the first lookup local.
      if (!turn.observed && this.observe) {
        await this.observe(this.screen.previous, false);
        if (this.turn !== turn) return;
        turn.observed = true;
      }
      let needsScreen = false;
      for (const [i, steps] of batches.entries()) {
        if (needsScreen && !single) {
          results.push({
            id: calls[i].id,
            name: "desktop",
            response: {
              output:
                "Skipped. Inspect the current screen before continuing this task.",
            },
          });
          continue;
        }
        const skip = repeat || repeatedLoop || (i > 0 && single);
        let input = steps;
        if (!skip && turn.target && turn.reading) {
          const point = await turn.reading;
          if (this.turn !== turn) return;
          if (point)
            input = validate([
              { action: "label", text: turn.target, ...point },
            ]);
        }
        // Increment attempt counts BEFORE executing so failures/no-change loops count.
        if (!skip) {
          for (const s of input) {
            const k = stepKey(s, process.platform, activeWindow);
            if (!k) continue;
            const entry = turn.attempts.get(k) || {
              total: 0,
              failed: 0,
              consecutiveFailed: 0,
            };
            entry.total += 1;
            turn.attempts.set(k, entry);
          }
        }
        const blockedMsg = failedLoopKeys.length
          ? `Loop blocked: already tried [${[...new Set(failedLoopKeys)].join(", ")}] 2 times with no change or failure. The duplicate was skipped. Choose a DIFFERENT strategy now (another control id, keyboard, scroll, read_screen, or call plan_task).`
          : `Loop blocked: already tried [${[...new Set(overTotalKeys)].join(", ")}] repeatedly. The duplicate was skipped. Inspect the current screen and move to a different step or strategy instead of repeating it.`;
        const output = skip
          ? repeatedLoop
            ? blockedMsg
            : "This action already ran. The duplicate was skipped. Stop and wait for a new request."
          : await this.act(input);
        const expectFailed =
          typeof output === "string" &&
          output.includes('Expected "') &&
          output.includes(" not visible.");
        const failed =
          typeof output === "string" &&
          (output.includes(missedClick) ||
            output.includes(" did not work:") ||
            expectFailed);
        const noChange =
          typeof output === "string" && output.includes("No visible change");
        const missed =
          typeof output === "string" && output.includes(missedClick);
        if (!skip) {
          const outcome = missed
            ? "missed"
            : expectFailed
              ? "expect_failed"
              : failed
                ? "failed"
                : noChange
                  ? "unchanged"
                  : "ok";
          for (const s of input) {
            const k = stepKey(s, process.platform, activeWindow);
            if (k) {
              const entry = turn.attempts.get(k) || {
                total: 1,
                failed: 0,
                consecutiveFailed: 0,
              };
              if (failed || noChange) {
                entry.failed += 1;
                entry.consecutiveFailed = (entry.consecutiveFailed || 0) + 1;
                turn.attempts.set(k, entry);
                this.taskState.recordFailure(k);
              } else {
                entry.consecutiveFailed = 0;
                turn.attempts.set(k, entry);
                turn.history.set(k, (turn.history.get(k) || 0) + 1);
              }
            }
            this.taskState.recordAction({
              step: k || s.action,
              target: s.target || s.text || "",
              result: typeof output === "string" ? output.slice(0, 120) : "",
              outcome,
            });
          }
        }
        if (failed && batches.length === 1) turn.previous = null;
        // A moved button can have the same label on the refreshed screen.
        // Only a single unsent click can be reissued, never a partial batch.
        if (
          missed &&
          batches.length === 1 &&
          input.length === 1 &&
          input[0].action.includes("click") &&
          !turn.retriedMiss
        ) {
          turn.previous = null;
          turn.retriedMiss = true;
        }
        needsScreen =
          missed ||
          input.some(
            (s) =>
              ["gmail_compose", "select_file", "attach_file"].includes(
                s.action,
              ) ||
              (s.action === "save_screenshot" && s.text === "choose") ||
              s.effect === "send",
          );
        if (this.turn !== turn) return;
        results.push({
          id: calls[i].id,
          name: "desktop",
          response: { output: output || "Executed" },
        });
      }
      // The app already knows when an exact one-step request is complete.
      // Acknowledge it without asking the model to act or narrate again.
      if (single) {
        for (const message of this.wire.results(results, null, true))
          this.send(message);
        this.turn = null;
        turn.controller.abort();
        clearTimeout(this.timer);
        const output = results[0].response.output;
        if (/^(That request|The \w+ step) did not work:/.test(output)) {
          this.done(output.split(" Look at the new screenshot")[0]);
          this.renewIfIdle();
          return;
        }
        if (this.streaming && !turn.audible) this.acknowledge?.();
        this.done(
          turn.target
            ? "Marked · " + turn.target
            : windowOps.includes(turn.builtin?.action) ||
                ["save_screenshot", "select_file", "attach_file"].includes(
                  turn.builtin?.action,
                )
              ? results[0].response.output
              : "Done",
        );
        this.renewIfIdle();
        return;
      }
      this.arm();
      this.deadline(turn);
      const data = await this.screen.update(this.direct, true);
      if (this.turn !== turn) return;
      const lastOut = String(results.at(-1)?.response?.output || "");
      const hasRepeatedFailure = loopKeys.some(
        (k) => (turn.attempts.get(k)?.consecutiveFailed || 0) >= 2,
      );
      const minGap =
        typeof this.autoBrainGapMs === "number"
          ? this.autoBrainGapMs
          : AUTO_BRAIN_MIN_GAP_MS;
      const nowMs = Date.now();
      const gapOk =
        !turn.lastAutoBrainAt || nowMs - turn.lastAutoBrainAt >= minGap;
      if (
        !single &&
        typeof this.brain === "function" &&
        (turn.autoBrain || 0) < MAX_AUTO_BRAIN &&
        gapOk &&
        !lastOut.includes("Focused") &&
        (forceBrainForLoop || hasRepeatedFailure)
      ) {
        turn.autoBrain = (turn.autoBrain || 0) + 1;
        turn.lastAutoBrainAt = nowMs;
        try {
          console.warn("[stella] brain auto-escalating after:", lastOut.slice(0, 90));
          const advice = await this.callBrain(turn, {
            goal: turn.heard || "Complete the task and fix the failed step",
            context: lastOut,
            frame: this.screen.previous,
          });
          if (this.turn !== turn) return;
          if (advice)
            results.at(-1).response.output +=
              "\n[Gemini Brain Guidance]:\n" + advice;
          this.status("Thinking…");
        } catch (err) {
          const reason = String(err?.message || "error");
          console.warn("[stella] brain auto-escalation failed:", reason);
          if (this.turn !== turn) return;
          results.at(-1).response.output +=
            "\n" +
            JSON.stringify({
              status: "brain_unavailable",
              reason,
              next: "Continue directly with desktop actions using a different strategy.",
            });
        }
      }
      const hint = this.observe && (await this.observe(this.screen.previous));
      if (this.turn !== turn) return;
      if (hint) results.at(-1).response.output += "\n" + hint;
      if (this.taskState.hasTrackedState())
        results.at(-1).response.output +=
          "\n[Task state]\n" + this.taskState.summary();
      const zoomFrame = this.takeZoom?.();
      let imageData = data;
      if (zoomFrame?.startsWith(jpeg)) {
        imageData = zoomFrame.slice(jpeg.length);
      } else if (data && this.annotate && this.screen.previous?.startsWith(jpeg)) {
        const marked = await this.annotate(this.screen.previous);
        if (this.turn !== turn) return;
        if (marked?.startsWith(jpeg)) imageData = marked.slice(jpeg.length);
      }
      turn.pending = null;
      this.deadline(turn);
      for (const message of this.wire.results(results, imageData))
        this.send(message);
    } catch (e) {
      if (this.turn === turn) throw e;
    }
  }
  barge() {
    this.stopAudio?.();
    if (!this.turn) return;
    clearInterval(this.brainHeartbeat);
    this.brainHeartbeat = null;
    this.turn.controller.abort();
    this.turn = null;
    clearTimeout(this.timer);
    this.cancel();
    this.done("Listening…");
  }
  interrupt() {
    this.stopAudio?.();
    this.turn?.controller.abort();
    this.cancel();
    if (this.turn || this.speaking) {
      this.turn = null;
      this.speaking = false;
      this.handle = null;
      this.disconnect();
      if (this.streaming) this.connect().catch((e) => this.fail(e.message));
    }
  }
  disconnect({ keepDeadline = false } = {}) {
    this.inputRun = 0;
    this.quietBlocks = null;
    clearTimeout(this.timeout);
    clearInterval(this.brainHeartbeat);
    this.brainHeartbeat = null;
    if (!keepDeadline) clearTimeout(this.timer);
    this.screen?.close();
    this.screen = null;
    this.ready = false;
    this.connection = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.finishConnect?.();
    this.finishConnect = null;
  }
  close() {
    this.stopAudio?.();
    this.turn?.controller.abort();
    this.closed = true;
    this.turn = null;
    this.disconnect();
    this.handle = null;
  }
  fail(message) {
    if (this.closed) return;
    this.close();
    this.error(message);
  }
}
module.exports = { Gemini };
