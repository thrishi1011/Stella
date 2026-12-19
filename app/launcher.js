const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { win32: winPath, extname, basename } = require("node:path");
const { existsSync, readdirSync } = require("node:fs");

const execFileAsync = promisify(execFile);

const MAX_URL_LENGTH = 2048;
const MAX_APP_LENGTH = 120;
const CACHE_TTL_MS = 60_000;

const APP_ALIASES = {
  ppt: "powerpoint",
  "ms powerpoint": "powerpoint",
  "microsoft powerpoint": "powerpoint",
  "vs code": "visual studio code",
  vscode: "visual studio code",
  "file explorer": "file explorer",
  explorer: "file explorer",
  files: "file explorer",
  terminal: "windows terminal",
  wt: "windows terminal",
  calc: "calculator",
  cmd: "command prompt",
  browser: "google chrome",
  chrome: "google chrome",
  edge: "microsoft edge",
  word: "word",
  excel: "excel",
};

const NOISE_WORDS = /\b(?:uninstall|readme|release notes|documentation)\b/i;

function parseWebsite(raw) {
  if (typeof raw !== "string") throw Error("Invalid website address.");
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_URL_LENGTH ||
    /[\s"'`<>\p{Cc}\p{Cf}]/u.test(trimmed)
  )
    throw Error("Invalid website address.");
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
  if (hasScheme && !/^https?:\/\//i.test(trimmed))
    throw Error("Only http and https websites are supported.");
  let url;
  try {
    url = new URL(hasScheme ? trimmed : "https://" + trimmed);
  } catch {
    throw Error("Invalid website address.");
  }
  if (!["http:", "https:"].includes(url.protocol))
    throw Error("Only http and https websites are supported.");
  const host = url.hostname.toLowerCase();
  if (
    !host ||
    (host !== "localhost" &&
      !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) &&
      !host.includes("."))
  )
    throw Error("Invalid website host.");
  return url.href;
}

const BROWSER_PATHS = {
  chrome: ["Google/Chrome/Application/chrome.exe"],
  brave: ["BraveSoftware/Brave-Browser/Application/brave.exe"],
  edge: ["Microsoft/Edge/Application/msedge.exe"],
  firefox: ["Mozilla Firefox/firefox.exe"],
};

function findWindowsBrowser(browserName, env = process.env, exists = existsSync) {
  const clean = String(browserName || "")
    .trim()
    .toLowerCase();
  const key = Object.keys(BROWSER_PATHS).find(
    (k) => clean === k || clean.includes(k),
  );
  if (!key) return null;
  for (const root of new Set([
    env.ProgramFiles,
    env.ProgramW6432,
    env["ProgramFiles(x86)"],
    env.LOCALAPPDATA,
  ])) {
    if (!root) continue;
    for (const rel of BROWSER_PATHS[key]) {
      const candidate = winPath.join(root, rel);
      if (exists(candidate)) return { key, exe: candidate };
    }
  }
  return null;
}

async function openWebsite(
  raw,
  openExternal,
  { browser, platform = process.platform, spawnApp = spawn, findBrowser = findWindowsBrowser } = {},
) {
  const url = parseWebsite(raw);
  if (browser) {
    if (platform === "win32") {
      const found = findBrowser(browser);
      if (found) {
        const child = spawnApp(found.exe, [url], {
          detached: true,
          stdio: "ignore",
          shell: false,
        });
        await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("spawn", () => {
            child.unref();
            resolve();
          });
        });
        return url;
      }
    } else if (platform === "darwin") {
      const app = normalizeAppQuery(browser);
      await execFileAsync("/usr/bin/open", ["-a", app, url]);
      return url;
    }
  }
  await openExternal(url);
  return url;
}

