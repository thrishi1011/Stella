// Deep Gemini reasoning brain used for complex planning, coding,
// debugging, and error recovery alongside the fast live voice interface.
const endpoint =
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const allowedEfforts = new Set(["minimal", "low", "medium", "high", "xhigh"]);
const fallbackModels = ["gemini-4-hydrogen", "gemini-3.8-flash"];
const retryableStatuses = new Set([403, 404, 429, 500, 503]);

const systemPrompt = `You are Stella's deep-thinking planning Brain. You receive the user's goal, what is currently happening on screen (plus any failed action or error), a full desktop screenshot (coordinates normalized 0–1000, origin top-left), and optional UI control coordinates.
Analyze the screenshot in careful detail: read active window titles, tabs, text, search boxes, dropdowns, system specs, code, menus, errors, dialogs, and clickable buttons.
Return a crisp, concrete action plan for the live executor:
1. State the exact current screen state or root cause in 1 short sentence.
2. Give the exact next 1–8 steps using Stella's actions (open_app, open_url, click with accurate x,y center and visible target label, press like enter/primary+a/backspace/down, type, scroll, wait).
   - For Windows Settings search boxes: after typing a query like "About your PC", wait or press down+enter OR click the exact matching dropdown item you see on screen—never stop at typing alone.
   - For clicking inside a code editor area, omit target so focus stays inside the code box instead of jumping to a tab.
   - For multi-step research (e.g. checking PC specs then finding matching models on Hugging Face), explicitly extract & remember the exact RAM/CPU/GPU values seen on screen before opening Chrome/Hugging Face.
3. State what the next screenshot must visibly show to confirm this phase succeeded.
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
    this.activeModel = this.model;
  }

  async think({ goal, context = "", frame, hints = "", signal } = {}) {
    if (!goal || typeof goal !== "string") return "";
    this.onStatus?.("Thinking deeply…");
    const userParts = [
      {
        type: "text",
        text: [
          "User goal: " + goal.trim(),
          context ? "Current context / issue: " + context.trim() : "",
          hints ? "Visible controls: " + hints : "",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ];
    if (typeof frame === "string" && frame.startsWith("data:image/")) {
      userParts.push({ type: "image_url", image_url: { url: frame } });
    }
    const callModel = async (modelId) => {
      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(25000)])
        : AbortSignal.timeout(25000);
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
    for (const modelId of candidates) {
      let res;
      try {
        res = await callModel(modelId);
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
