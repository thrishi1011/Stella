const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  parseWebsite,
  openWebsite,
  normalizeAppQuery,
  matchApp,
  discoverWindowsApps,
  openAnyApp,
} = require("../app/launcher");
const { validate } = require("../app/commands");

test("parseWebsite normalizes http/https and bare domains while blocking unsafe schemes", () => {
  assert.equal(parseWebsite("claude.ai"), "https://claude.ai/");
  assert.equal(
    parseWebsite("youtube.com/results?search_query=cpp"),
    "https://youtube.com/results?search_query=cpp",
  );
  assert.equal(parseWebsite("http://localhost:3000/app"), "http://localhost:3000/app");
  for (const bad of [
    "",
    "   ",
    "javascript:alert(1)",
    "file:///C:/Windows/System32",
    "data:text/html,hi",
    "ms-settings:display",
    "not a domain",
    'https://example.com/"',
  ])
    assert.throws(() => parseWebsite(bad), /Invalid website|Only http/);
});

test("openWebsite forwards validated URLs and launches a requested browser directly", async () => {
  const opened = [];
  const result = await openWebsite("github.com/thrishi1011/Stella", async (u) =>
    opened.push(u),
  );
  assert.equal(result, "https://github.com/thrishi1011/Stella");
  assert.deepEqual(opened, ["https://github.com/thrishi1011/Stella"]);

  const launched = [];
  const braveResult = await openWebsite("youtube.com", async () => assert.fail(), {
    browser: "Brave",
    platform: "win32",
    findBrowser: () => ({ key: "brave", exe: "C:\\Brave\\brave.exe" }),
    spawnApp: (exe, args, options) => {
      launched.push({ exe, args, options });
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
  });
  assert.equal(braveResult, "https://youtube.com/");
  assert.deepEqual(launched[0].args, ["https://youtube.com/"]);
  assert.equal(launched[0].exe, "C:\\Brave\\brave.exe");
});

test("normalizeAppQuery blocks paths, executables and unsafe names", () => {
  assert.equal(normalizeAppQuery("  Microsoft PowerPoint.app  "), "Microsoft PowerPoint");
  assert.equal(normalizeAppQuery("Discord"), "Discord");
  for (const bad of [
    "",
    "C:\\Windows\\notepad.exe",
    "../app",
    "app/sub",
    "__proto__",
    'bad"name',
  ])
    assert.throws(() => normalizeAppQuery(bad), /Invalid app name/);
});

test("matchApp prefers exact, alias, prefix and real apps over uninstallers", () => {
  const entries = [
    { kind: "startmenu", name: "Uninstall Discord", path: "C:\\u.lnk" },
    { kind: "startapp", name: "Discord", id: "com.squirrel.Discord.Discord" },
    { kind: "startapp", name: "PowerPoint", id: "Microsoft.Office.POWERPNT" },
    { kind: "startapp", name: "Visual Studio Code", id: "Microsoft.VSCode" },
    { kind: "desktop", name: "Brave", path: "C:\\Users\\u\\Desktop\\Brave.lnk" },
  ];
  assert.equal(matchApp("discord", entries)?.id, "com.squirrel.Discord.Discord");
  assert.equal(matchApp("ppt", entries)?.id, "Microsoft.Office.POWERPNT");
  assert.equal(matchApp("vs code", entries)?.id, "Microsoft.VSCode");
  assert.equal(matchApp("Brave", entries)?.kind, "desktop");
});

test("openAnyApp focuses existing windows and falls back to StartApps or Desktop shortcuts", async () => {
  assert.equal(
    await openAnyApp("Discord", {
      platform: "win32",
      focusWindow: (q) => q === "Discord",
    }),
    "Focused Discord",
  );

  const launched = [];
  const res = await openAnyApp("PowerPoint", {
    platform: "win32",
    focusWindow: () => false,
    knownApps: ["powerpoint"],
    openKnown: async () => {
      throw Error("PowerPoint was not found in a standard Windows installation.");
    },
    discover: async () => [
      { kind: "startapp", name: "PowerPoint", id: "Microsoft.Office.POWERPNT" },
    ],
    spawnApp: (file, args, options) => {
      launched.push({ file, args, options });
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
  });
  assert.equal(res, "Opened PowerPoint");
  assert.match(launched[0].file, /explorer\.exe$/i);
  assert.deepEqual(launched[0].args, ["shell:AppsFolder\\Microsoft.Office.POWERPNT"]);
  assert.equal(launched[0].options.shell, false);

  const paths = [];
  const res2 = await openAnyApp("My Desktop App", {
    platform: "win32",
    focusWindow: () => false,
    discover: async () => [
      { kind: "desktop", name: "My Desktop App", path: "C:\\Desktop\\MyApp.lnk" },
    ],
    openPath: async (p) => {
      paths.push(p);
      return "";
    },
  });
  assert.equal(res2, "Opened My Desktop App");
  assert.deepEqual(paths, ["C:\\Desktop\\MyApp.lnk"]);
});

test("commands.validate supports open_app, open_url and rounds finite scroll amounts", () => {
  const steps = validate([
    { action: "open_app", text: "Discord" },
    { action: "open_url", text: "claude.ai" },
    { action: "scroll", dy: 300.6 },
  ]);
  assert.deepEqual(steps, [
    { action: "open_app", text: "Discord" },
    { action: "open_url", text: "https://claude.ai/" },
    { action: "scroll", dy: 301 },
  ]);
  assert.throws(() => validate([{ action: "scroll", dy: 0 }]), /Invalid scroll/);
  assert.throws(() => validate([{ action: "scroll", dy: 3001 }]), /Invalid scroll/);
});

test(
  "Windows discovers installed Start Apps and Desktop shortcuts",
  { skip: process.platform !== "win32" },
  async () => {
    const entries = await discoverWindowsApps({ force: true });
    assert.ok(Array.isArray(entries) && entries.length > 0);
    assert.ok(matchApp("notepad", entries) || matchApp("calculator", entries));
  },
);
