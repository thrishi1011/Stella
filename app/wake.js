const spec = require("./wake.json");

const PREFERRED_RECOGNIZERS = ["en-US", "en-IN", "en-GB", "en-AU", "en-CA"];

/**
 * Pick the best installed English speech recognizer culture in priority order.
 * Returns the exact culture string from `cultures`, or null if none is English.
 */
function pickRecognizer(cultures) {
  if (!Array.isArray(cultures) || !cultures.length) return null;
  const cleaned = cultures
    .filter((c) => typeof c === "string" && c.trim())
    .map((c) => c.trim());
  for (const preferred of PREFERRED_RECOGNIZERS) {
    const match = cleaned.find(
      (c) => c.toLowerCase() === preferred.toLowerCase(),
    );
    if (match) return match;
  }
  return cleaned.find((c) => /^en(?:[-_]|$)/i.test(c)) || null;
}

/**
 * Map a structured `ERROR ...` line or PowerShell stderr text to a user-friendly
 * message and whether retrying is pointless (`permanent`).
 */
function classifyWakeError(raw) {
  const text = String(raw || "").trim();
  const lower = text.toLowerCase();
  if (lower.includes("no-recognizer")) {
    const detail = text.replace(/^ERROR\s+no-recognizer\s*/i, "").trim();
    return {
      permanent: true,
      code: "no-recognizer",
      message: detail
        ? `No English Windows speech recognizer installed (found: ${detail}). Install English speech in Windows Settings → Time & language → Speech.`
        : "No English Windows speech recognizer installed. Install English speech in Windows Settings → Time & language → Speech.",
    };
  }
  if (lower.includes("device-busy") || lower.includes("in use") || lower.includes("busy")) {
    return {
      permanent: false,
      code: "device-busy",
      message: "Microphone is busy in another app. Will retry when available.",
    };
  }
  if (
    lower.includes("no-microphone") ||
    lower.includes("no audio input") ||
    lower.includes("microphone") ||
    lower.includes("access is denied") ||
    lower.includes("0x80070005")
  ) {
    return {
      permanent: true,
      code: "no-microphone",
      message:
        "Microphone unavailable or permission denied. Check Windows Settings → Privacy & security → Microphone.",
    };
  }
  if (
    lower.includes("blocked") ||
    lower.includes("executionpolicy") ||
    lower.includes("unauthorizedaccess") ||
    lower.includes("cannot be loaded")
  ) {
    return {
      permanent: true,
      code: "blocked",
      message:
        "PowerShell blocked wake script execution. Check Windows execution policy or security software.",
    };
  }
  return {
    permanent: false,
    code: "unknown",
    message:
      text.replace(/^ERROR\s*/i, "").slice(0, 180) ||
      "Check microphone permission and Windows English speech.",
  };
}

class Listener {
  until = 0;
  hear(raw, now = Date.now(), requirePrefix = false) {
    let s = String(raw || "")
      .trim()
      .toLowerCase()
      .replace(/[,.!?…]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const prefix = spec.wake.find((p) => s === p || s.startsWith(p + " "));
    if (prefix) s = s.slice(prefix.length).trim();
    const command = Object.keys(spec.commands).find((k) =>
      spec.commands[k].includes(s),
    );
    if (command === "stop") return "stop";
    if (!prefix && (requirePrefix || now >= this.until)) return;
    if (command === "sleep") {
      this.until = 0;
      return command;
    }
    // In cloud/live mode, "Hey Stella <anything>" starts AI voice in one breath
    // (System.Speech AppendWildcard emits "hey stella ...").
    if (!command) {
      if (prefix && (requirePrefix || !s)) {
        this.until = now + 30000;
        return "wake";
      }
      return;
    }
    this.until = now + 30000;
    return command;
  }
}

module.exports = {
  Listener,
  pickRecognizer,
  classifyWakeError,
  PREFERRED_RECOGNIZERS,
};
