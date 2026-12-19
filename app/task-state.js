// Persistent task state for long multi-step desktop tasks.
// Survives Gemini Live sliding-window context compression by injecting a
// compact summary into tool results and turn openings.

const MAX_PHASES = 12;
const MAX_FACTS = 40;
const MAX_KEY_CHARS = 60;
const MAX_VALUE_CHARS = 500;
const MAX_LOG = 30;
const MAX_ADVICE = 3;
const MAX_ADVICE_CHARS = 600;
const MAX_GOAL_CHARS = 400;
const MAX_SUMMARY_CHARS = 1500;
const VALID_STATUSES = new Set(["pending", "active", "done", "failed"]);

// Filter obvious credentials/tokens without blocking normal specs like
// "16.0 GB DDR5 5600 MT/s" or "Intel Core i7-13700H".
const SECRET_PATTERN =
  /\b(?:sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{8,}|xox[baprs]-[a-z0-9-]+|bearer\s+[a-z0-9._-]+|api[_ -]?key\s*[:=]|password\s*[:=]|passcode\s*[:=]|secret\s*[:=]|otp\s*[:=]|verification code\s*[:=])/i;

function sanitizeText(value, maxChars) {
  if (value === undefined || value === null) return "";
  const cleaned = String(value)
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "";
  if (SECRET_PATTERN.test(cleaned)) return "";
  return cleaned.slice(0, maxChars);
}

class TaskState {
  constructor() {
    this.goal = "";
    this.phases = [];
    this.facts = new Map();
    this.log = [];
    this.failures = new Map();
    this.advice = [];
  }

  reset(goal = "", { keepFacts = false } = {}) {
    const savedFacts = keepFacts ? new Map(this.facts) : new Map();
    this.goal = sanitizeText(goal, MAX_GOAL_CHARS);
    this.phases = [];
    this.facts = savedFacts;
    this.log = [];
    this.failures = new Map();
    this.advice = [];
  }

  setGoal(goal) {
    const cleaned = sanitizeText(goal, MAX_GOAL_CHARS);
    if (cleaned) this.goal = cleaned;
  }

  hasTrackedState() {
    return (
      this.phases.length > 0 ||
      this.facts.size > 0 ||
      this.failures.size > 0 ||
      this.advice.length > 0
    );
  }

  setPlan(phases) {
    if (!Array.isArray(phases)) return this.phases;
    this.phases = phases
      .slice(0, MAX_PHASES)
      .map((entry) => {
        if (typeof entry === "string") {
          const title = sanitizeText(entry, 120);
          return title ? { title, status: "pending", note: "" } : null;
        }
        const title = sanitizeText(entry?.title, 120);
        if (!title) return null;
        const status = VALID_STATUSES.has(entry?.status)
          ? entry.status
          : "pending";
        const note = sanitizeText(entry?.note, 160);
        return { title, status, note };
      })
      .filter(Boolean);
    return this.phases;
  }

  updatePhase({ index, title, status, note } = {}) {
    let phase = null;
    if (Number.isInteger(index) && index >= 1 && index <= this.phases.length) {
      phase = this.phases[index - 1];
    } else if (typeof title === "string" && title.trim()) {
      const target = title.trim().toLowerCase();
      phase = this.phases.find((p) => p.title.toLowerCase() === target) || null;
      if (!phase && this.phases.length < MAX_PHASES) {
        const cleanTitle = sanitizeText(title, 120);
        if (cleanTitle) {
          phase = { title: cleanTitle, status: "pending", note: "" };
          this.phases.push(phase);
        }
      }
    }
    if (!phase) return null;
    if (VALID_STATUSES.has(status)) phase.status = status;
    if (note !== undefined) phase.note = sanitizeText(note, 160);
    return phase;
  }

  remember(key, value) {
    const cleanKey = sanitizeText(key, MAX_KEY_CHARS);
    const cleanValue = sanitizeText(value, MAX_VALUE_CHARS);
    if (!cleanKey || !cleanValue) {
      return { saved: false, reason: "Rejected empty or secret-like fact." };
    }
    if (!this.facts.has(cleanKey) && this.facts.size >= MAX_FACTS) {
      const oldest = this.facts.keys().next().value;
      this.facts.delete(oldest);
    }
    this.facts.set(cleanKey, cleanValue);
    return { saved: true, key: cleanKey, value: cleanValue };
  }

