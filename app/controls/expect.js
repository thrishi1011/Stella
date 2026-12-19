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

module.exports = { checkExpect };
