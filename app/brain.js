// Deep Gemini reasoning brain used for complex planning, coding,
// debugging, and error recovery alongside the fast live voice interface.
const endpoint =
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const allowedEfforts = new Set(["minimal", "low", "medium", "high", "xhigh"]);
const fallbackModels = ["gemini-4-hydrogen", "gemini-3.8-flash"];
const retryableStatuses = new Set([403, 404, 429, 500, 503]);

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
      effort = "high",
      request = fetch,
      onStatus,
      totalBudgetMs = 40000,
      firstModelMs = 20000,
    } = {},
  ) {
    if (typeof key !== "string" || !key.trim())
      throw Error("Missing Gemini Brain API key.");
    this.key = key.trim();
    this.model = model || "gemini-4-hydrogen";
    const normalizedEffort = String(effort || "high").toLowerCase().trim();
    this.effort = allowedEfforts.has(normalizedEffort)
      ? normalizedEffort
      : "high";
    this.request = request;
    this.onStatus = onStatus;
    this.totalBudgetMs = totalBudgetMs;
    this.firstModelMs = firstModelMs;
    this.activeModel = this.model;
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
      const res = await this.request(endpoint, {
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
      return res;
    };

    const candidates = [
      this.activeModel,
      ...fallbackModels.filter((m) => m !== this.activeModel),
    ];
    let lastError;
    for (let i = 0; i < candidates.length; i++) {
      const modelId = candidates[i];
      if (signal?.aborted) throw signal.reason || Error("Aborted");
      if (totalSignal.aborted || performance.now() >= deadline) {
        lastError = lastError || Error("Gemini Brain total budget timed out.");
        break;
      }
      let res;
      try {
        res = await callModel(modelId, i);
      } catch (err) {
        if (signal?.aborted) throw err;
        console.warn("[stella] brain timeout/error on", modelId + ":", err?.message || err);
        lastError = err;
        continue;
      }
      if (!res.ok) {
        res.body?.cancel?.().catch(() => {});
        if (retryableStatuses.has(res.status)) {
          console.warn(
            "[stella] brain fallback from",
            modelId,
            "(HTTP " + res.status + ")",
          );
          lastError = Error("Gemini Brain returned HTTP " + res.status + ".");
          continue;
        }
        throw Error(
          res.status === 401
            ? "Check your GEMINI_BRAIN_API_KEY in .env."
            : res.status === 429
              ? "Gemini Brain rate limit reached. Try again shortly."
              : "Gemini Brain returned HTTP " + res.status + ".",
        );
      }
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content.trim()) {
        lastError = Error("Gemini Brain returned an empty plan.");
        continue;
      }
      if (this.activeModel !== modelId) {
        console.warn("[stella] brain active model:", modelId);
        this.activeModel = modelId;
      }
      return content.trim();
    }
    throw lastError || Error("Gemini Brain unavailable.");
  }
}

module.exports = { Brain, brainTool };
