const { setTimeout: delay } = require("node:timers/promises");

// Deep Gemini reasoning brain used for complex planning, coding,
// debugging, and error recovery alongside the fast live voice interface.
const endpoint =
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const allowedEfforts = new Set(["minimal", "low", "medium", "high", "xhigh"]);
const DEFAULT_EFFORT = "medium";
const BRAIN_MAX_EDGE = 1280;
const BRAIN_JPEG_QUALITY = 75;
const RATE_LIMIT_MIN_MS = 60_000;
const RATE_LIMIT_MAX_MS = 5 * 60_000;
const UNAVAILABLE_BLOCK_MS = 20_000;
const RETRY_503_BASE_MS = 800;
const fallbackModels = ["gemini-4-hydrogen", "gemini-3.8-flash"];
const retryableStatuses = new Set([403, 404, 429, 500, 503]);

function parseRetryAfter(value, nowMs = Date.now()) {
  if (value == null || value === "") return null;
  const trimmed = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  return null;
}

function defaultSleep(ms, signal) {
  return delay(ms, undefined, signal ? { signal } : undefined);
}

const systemPrompt = `You are Stella's deep-thinking planning Brain. You receive the user's goal, current task state (plan, saved facts, recent actions), any failed attempts and previous Brain advice, a full desktop screenshot (coordinates normalized 0–1000, origin top-left), and optional UI control hints ([id, role, label, center x, center y]).
Analyze the screenshot in careful detail: read active window titles, tabs, text, search boxes, dropdowns, system specs, code, menus, errors, dialogs, and clickable buttons.
Return a crisp, concrete action plan for the live executor:
1. State the exact current screen state or root cause in 1 short sentence.
2. Give the exact next 1–8 steps using Stella's actions (open_app, open_url, click_id when a control id is listed in hints, click with x,y center and visible target label as fallback, press like enter/primary+a/backspace/down, type, scroll, wait with optional seconds, zoom, read_screen, remember, task_state).
   - ALWAYS prefer click_id with the numeric id when the control appears in the hints list.
   - NEVER repeat a step listed as failed or unchanged in the attempt history; choose a different control, keyboard navigation, scroll, or search strategy.
   - For Windows Settings search boxes: after typing a query like "about", wait for text "About your PC" and click that exact matching suggestion by id (or press down+enter)—never stop at typing alone and never keep clicking Home.
   - For clicking inside a code editor area, omit target so focus stays inside the code box instead of jumping to a tab.
   - For multi-step research (e.g. checking PC specs then finding matching models on Hugging Face), explicitly call remember for the exact RAM/CPU/GPU values seen on screen before opening Chrome/Hugging Face, and update phases with task_state.
3. For each major step, state what visible screen text confirms it succeeded (so the executor can verify or pass expect.text_visible).
Never instruct running shell/terminal commands directly or inventing credentials.`;

function brainTool() {
  return {
    name: "plan_task",
    description:
      "Consult Stella's deep-reasoning Gemini 4 Brain with the latest desktop screenshot whenever a task is complex, long, involves writing/changing/debugging code, encounters an unfamiliar UI/error, or needs recovery after a step failed.",
    parametersJsonSchema: {
      type: "object",
      required: ["goal"],
      properties: {
        goal: {
          type: "string",
          description: "The user's complete goal or current sub-goal to plan.",
        },
        context: {
          type: "string",
          description:
            "What happened so far, any error message, or what failed on screen.",
        },
      },
    },
    behavior: "NON_BLOCKING",
  };
}

