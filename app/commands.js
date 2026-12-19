const { quickCommand } = require("./languages");
const { shortcut } = require("./shortcuts");
const { windowsApps } = require("./windows-apps");
const windows = require("./window-control");
const { fileActions, validateFile } = require("./task-files");
const { parseWebsite, normalizeAppQuery } = require("./launcher");
const folders = ["desktop", "downloads", "documents", "pictures", "videos"];
const programs = {
  calendar: ["Calendar", "outlookcal:"],
  mail: ["Mail", "mailto:"],
  calculator: ["Calculator", "calc.exe"],
  notes: ["Notes", "notepad.exe"],
  files: ["Finder", "explorer.exe"],
  browser: ["Safari", "https://www.google.com"],
  settings: ["System Settings", "ms-settings:"],
  music: ["Music", "spotify:"],
  camera: ["Photo Booth", "microsoft.windows.camera:"],
  spotify: ["Spotify", "spotify:"],
  chrome: ["Google Chrome", "chrome.exe"],
  slack: ["Slack", "slack:"],
  textedit: ["TextEdit", "notepad.exe"],
  notepad: ["TextEdit", "notepad.exe"],
};
const appNames = [...Object.keys(programs), ...folders];
if (process.platform === "win32") appNames.push(...windowsApps);
// Names models often use for the same programs.
const aliases = {
  safari: "browser",
  "web browser": "browser",
  "default browser": "browser",
  "google chrome": "chrome",
  "microsoft edge": "edge",
  "microsoft word": "word",
  "microsoft excel": "excel",
  "microsoft powerpoint": "powerpoint",
  "power point": "powerpoint",
  "microsoft teams": "teams",
  "visual studio code": "vscode",
  "vs code": "vscode",
  finder: "files",
  "file explorer": "files",
  "system settings": "settings",
  "system preferences": "settings",
  "photo booth": "camera",
  "apple music": "music",
};
// "Chrome", "Google Chrome.app" and "Safari" mean listed programs.
function appName(text) {
  const name = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\.app$/, "");
  return Object.hasOwn(aliases, name) ? aliases[name] : name;
}
// Every desktop driver accepts these chords.
const chordPattern =
  "(?:(?:primary|ctrl|alt|shift|meta)\\s*\\+\\s*){0,4}(?:[a-z0-9,./=[\\]-]|space|enter|tab|escape|backspace|delete|home|end|left|right|up|down|pageup|pagedown)";
const chordOnly = new RegExp("^" + chordPattern + "$", "i");
// Models and people spell the same keys many ways. Map every alias onto a
// canonical chord the drivers and chordPattern already accept.
const aliasKeys = {
  control: "ctrl",
  ctl: "ctrl",
  cmd: "primary",
  command: "primary",
  win: "meta",
  windows: "meta",
  super: "meta",
  os: "meta",
  gui: "meta",
  option: "alt",
  opt: "alt",
  return: "enter",
  cr: "enter",
  esc: "escape",
  del: "delete",
  bs: "backspace",
  spacebar: "space",
  "space bar": "space",
  arrowup: "up",
  arrow_up: "up",
  "arrow up": "up",
  arrowdown: "down",
  arrow_down: "down",
  "arrow down": "down",
  arrowleft: "left",
  arrow_left: "left",
  "arrow left": "left",
  arrowright: "right",
  arrow_right: "right",
  "arrow right": "right",
  pgup: "pageup",
  page_up: "pageup",
  "page up": "pageup",
  prior: "pageup",
  pgdn: "pagedown",
  page_down: "pagedown",
  "page down": "pagedown",
  next: "pagedown",
  equal: "=",
  equals: "=",
  minus: "-",
  dash: "-",
  hyphen: "-",
  comma: ",",
  period: ".",
  dot: ".",
  slash: "/",
  forwardslash: "/",
  bracketleft: "[",
  leftbracket: "[",
  bracketright: "]",
  rightbracket: "]",
};
// Empty components stay in the result so chordOnly and the drivers reject
// "+delete", "ctrl++a" and "ctrl+enter+" instead of dropping them. A literal
// plus stays unsupported: unshifted "=" types "=" on a US layout.
function normalizeShortcut(value) {
  return value
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s*\+\s*/g, "+")
    .split("+")
    .map((part) => (Object.hasOwn(aliasKeys, part) ? aliasKeys[part] : part))
    .join("+");
}