  recordAction({ step, target = "", result = "", outcome = "ok" } = {}) {
    const entry = {
      step: sanitizeText(step, 80),
      target: sanitizeText(target, 60),
      result: sanitizeText(result, 120),
      outcome: sanitizeText(outcome, 24) || "ok",
    };
    this.log.push(entry);
    while (this.log.length > MAX_LOG) this.log.shift();
  }

  recordFailure(key) {
    if (!key) return 0;
    const count = (this.failures.get(key) || 0) + 1;
    this.failures.set(key, count);
    return count;
  }

  getFailures(key) {
    return key ? this.failures.get(key) || 0 : 0;
  }

  addAdvice(text) {
    const clean = sanitizeText(text, MAX_ADVICE_CHARS);
    if (!clean) return;
    this.advice.push(clean);
    while (this.advice.length > MAX_ADVICE) this.advice.shift();
  }

  recentLog(n = 8) {
    return this.log.slice(-n);
  }

  summary(maxChars = MAX_SUMMARY_CHARS) {
    const lines = [];
    if (this.goal) lines.push("Goal: " + this.goal);
    if (this.phases.length) {
      lines.push("Phases:");
      this.phases.forEach((p, idx) => {
        const mark =
          p.status === "done"
            ? "[x]"
            : p.status === "active"
              ? "[>]"
              : p.status === "failed"
                ? "[!]"
                : "[ ]";
        lines.push(
          `  ${idx + 1}. ${mark} ${p.title}${p.note ? " — " + p.note : ""}`,
        );
      });
    }
    if (this.facts.size) {
      lines.push("Facts:");
      for (const [k, v] of this.facts) lines.push(`  - ${k}: ${v}`);
    }
    const recent = this.recentLog(8);
    if (recent.length) {
      lines.push("Recent:");
      for (const r of recent) {
        lines.push(
          `  - ${r.step}${r.target ? " (" + r.target + ")" : ""}: ${r.outcome}${r.result ? " — " + r.result : ""}`,
        );
      }
    }
    const text = lines.join("\n");
    if (text.length <= maxChars) return text;
    return text.slice(0, maxChars - 1) + "…";
  }
}

const rememberDefinition = {
  type: "function",
  name: "remember",
  description:
    "Save an important fact or value read from the screen (e.g. pc_ram, pc_cpu, pc_gpu, model_name) so it persists across long tasks and context compression.",
  parameters: {
    type: "object",
    required: ["key", "value"],
    properties: {
      key: {
        type: "string",
        description: "Short identifier for the fact (max 60 chars, e.g. pc_ram).",
      },
      value: {
        type: "string",
        description: "Value to store (max 500 chars; never store passwords or API keys).",
      },
    },
  },
};

const taskStateDefinition = {
  type: "function",
  name: "task_state",
  description:
    "Track the phase-by-phase plan for any task with more than 2 steps. Use set_plan first, update_phase as phases start/finish/fail, or show to inspect current state and facts.",
  parameters: {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["set_plan", "update_phase", "show"],
      },
      phases: {
        type: "array",
        items: { type: "string" },
        description: "For set_plan: ordered list of short phase titles (max 12).",
      },
      phase_index: {
        type: "integer",
        minimum: 1,
        maximum: MAX_PHASES,
        description: "For update_phase: 1-based phase number.",
      },
      title: {
        type: "string",
        description: "For update_phase: phase title (if omitting phase_index).",
      },
      status: {
        type: "string",
        enum: ["pending", "active", "done", "failed"],
        description: "For update_phase: new status.",
      },
      note: {
        type: "string",
        description: "Optional brief note for the phase.",
      },
    },
  },
};

function geminiDeclaration(def) {
  return {
    name: def.name,
    description: def.description,
    parametersJsonSchema: def.parameters,
    behavior: "NON_BLOCKING",
  };
}

const rememberTool = () => geminiDeclaration(rememberDefinition);
const taskStateTool = () => geminiDeclaration(taskStateDefinition);

module.exports = {
  TaskState,
  sanitizeText,
  rememberDefinition,
  taskStateDefinition,
  rememberTool,
  taskStateTool,
  MAX_PHASES,
  MAX_FACTS,
  MAX_VALUE_CHARS,
  MAX_LOG,
  MAX_SUMMARY_CHARS,
};