class Brain {
  constructor(
    key,
    {
      model = "gemini-4-hydrogen",
      effort = DEFAULT_EFFORT,
      request = fetch,
      onStatus,
      totalBudgetMs = 40000,
      firstModelMs = 20000,
      now = () => Date.now(),
      sleep = defaultSleep,
      jitter = () => Math.random(),
    } = {},
  ) {
    if (typeof key !== "string" || !key.trim())
      throw Error("Missing Gemini Brain API key.");
    this.key = key.trim();
    this.model = model || "gemini-4-hydrogen";
    const normalizedEffort = String(effort || DEFAULT_EFFORT).toLowerCase().trim();
    this.effort = allowedEfforts.has(normalizedEffort)
      ? normalizedEffort
      : DEFAULT_EFFORT;
    this.request = request;
    this.onStatus = onStatus;
    this.totalBudgetMs = totalBudgetMs;
    this.firstModelMs = firstModelMs;
    this.now = now;
    this.sleep = sleep;
    this.jitter = jitter;
    this.activeModel = this.model;
    this.circuit = new Map();
  }

  modelState(modelId) {
    let state = this.circuit.get(modelId);
    if (!state) {
      state = { blockedUntil: 0, wasBlocked: false };
      this.circuit.set(modelId, state);
    }
    return state;
  }

  blockModel(modelId, ms, status) {
    const state = this.modelState(modelId);
    const until = this.now() + ms;
    state.blockedUntil = Math.max(state.blockedUntil, until);
    if (!state.wasBlocked) {
      state.wasBlocked = true;
      console.warn(
        `[stella] brain model ${modelId} blocked for ${Math.ceil(ms / 1000)}s (HTTP ${status})`,
      );
    }
  }

  blockedResult(retryAfterMs) {
    const secs = Math.max(1, Math.ceil(retryAfterMs / 1000));
    this.onStatus?.("Brain busy, continuing without it");
    return {
      status: "brain_unavailable",
      reason: "rate_limited",
      retryAfterMs,
      message: `Brain is rate limited for ${secs} s. Continue directly with the screenshot and the control list.`,
    };
  }