// Workflows also accept these prefixes but their values are case-sensitive.
function withoutCommandPrefix(input) {
  return input
    .replace(/^(?:hey,?\s+)?(?:open\s*sky|stella),?\s+/i, "")
    .replace(/^(?:please,?\s+)?(?:can|could)\s+you\s+/i, "")
    .replace(/^please,?\s+/i, "");
}
function spoken(input) {
  const text = input
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "")
    .trim()
    .replace(/\s+/g, " ");
  return withoutCommandPrefix(text).replace(/,? please$/, "");
}
const chineseCommands = (language = "auto") =>
  ["auto", "zh", "zh-Hans", "zh-Hant"].includes(language);
const arrows = { 左: "left", 右: "right", 上: "up", 下: "down" };

function local(input, language, platform = process.platform) {
  input = require("./stella-commands").translateCommand(input, platform);
  const typed = /^type ([\s\S]+)$/i.exec(input.trimStart());
  if (typed && typed[1].trim()) return { action: "type", text: typed[1] };
  const label = /^label ([\s\S]+)$/i.exec(input.trim());
  if (label) return { action: "label", text: label[1], x: 500, y: 400 };
  if (chineseCommands(language)) {
    if (
      /^(?:打开|打開|开启|開啟) *(?:Google +)?Chrome[。！.!]?$/i.test(
        input.trim(),
      )
    )
      return { action: "open", text: "chrome" };
    const arrow = /^按下?向([左右上下])[键鍵][。！.!]?$/.exec(input.trim());
    if (arrow) return { action: "press", text: arrows[arrow[1]] };
  }
  const text = spoken(input);
  if (
    /^(?:save (?:a |the )?screenshot here|screenshot (?:yahan|yaha|idhar) (?:pe |par )?save (?:karo|kar do|kar de))$/.test(
      text,
    )
  )
    return { action: "save_screenshot", text: "choose" };
  const folder =
    /^(?:save (?:a |the )?screenshot (?:to|in|on) (?:my )?|screenshot (?:leke |le kar |lekar )?)(desktop|downloads|pictures|documents)(?: (?:mein|me|pe|par) save (?:kar do|karo|kar de))?$/.exec(
      text,
    );
  if (folder) return { action: "save_screenshot", text: folder[1] };
  if (
    /^(?:choose a file|select (?:a |this )?file|(?:is |ye |yeh )?file (?:ko )?(?:yahan |yaha )?(?:select|choose) (?:karo|kar lo|kar le|kar do))$/.test(
      text,
    )
  )
    return { action: "select_file" };
  if (
    /^(?:attach (?:the |this )?(?:file|screenshot)|(?:file|screenshot) attach (?:karo|kar do))$/.test(
      text,
    )
  )
    return { action: "attach_file" };
  if (platform !== "linux") {
    const windowStep = windows.windowCommand(text);
    if (windowStep) return windowStep;
  }
  if (
    /^(?:save (?:a |the )?screenshot|take (?:a )?screenshot and save it|screenshot (?:le(?: lo)?(?: aur)? )?save (?:karo|kar do|kar de)|screenshot (?:lo|le lo|le)|स्क्रीनशॉट (?:ले लो|लो|सेव करो))$/u.test(
      text,
    )
  )
    return { action: "save_screenshot" };
  // "Open up Safari", "open the calculator app" and "open my pictures folder".
  const open =
    /^open (?:up )?(?:(?:my|the) )?([a-z ]+?)(?: (app|folder))?$/.exec(text);
  if (open) {
    const name = appName(open[1]);
    const kind = open[2];
    if (
      (kind !== "app" && folders.includes(name)) ||
      (kind !== "folder" &&
        (Object.hasOwn(programs, name) ||
          (platform === "win32" && windowsApps.includes(name))))
    )
      return { action: "open", text: name };
  }
  const step = shortcut(text, platform);
  if (step) return step;
  // Keep punctuation keys (press primary+.) intact and accept key aliases.
  // Normalize and validate each candidate in order: the raw text, then
  // prefixes stripped with the literal period kept, then the spoken form.
  // An invalid candidate falls through, so negations and added actions that
  // merely contain "press ..." stay rejected.
  const key = /^press ([\s\S]+)$/i;
  const spaced = input.trim().replace(/\s+/g, " ");
  for (const candidate of [input.trim(), withoutCommandPrefix(spaced), text]) {
    const chord = key.exec(candidate);
    if (!chord) continue;
    const press = normalizeShortcut(chord[1]);
    if (chordOnly.test(press)) return { action: "press", text: press };
  }
  if (text === "click") return { action: "click" };
  const record = /^record (\d+)(?: seconds?)?$/.exec(text);
  if (record) return { action: "record", seconds: +record[1] };
  return quickCommand(input, language);
}

