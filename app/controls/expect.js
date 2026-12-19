const { readWords } = require("../pointing");

function normalize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Verify optional post-step expectations against the active window title
 * and/or local OCR words from the settled frame.
 *
 * Returns `{ ok: boolean, message: string, skippedOcr?: boolean }`.
 */
async function checkExpect(
  expect,
  { frame, readOcr = readWords, activeTitle = () => "", signal } = {},
) {
  if (!expect || typeof expect !== "object") {
    return { ok: true, message: "" };
  }
  const notes = [];
  if (expect.window_title_contains) {
    const title = String(activeTitle() || "");
    const needle = normalize(expect.window_title_contains);
    if (!title) {
      notes.push("(window title unavailable; title expectation skipped)");
    } else if (!normalize(title).includes(needle)) {
      return {
        ok: false,
        message: `Expected "${expect.window_title_contains}" not visible.`,
      };
    }
  }
  if (expect.text_visible) {
    let ocr = null;
    try {
      ocr = frame ? await readOcr(frame, signal) : null;
    } catch {
      ocr = null;
    }
    if (!ocr || !Array.isArray(ocr.words)) {
      notes.push("(OCR unavailable; text expectation skipped)");
      return { ok: true, message: notes.join(" "), skippedOcr: true };
    }
    const text = normalize(ocr.words.map((w) => w?.text || "").join(" "));
    if (!text.includes(normalize(expect.text_visible))) {
      return {
        ok: false,
        message: `Expected "${expect.text_visible}" not visible.`,
      };
    }
  }
  return { ok: true, message: notes.join(" ") };
}

function cleanScreenText(words, maxChars = 2000) {
  if (!Array.isArray(words) || !words.length) return "";
  const secretLine =
    /\b(?:sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{8,}|xox[baprs]-[a-z0-9-]+|bearer\s+[a-z0-9._-]+|api[_ -]?key\s*[:=]|password\s*[:=]|passcode\s*[:=]|secret\s*[:=]|otp\s*[:=]|verification code\s*[:=])/i;
  const lines = [];
  let current = [];
  for (const w of words) {
    const t = String(w?.text || "")
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .trim();
    if (t) current.push(t);
    if (w?.flags & 2) {
      if (current.length) lines.push(current.join(" "));
      current = [];
    }
  }
  if (current.length) lines.push(current.join(" "));
  const safe = lines
    .map((line) => (secretLine.test(line) ? "[redacted]" : line))
    .join("\n")
    .trim();
  return safe.length > maxChars ? safe.slice(0, maxChars - 1) + "…" : safe;
}

module.exports = { checkExpect, cleanScreenText };