  async think({
    goal,
    context = "",
    frame,
    hints = "",
    taskState = "",
    history = [],
    previousAdvice = [],
    signal,
  } = {}) {
    if (!goal || typeof goal !== "string") return "";
    const candidates = [
      this.activeModel,
      ...fallbackModels.filter((m) => m !== this.activeModel),
    ];
    const currentNow = this.now();
    const available = candidates.filter(
      (id) => this.modelState(id).blockedUntil <= currentNow,
    );
    if (!available.length) {
      const earliest = Math.min(
        ...candidates.map((id) => this.modelState(id).blockedUntil),
      );
      return this.blockedResult(Math.max(1000, earliest - currentNow));
    }

    this.onStatus?.("Thinking deeply…");
    const historyBlock =
      Array.isArray(history) && history.length
        ? "Attempt log (do NOT repeat failed/unchanged steps):\n" +
          history
            .slice(-12)
            .map(
              (h) =>
                `- ${h.step}${h.target ? " (" + h.target + ")" : ""}: ${h.outcome}${h.result ? " — " + h.result : ""}`,
            )
            .join("\n")
        : "";
    const adviceBlock =
      Array.isArray(previousAdvice) && previousAdvice.length
        ? "Previous Brain advice:\n" +
          previousAdvice
            .slice(-3)
            .map((a, idx) => `${idx + 1}. ${a}`)
            .join("\n")
        : "";
    const userParts = [
      {
        type: "text",
        text: [
          "User goal: " + goal.trim(),
          taskState ? "Task state:\n" + String(taskState).trim() : "",
          context ? "Current context / issue: " + context.trim() : "",
          historyBlock,
          adviceBlock,
          hints ? "Visible controls: " + hints : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
    ];
    if (typeof frame === "string" && frame.startsWith("data:image/")) {
      userParts.push({ type: "image_url", image_url: { url: frame } });
    }
    const deadline = performance.now() + this.totalBudgetMs;
    const totalSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(this.totalBudgetMs)])
      : AbortSignal.timeout(this.totalBudgetMs);
    const callModel = async (modelId, index) => {
      const remaining = Math.max(100, Math.floor(deadline - performance.now()));
      const perModelMs =
        index === 0 ? Math.min(remaining, this.firstModelMs) : remaining;
      const requestSignal = AbortSignal.any([
        totalSignal,
        AbortSignal.timeout(perModelMs),
      ]);
      return this.request(endpoint, {
        method: "POST",
        redirect: "error",
        signal: requestSignal,
        headers: {
          Authorization: "Bearer " + this.key,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: modelId,
          reasoning_effort: this.effort,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userParts },
          ],
        }),
      });
    };

    let lastError;
    let sawRateLimit = false;
    for (let i = 0; i < available.length; i++) {
      const modelId = available[i];
      if (signal?.aborted) throw signal.reason || Error("Aborted");
      if (totalSignal.aborted || performance.now() >= deadline) {
        lastError = lastError || Error("Gemini Brain total budget timed out.");
        break;
      }
      const state = this.modelState(modelId);
      if (state.wasBlocked) {
        state.wasBlocked = false;
        console.warn(`[stella] brain model ${modelId} recovered`);
      }

      let retried503 = false;
      while (true) {
        let res;
        try {
          res = await callModel(modelId, i);
        } catch (err) {
          if (signal?.aborted) throw err;
          console.warn(
            "[stella] brain timeout/error on",
            modelId + ":",
            err?.message || err,
          );
          lastError = err;
          break;
        }
        if (!res.ok) {
          res.body?.cancel?.().catch(() => {});
          if (res.status === 429) {
            sawRateLimit = true;
            const retryAfter = parseRetryAfter(
              res.headers?.get?.("retry-after"),
              this.now(),
            );
            const blockMs = Math.min(
              RATE_LIMIT_MAX_MS,
              Math.max(RATE_LIMIT_MIN_MS, retryAfter ?? 0),
            );
            this.blockModel(modelId, blockMs, 429);
            lastError = Error("Gemini Brain returned HTTP 429.");
            break;
          }
          if (res.status === 503) {
            if (!retried503 && !totalSignal.aborted && performance.now() < deadline) {
              retried503 = true;
              const backoff =
                RETRY_503_BASE_MS + Math.round(this.jitter() * 250);
              try {
                await this.sleep(backoff, totalSignal);
              } catch (err) {
                if (signal?.aborted) throw err;
                lastError = err;
                break;
              }
              continue;
            }
            sawRateLimit = true;
            this.blockModel(modelId, UNAVAILABLE_BLOCK_MS, 503);
            lastError = Error("Gemini Brain returned HTTP 503.");
            break;
          }
          if (retryableStatuses.has(res.status)) {
            console.warn(
              "[stella] brain fallback from",
              modelId,
              "(HTTP " + res.status + ")",
            );
            lastError = Error("Gemini Brain returned HTTP " + res.status + ".");
            break;
          }
          throw Error(
            res.status === 401
              ? "Check your GEMINI_BRAIN_API_KEY in .env."
              : "Gemini Brain returned HTTP " + res.status + ".",
          );
        }
        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content !== "string" || !content.trim()) {
          lastError = Error("Gemini Brain returned an empty plan.");
          break;
        }
        if (this.activeModel !== modelId) {
          console.warn("[stella] brain active model:", modelId);
          this.activeModel = modelId;
        }
        return content.trim();
      }
    }
    const postNow = this.now();
    if (
      sawRateLimit &&
      candidates.every((id) => this.modelState(id).blockedUntil > postNow)
    ) {
      const earliest = Math.min(
        ...candidates.map((id) => this.modelState(id).blockedUntil),
      );
      return this.blockedResult(Math.max(1000, earliest - postNow));
    }
    throw lastError || Error("Gemini Brain unavailable.");
  }
}

module.exports = {
  Brain,
  brainTool,
  parseRetryAfter,
  DEFAULT_EFFORT,
  BRAIN_MAX_EDGE,
  BRAIN_JPEG_QUALITY,
  RATE_LIMIT_MIN_MS,
  RATE_LIMIT_MAX_MS,
  UNAVAILABLE_BLOCK_MS,
};