// Resolve a short follow-up only after a successful local scroll. Never infer
// clicks, target coordinates, or a direction from a model's previous actions.
class LocalCommands {
  constructor(now = () => performance.now()) {
    this.now = now;
  }
  reset() {
    this.previous = null;
  }
  match(input, language = "auto") {
    const previous = this.previous;
    this.reset();
    if (
      previous &&
      this.now() - previous.at < 15000 &&
      (/^(?:a little more|a bit more|scroll a little more)$/.test(
        spoken(input),
      ) ||
        (chineseCommands(language) &&
          /^(?:再滚动一点|再滾動一點|再捲動一點)[。！？.!?]?$/.test(
            input.trim(),
          )))
    )
      return { action: "scroll", dy: previous.direction * 200 };
    return local(input, language);
  }
  completed(step) {
    if (step.action === "scroll" && step.dy)
      this.previous = { at: this.now(), direction: Math.sign(step.dy) };
  }
}
const actions = [
  ...windows.operations,
  ...fileActions,
  "open",
  "open_app",
  "open_url",
  "move",
  "click",
  "click_id",
  "double_click",
  "right_click",
  "scroll",
  "press",
  "type",
  "label",
  "box",
  "line",
  "copy_region",
  "zoom",
  "read_screen",
  "record",
  "wait",
];
const { effects } = require("./controls/cost");
const number = { type: "number", minimum: 0, maximum: 1000 };
const maxSteps = 8;
const tool = {
  type: "function",
  name: "desktop",
  description: `Perform 1–${maxSteps} ordered actions per call, including waits. All positions and dimensions use 0 to 1000 on each axis. Inspect the new screen before the next batch.`,
  parameters: {
    type: "object",
    required: ["steps"],
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: maxSteps,
        items: {
          type: "object",
          required: ["action", "effect"],
          properties: {
            action: { type: "string", enum: actions },
            x: number,
            y: number,
            w: number,
            h: number,
            id: {
              type: "integer",
              minimum: 1,
              maximum: 200,
              description:
                "For click_id: numeric control id from the numbered screenshot and hints list.",
            },
            button: {
              type: "string",
              enum: ["left", "right"],
              description: "For click_id: mouse button (default left).",
            },
            count: {
              type: "integer",
              minimum: 1,
              maximum: 2,
              description: "For click_id: click count 1 or 2 (default 1).",
            },
            text: {
              type: "string",
              description:
                "For window commands use a named app (" +
                Object.keys(windows.apps).join(", ") +
                "). For save_screenshot omit text or use desktop, documents, downloads, pictures or choose. For select_file give a basename or omit it for a picker. For gmail_compose provide one email address. Omit text for attach_file. For open_app give any desktop or Start Menu app name (e.g. PowerPoint, Discord, Brave, Paint). For open_url give any website URL or domain (e.g. https://claude.ai, youtube.com). Otherwise literal typing, label, shortcut or listed app name: " +
                appNames.join(", "),
            },
            target: {
              type: "string",
              description:
                "For clicks: the visible text or accessible name of the element to click, e.g. Search or Subscribe. Used to land exactly on it. For open_url: optional browser name (e.g. Brave, Chrome, Edge).",
            },
            dy: {
              type: "integer",
              description: "Scroll amount. Positive down.",
            },
            seconds: {
              type: "number",
              description: "For record: 1–15 seconds. For wait: optional 1–10 seconds (default 0.8).",
            },
            expect: {
              type: "object",
              description:
                "Optional post-step verification after the screen settles.",
              properties: {
                text_visible: {
                  type: "string",
                  description:
                    "Visible text expected on screen (checked via local OCR).",
                },
                window_title_contains: {
                  type: "string",
                  description:
                    "Substring expected in the active window name/title.",
                },
              },
            },
            effect: {
              type: "string",
              enum: effects,
              description:
                "What this step itself causes. pay: buys, books or orders. delete: removes anything. send: sends, posts, publishes or shares. move: moves or renames files. run: runs a command. agree: accepts terms, installs or grants access. Otherwise none. Stella handles any approval itself; never ask the user.",
            },
          },
        },
      },
    },
  },
};
function validate(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > maxSteps)
    throw Error(`Expected 1–${maxSteps} actions`);
  for (const s of steps) {
    if (s?.action === "left_click") s.action = "click";
    if (!s || !actions.includes(s.action)) throw Error("Unsupported action");
    const { action: a, x, y, w, h } = s;
    if (fileActions.includes(a)) validateFile(s);
    if (windows.operations.includes(a)) {
      if (
        typeof s.text !== "string" ||
        !Object.hasOwn(windows.apps, appName(s.text))
      )
        throw Error("Unsupported window target");
      s.text = appName(s.text);
    }
    if (
      ["open", "open_app", "open_url", "type", "press", "label"].includes(a) &&
      (typeof s.text !== "string" || !s.text || s.text.length > 5000)
    )
      throw Error("Invalid text");
    // An optional hint for local targeting. Drop anything unusable instead
    // of failing the whole call.
    if (s.target !== undefined) {
      const target =
        typeof s.target === "string"
          ? s.target
              .replace(/[\p{Cc}\p{Cf}]/gu, " ")
              .trim()
              .slice(0, 120)
          : "";
      if (target && (a.includes("click") || a === "open_url"))
        s.target = target;
      else delete s.target;
    }
    if (a === "open") {
      const name = appName(s.text);
      if (!appNames.includes(name)) throw Error("Unsupported app");
      s.text = name;
    }
    if (a === "open_app") s.text = normalizeAppQuery(s.text);
    if (a === "open_url") s.text = parseWebsite(s.text);
    if (a === "press") {
      s.text = normalizeShortcut(s.text);
      if (!chordOnly.test(s.text)) throw Error("Unsupported shortcut");
    }
    if (a === "scroll") {
      if (
        typeof s.dy !== "number" ||
        !Number.isFinite(s.dy) ||
        Math.abs(s.dy) > 3000
      )
        throw Error("Invalid scroll amount");
      s.dy = Math.round(s.dy);
      if (!s.dy) throw Error("Invalid scroll amount");
    }
    if (
      a === "record" &&
      (!Number.isInteger(s.seconds) || s.seconds < 1 || s.seconds > 15)
    )
      throw Error("Record 1–15 seconds");
    if (
      a === "wait" &&
      s.seconds !== undefined &&
      (!Number.isFinite(s.seconds) || s.seconds < 1 || s.seconds > 10)
    )
      throw Error("Wait 1–10 seconds");
    if (s.expect !== undefined) {
      if (!s.expect || typeof s.expect !== "object" || Array.isArray(s.expect))
        throw Error("Invalid expect condition");
      const clean = {};
      for (const k of ["text_visible", "window_title_contains"]) {
        if (s.expect[k] !== undefined) {
          if (typeof s.expect[k] !== "string")
            throw Error("Invalid expect condition");
          const v = s.expect[k]
            .replace(/[\p{Cc}\p{Cf}]/gu, " ")
            .trim()
            .slice(0, 120);
          if (v) clean[k] = v;
        }
      }
      if (!Object.keys(clean).length) throw Error("Invalid expect condition");
      s.expect = clean;
    }
    if (a === "click_id") {
      if (!Number.isInteger(s.id) || s.id < 1 || s.id > 200)
        throw Error("Invalid control id");
      if (s.button !== undefined && !["left", "right"].includes(s.button))
        throw Error("Invalid mouse button");
      if (s.count !== undefined && s.count !== 1 && s.count !== 2)
        throw Error("Invalid click count");
      if (s.button === "right" && s.count === 2)
        throw Error("Cannot double right-click");
    }
    if (
      ["move", "label", "line", "box", "copy_region", "zoom"].includes(a) ||
      x != null ||
      y != null ||
      (a === "read_screen" && (w != null || h != null))
    ) {
      if (![x, y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1000))
        throw Error("Invalid position");
    }
    if (
      (["box", "line", "copy_region", "zoom"].includes(a) ||
        (a === "read_screen" &&
          (x != null || y != null || w != null || h != null))) &&
      (![w, h].every((n) => Number.isFinite(n) && n > 0) ||
        x + w > 1000 ||
        y + h > 1000)
    )
      throw Error("Invalid region");
  }
  return steps;
}
function recoverableToolError(steps, error) {
  if (!Array.isArray(steps) || !steps.length) return null;
  const msg = String(error?.message || "");
  if (/^Expected 1–\d+ actions$/.test(msg))
    return `No actions ran. Keep each batch to 1–${maxSteps} actions, inspect the updated screen after each batch, and continue step by step until the entire task is done.`;
  if (msg === "Unsupported app")
    return "No actions ran. Use open_app (not open) to open any installed desktop app or program by name, then continue the task.";
  if (msg === "Unsupported shortcut")
    return "No actions ran: unsupported shortcut. Click the visible button on screen or use supported keys (primary+a/c/v/l/r, enter, tab, escape, arrows), then continue the task.";
  if (msg === "Unsupported window target")
    return "No actions ran: unsupported window target. Use open_app to open or focus that app, or click it directly on screen, then continue the task.";
  return null;
}
module.exports = {
  chineseCommands,
  spoken,
  withoutCommandPrefix,
  local,
  normalizeShortcut,
  LocalCommands,
  programs,
  folders,
  validate,
  recoverableToolError,
  tool,
  maxSteps,
};