function normalizeAppQuery(raw) {
  if (typeof raw !== "string") throw Error("Invalid app name.");
  const cleaned = raw
    .trim()
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .replace(/\.(?:app|exe|lnk|url|bat|cmd|ps1|msi)$/i, "")
    .replace(/ app$/i, "")
    .trim();
  if (
    !cleaned ||
    cleaned.length > MAX_APP_LENGTH ||
    /[\\/:*?"<>|]/u.test(cleaned) ||
    cleaned.includes("..") ||
    cleaned === "__proto__" ||
    cleaned === "constructor" ||
    cleaned === "prototype"
  )
    throw Error("Invalid app name.");
  return cleaned;
}

function tokenize(text) {
  return text
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function matchApp(query, entries) {
  const rawLower = normalizeAppQuery(query).toLowerCase();
  const alias = APP_ALIASES[rawLower] || rawLower;
  const targets = alias === rawLower ? [rawLower] : [rawLower, alias];
  const wantsNoise = NOISE_WORDS.test(rawLower);

  let best = null;
  let bestScore = -1;

  for (const entry of entries || []) {
    if (!entry || typeof entry.name !== "string" || !entry.name.trim()) continue;
    const name = entry.name.trim();
    const nameLower = name.toLowerCase();
    if (!wantsNoise && NOISE_WORDS.test(nameLower)) continue;

    let score = 0;
    for (const q of targets) {
      const qTokens = tokenize(q);
      const nTokens = tokenize(nameLower);
      if (!qTokens.length || !nTokens.length) continue;

      let candidate = 0;
      if (nameLower === q) candidate = 1000;
      else if (nameLower.startsWith(q + " ") || nameLower.startsWith(q))
        candidate = 850 - Math.min(200, nameLower.length - q.length);
      else if (
        qTokens.every((t) =>
          nTokens.some((nt) => nt === t || nt.startsWith(t)),
        )
      ) {
        const exactWords = qTokens.filter((t) => nTokens.includes(t)).length;
        candidate =
          650 +
          exactWords * 30 -
          Math.min(150, Math.abs(nTokens.length - qTokens.length) * 20);
      } else if (nameLower.includes(q)) {
        candidate = 400 - Math.min(150, nameLower.length - q.length);
      }
      if (candidate > score) score = candidate;
    }

    if (!score) continue;
    if (entry.kind === "desktop") score += 15;
    else if (entry.kind === "startapp") score += 10;

    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return best;
}

function scanShortcutDir(dir, kind, depth, out) {
  if (!dir || !existsSync(dir)) return;
  let items;
  try {
    items = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const item of items) {
    const full = winPath.join(dir, item.name);
    if (item.isDirectory()) {
      if (depth > 0) scanShortcutDir(full, kind, depth - 1, out);
      continue;
    }
    if (!item.isFile()) continue;
    const ext = extname(item.name).toLowerCase();
    if (ext === ".lnk" || ext === ".url")
      out.push({ kind, name: basename(item.name, ext), path: full });
  }
}

function discoverShortcutsSync(env = process.env) {
  const out = [];
  const desktopDirs = [
    env.USERPROFILE && winPath.join(env.USERPROFILE, "Desktop"),
    env.OneDrive && winPath.join(env.OneDrive, "Desktop"),
    env.PUBLIC && winPath.join(env.PUBLIC, "Desktop"),
  ];
  for (const d of new Set(desktopDirs.filter(Boolean)))
    scanShortcutDir(d, "desktop", 0, out);

  const menuDirs = [
    env.APPDATA &&
      winPath.join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs"),
    env.ProgramData &&
      winPath.join(
        env.ProgramData,
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
      ),
  ];
  for (const d of new Set(menuDirs.filter(Boolean)))
    scanShortcutDir(d, "startmenu", 3, out);

  return out;
}

const STARTAPPS_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
  "foreach ($a in (Get-StartApps)) {",
  "  if ($a.Name -and $a.AppID) {",
  '    [Console]::WriteLine($a.Name + [char]9 + $a.AppID)',
  "  }",
  "}",
].join("\n");

let cachedStartApps = null;
let cachedAt = 0;

async function discoverStartApps({ force = false, run = execFileAsync } = {}) {
  if (!force && cachedStartApps && Date.now() - cachedAt < CACHE_TTL_MS)
    return cachedStartApps;
  const { SystemRoot = "C:\\Windows" } = process.env;
  const ps = winPath.join(
    SystemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const { stdout } = await run(
    ps,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", STARTAPPS_SCRIPT],
    {
      windowsHide: true,
      timeout: 12000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        SystemRoot,
        WINDIR: SystemRoot,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        ProgramData: process.env.ProgramData,
        ProgramFiles: process.env.ProgramFiles,
        PSModulePath: winPath.join(
          SystemRoot,
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "Modules",
        ),
      },
    },
  );
  const list = [];
  for (const line of stdout.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const name = line.slice(0, tab).trim();
    const id = line.slice(tab + 1).trim();
    if (name && id) list.push({ kind: "startapp", name, id });
  }
  cachedStartApps = list;
  cachedAt = Date.now();
  return cachedStartApps;
}

async function discoverWindowsApps({ force = false, run = execFileAsync } = {}) {
  const shortcuts = discoverShortcutsSync();
  const startApps = await discoverStartApps({ force, run }).catch(() => []);
  return [...shortcuts, ...startApps];
}

function clearAppCache() {
  cachedStartApps = null;
  cachedAt = 0;
}

async function openAnyApp(
  rawQuery,
  {
    platform = process.platform,
    focusWindow,
    openKnown,
    knownApps = [],
    openPath,
    spawnApp = spawn,
    discover,
  },
) {
  const query = normalizeAppQuery(rawQuery);
  const canonical = query.toLowerCase();

  if (focusWindow?.(query)) return "Focused " + query;

  if (knownApps.includes(canonical) && openKnown) {
    try {
      await openKnown(canonical);
      return "Opened " + query;
    } catch (error) {
      if (platform !== "win32" || !/was not found/i.test(error?.message || ""))
        throw error;
    }
  }

  if (platform === "darwin") {
    await execFileAsync("/usr/bin/open", ["-a", query]);
    return "Opened " + query;
  }

  if (platform !== "win32")
    throw Error("Could not find an installed app named " + query + ".");

  let match = discover
    ? matchApp(query, await discover({ force: false }))
    : matchApp(query, discoverShortcutsSync());

  if (!match && !discover) {
    match = matchApp(query, await discoverStartApps({ force: false }));
    if (!match) match = matchApp(query, await discoverStartApps({ force: true }));
  } else if (!match && discover) {
    match = matchApp(query, await discover({ force: true }));
  }

  if (!match)
    throw Error("Could not find an installed app named " + query + ".");

  if (match.kind === "startapp" && match.id) {
    const explorer = winPath.join(
      process.env.SystemRoot || "C:\\Windows",
      "explorer.exe",
    );
    if (!existsSync(explorer)) throw Error("Could not launch " + match.name + ".");
    const child = spawnApp(explorer, ["shell:AppsFolder\\" + match.id], {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
    return "Opened " + match.name;
  }

  if (match.path) {
    const error = await openPath(match.path);
    if (error) throw Error("Could not open " + match.name + ".");
    return "Opened " + match.name;
  }

  throw Error("Could not open " + query + ".");
}

const FRONT_ALIASES = {
  settings: ["systemsettings", "applicationframehost", "settings"],
  chrome: ["chrome", "google chrome"],
  edge: ["msedge", "microsoft edge"],
  brave: ["brave", "brave browser"],
  firefox: ["firefox", "mozilla firefox"],
  explorer: ["explorer", "file explorer"],
  files: ["explorer", "file explorer"],
  notepad: ["notepad"],
  notes: ["notepad", "notes"],
  calculator: ["calculatorapp", "calc", "calculator"],
  calc: ["calculatorapp", "calc", "calculator"],
  terminal: ["windowsterminal", "wt", "windows terminal", "powershell", "cmd"],
  vscode: ["code", "visual studio code"],
  word: ["winword", "word"],
  excel: ["excel"],
  powerpoint: ["powerpnt", "powerpoint"],
};

function appMatchesFront(query, front) {
  if (!query || !front) return false;
  const q = String(query).trim().toLowerCase().replace(/\.exe$/i, "");
  if (!q) return false;
  const id = String(front.id || "").toLowerCase().replace(/\.exe$/i, "");
  const name = String(front.name || "").toLowerCase();
  const hay = [id, name].filter(Boolean);
  if (hay.some((h) => h === q || h.includes(q))) return true;
  const aliases = FRONT_ALIASES[q] || [];
  return aliases.some((a) => hay.some((h) => h === a || h.includes(a)));
}

module.exports = {
  parseWebsite,
  openWebsite,
  normalizeAppQuery,
  appMatchesFront,
  matchApp,
  discoverShortcutsSync,
  discoverStartApps,
  discoverWindowsApps,
  clearAppCache,
  openAnyApp,
};
