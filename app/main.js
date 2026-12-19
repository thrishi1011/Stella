const {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  Notification,
  ipcMain,
  screen,
  desktopCapturer,
  session,
  systemPreferences,
  safeStorage,
  clipboard,
  ClipboardItem,
  nativeImage,
  shell,
} = require("electron");
// The request must survive failed session detection. Exit before registering
// provider handlers or loading saved auto-listen preferences on any fallback.
const waylandOnly = process.env.OPENSKY_WAYLAND_LOCAL === "1";
const linux = process.platform === "linux";
const driver = linux ? require("./linux").linux() : require("./native");
const { wayland } = driver;
if (waylandOnly && !wayland) {
  console.error(
    "OPENSKY_WAYLAND_LOCAL requires a niri or Sway Wayland session.",
  );
  return app.exit(1);
}

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const {
  languageCatalog,
  languageCode,
  languageInstructions,
  whisperLanguage,
} = require("./languages");
const { LocalCommands, folders, programs, validate } = require("./commands");
const { windowsApps, openWindowsApp } = require("./windows-apps");
const { openWebsite, openAnyApp, appMatchesFront } = require("./launcher");
const { loadDotEnv } = require("./env");
const {
  Brain,
  DEFAULT_EFFORT,
  BRAIN_MAX_EDGE,
  BRAIN_JPEG_QUALITY,
} = require("./brain");
const Live = require("./realtime");
const { Gemini } = require("./gemini");
const LocalVision = require("./local-vision");
const MiniCPM = require("./minicpm");
const { Vercel, CustomGateway, gatewayModels } = require("./vercel");
const { DeepSeek, deepseekModels } = require("./deepseek");
const {
  ready,
  discover,
  transcribe,
  endpoint,
  usePackagedWhisper,
  WhisperUnavailable,
} = require("./local-services");
const { WhisperServer } = require("./whisper");
const { Subscription, Server } = require("./codex");
const { OpenRouter, OpenRouterText, catalog } = require("./openrouter");
const { OpenAI, Google } = require("./openai");
const { TrustedRouter, trustedRouterModels } = require("./trustedrouter");
const {
  takeProviderEnvironment,
  availableKey,
  modelSettings,
  credentials,
  readKey,
  saveConfig,
  codexModels,
  liveModels,
  shareControlsDefault,
  slots,
} = require("./providers");
const { setOption } = require("./options");
const { checkKey, inspectServer } = require("./connections");
const { trouble, unanswered, unsure } = require("./trouble");
const { serviceName, isLive } = require("./ai");
const { Hotkey, labels } = require("./hotkey");
const { useConnectorFolder, installConnector } = require("./connector");
const codex = require("./codex");
const { OnDevice } = require("./on-device");
const { Setup } = require("./setup-window");
const { Presence } = require("./presence");
const { normalizeBaseUrl } = require("./gateway-url");
const { Updates } = require("./updates");
const { permissions, requestMicrophone, OldAccess } = require("./permissions");
const { compact, BarBounds } = require("./bar-bounds");
const { Visibility, watchActiveWindow } = require("./visibility");
const {
  Guard,
  Changed,
  needsReview,
  missedClick,
} = require("./controls/guard");
const { humanPath, settleBeforeClick, wheelPath } = require("./motion");
const { Answer } = require("./controls/answer");
const { frontApp } = require("./controls/front");
const { operations, planWindow, focusWindow } = require("./window-control");
const { TaskFiles, windowsChooser, gmailURL } = require("./task-files");
const taskFiles = new TaskFiles((name) => app.getPath(name));
const { Numbers, numberCommand } = require("./controls/numbers");
const { platformAccess } = require("./controls/platform");
const { pointTarget } = require("./controls/map");
const { closeLabelWorker, readWords } = require("./pointing");
const { checkExpect, cleanScreenText } = require("./controls/expect");
const { romanize } = require("./hinglish");
const { isWorkflow, managesWorkflows, workflow } = require("./workflows");
const {
  approve,
  patchMatches,
  reviewing,
  reviewCount,
} = require("./controls/review");
const { paste } = require("./paste");
const { portalDisplay, portalSource } = require("./gnome");
const { Login, LOGIN_FLAG } = require("./login");
const {
  pointerMode,
  movedDuringAction,
  watchMovement,
  alignWindowsPointer,
  typeWindowsText,
} = require("./input-guard");
const { language, translate } = require("./i18n");
let locale = "en";
const tr = (text, values) =>
  translate(locale, text, values).replaceAll("Opensky", "Stella");
const stella = require("./stella");
let hub;
let visibility;
const provider = () =>
  config.provider || availableKey(config, providerEnv) || "chatgpt";
let auth;
let chatAudioModels;
function rememberModels(models) {
  chatAudioModels = models.filter((m) => m.audio).map((m) => m.id);
  return models;
}
async function account(login) {
  auth?.close("Sign-in cancelled.");
  const client = (auth = new Server());
  try {
    const list = async () =>
      rememberModels(codexModels((await client.request("model/list")).data));
    if (await client.account()) return await list();
    if (!login) return [];
    const { authUrl, loginId } = await client.request("account/login/start", {
      type: "chatgpt",
    });
    const url = new URL(authUrl);
    if (url.origin !== "https://auth.openai.com")
      throw Error("Unexpected sign-in location.");
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Sign-in timed out. Try again.")),
        180000,
      );
      client.onError = (message) => {
        clearTimeout(timer);
        reject(Error(message));
      };
      client.onEvent = ({ method, params }) => {
        if (method !== "account/login/completed" || params.loginId !== loginId)
          return;
        clearTimeout(timer);
        if (params.success) resolve(true);
        else reject(Error("Sign-in was cancelled."));
      };
      shell.openExternal(authUrl).catch((e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    return await list();
  } finally {
    client.close();
    if (auth === client) auth = null;
  }
}
const localOnlyMessage = "Try scroll, screenshot, open or label.";
const movedTargetNote = "The target moved. No further input was sent.";
function setupHandler(name, fn) {
  if (!waylandOnly) ipcMain.handle(name, fn);
}
const shortcuts = new LocalCommands();
// Keep overlay bounds and input transparency under XWayland. Hyprland handles
// actual input and capture, including native Wayland clients.
// GNOME does the same through its desktop portal.
const compositor = Boolean(driver.hypr || driver.gnome);
if (compositor) app.commandLine.appendSwitch("ozone-platform", "x11");
// Electron selects Wayland or X11 before running this file. Let the GNOME
// relaunch pass the original environment to Opensky itself, once.
const relaunch =
  driver.gnome &&
  !process.argv.includes("--stop") &&
  !process.argv.some((arg) => arg.startsWith("--ozone-platform="));
if (!relaunch && typeof __dirname === "string")
  loadDotEnv(path.resolve(__dirname, "..", ".env"), process.env);
const providerEnv = relaunch ? {} : takeProviderEnvironment(process.env);
const mac = process.platform === "darwin";
let bar,
  overlay,
  presence,
  setup,
  hotkey,
  onDevice,
  live,
  voice = false,
  awaitingMic = false,
  busy = false,
  epoch = 0,
  previous,
  escapeTime = 0,
  escapeTimer,
  idleTimer,
  clearMarks,
  stopActiveWatch;
// A custom port means someone runs their own speech server.
let whisper = null;
const packagedPrograms = (name) =>
  app.isPackaged
    ? path.join(process.resourcesPath, name)
    : path.join(
        __dirname,
        "../vendor",
        name,
        (mac ? "mac" : "win") + "-" + process.arch,
      );
function packagedWhisper() {
  if (linux || process.env.OPENSKY_WHISPER_PORT) return;
  const server = new WhisperServer(packagedPrograms("whisper"));
  server.incomplete = !server.available();
  // From source, people may not have built it. An installed app always has it.
  if (server.incomplete && !app.isPackaged) return;
  whisper = server;
  usePackagedWhisper(server);
}
let config = {},
  configPath,
  shortcut,
  barReady = false,
  startedAtLogin = false;
const ui = (name, data) => {
  if (hub) {
    if (name === "busy" && !data) hub.notify("sync");
    if (name === "busy" && data) hub.notify("busy", "Processing request");
    if (name === "review" && data)
      hub.notify("review", "Waiting for your approval");
    if (name === "reset") hub.notify("stop", "Desktop controls stopped");
    if (name === "prefs") hub.notify("prefs");
    if (name === "end")
      hub.notify(
        data.kind,
        {
          done: "Task complete",
          reply: "Response received",
          notice: "Check the floating bar",
          missed: "Try again",
          paused: "Paused for review",
        }[data.kind] || "Response available",
      );
  }
  return bar && !bar.isDestroyed() && bar.webContents.send("ui", name, data);
};
// What the menu says while something happens.
let doingNow = "";
const status = (text) => {
  doingNow = text;
  ui("status", text);
};
// Show how a request ended: “done”, “reply”, “paused”, “missed” or “notice”.
function end(kind, data) {
  ui("end", {
    kind,
    ...(kind === "notice" ? { notice: data } : { text: data }),
  });
  // The practice in setup moves on when a request has worked.
  setup?.ended(kind);
}
// Messages reach us translated. Keep the original to tell what went wrong.
const originals = new Map();
const trace = (text, values) => {
  const out = tr(text, values);
  if (originals.size > 200) originals.clear();
  originals.set(out, text);
  return out;
};
// The request as it was typed or heard, so nobody has to repeat it.
let request = "",
  acted = false;
function problem(message) {
  const original = originals.get(message) || message;
  if (original === "Action cancelled") {
    if (!answered || answered.why === "stop") return;
    return end("notice", unanswered(answered.why, answered.effect, tr));
  }
  if (original === "Paused · You took control")
    return end("paused", tr("Paused. You took over."));
  // There is nothing to carry on, set up or switch to in local-only mode.
  if (waylandOnly)
    return end("notice", {
      title: tr(
        original.startsWith("Paused · ") ? "Paused" : "That didn’t work",
      ),
      text: original.startsWith("Paused · ")
        ? tr(message).replace(/^[^·]+· /, "")
        : tr(message),
      right: { label: tr("OK"), act: "dismiss" },
    });
  if (original.startsWith("Paused · ") || original === "Cancelled")
    return end("notice", {
      title: tr("Paused"),
      text: tr(message).replace(/^[^·]+· /, ""),
      left: { label: tr("Stop"), act: "dismiss" },
      right: { label: tr("Carry on"), act: "carry" },
    });
  end(
    "notice",
    trouble(message, {
      original,
      connection: provider(),
      platform: process.platform,
      tr,
    }),
  );
}
const primary = () => screen.getPrimaryDisplay();
// On GNOME the person picks which display to share.
const shared = () => {
  if (!driver.gnome) return primary();
  const display = portalDisplay(screen.getAllDisplays(), driver.portal.bounds);
  if (!display) throw Error("Can't verify the display selected in GNOME.");
  return display;
};
const apiKey = () => readKey(provider(), config, safeStorage, providerEnv);
const guard = new Guard({
  access: platformAccess(),
  bounds: () => {
    if (
      compositor ||
      (mac && !systemPreferences.isTrustedAccessibilityClient(false))
    )
      return null;
    const display = primary();
    if (mac) return display.bounds;
    if (linux && display.scaleFactor !== 1) return null;
    return linux
      ? display.bounds
      : screen.dipToScreenRect(null, display.bounds);
  },
  showLabel: mark,
  read: () => media("frame"),
  front: frontApp,
  approve: async (proposal) => {
    let keyboard = false;
    const spoken = await canHearAnswer(proposal.signal);
    const allowed = await approve(proposal, tr, {
      locale,
      display: shared(),
      anchor: driver.gnome ? undefined : layout.anchor(),
      globalKeys: !driver.gnome,
      listen: spoken ? listenForAnswer : undefined,
      onEnd: (why, question) => {
        answered = { why, question, effect: proposal.kind };
      },
      onStop: () => stop(),
      onVisible: (visible) => {
        ui("review", visible);
        visibility.review(visible);
      },
      onShortcut: () => {
        keyboard = true;
      },
    });
    if (allowed && keyboard && driver.waitForApprovalRelease) {
      const origin = screen.getCursorScreenPoint();
      const window = driver.active();
      await driver.waitForApprovalRelease({
        signal: proposal.signal,
        interrupted: () =>
          bar.isDestroyed() ||
          bar.isFocused() ||
          !window ||
          driver.active() !== window ||
          movedDuringAction(
            config.pointerMode,
            origin,
            screen.getCursorScreenPoint(),
          ),
      });
    }
    // The click on Allow belongs to the review. Subsequent input still pauses.
    if (allowed && driver.gnome && !proposal.signal.aborted)
      await driver.reviewed();
    return allowed;
  },
  reviewMode,
  patchMatches: comparePatch,
});
// Stella is hands-free unless someone chose to review actions in Settings.
function reviewMode() {
  return config.reviewMode || "never";
}
// The answer to a question is always recognized on this computer. Without a
// speech server here, people click or use the keys. It never goes to an AI.
let answer, answered;
async function canHearAnswer(signal) {
  if (!voice || !whisperLanguage(config.language)) return false;
  return Promise.race([
    ready("whisper", fetch, signal).then(
      () => true,
      () => false,
    ),
    delay(600).then(() => false),
  ]);
}
function listenForAnswer({ words, answer: reply, level }) {
  const language = languageCode(config.language);
  const heard = new Answer({
    rate: live?.rate || 24000,
    words,
    level,
    answer: reply,
    transcribe: (audio, signal) =>
      transcribe(audio, fetch, signal, language, tr),
  });
  answer = heard;
  return {
    close() {
      heard.close();
      if (answer === heard) answer = null;
    },
  };
}
const numbers = new Numbers({
  guard,
  size: () => primary().bounds,
  show: (points) => mark({ action: "numbers", points }),
  hide: clearOverlay,
  click: (step) => act([step]),
  expire: () => {
    if (!busy && !voice) globalShortcut.unregister("Escape");
    if (!busy) end("note", tr("Numbers hidden."));
  },
});
let numberedEpoch;
async function navigate(command) {
  shortcuts.reset();
  if (command === "show" && voice && !live?.speech?.recognize)
    return tr("Stop live sharing before showing numbers.");
  const token = (numberedEpoch = epoch);
  try {
    if (command === "show" || Number.isInteger(command)) visibility.park();
    return tr(await numbers.run(command));
  } finally {
    if (numberedEpoch === token) numberedEpoch = undefined;
  }
}
const permissionState = () =>
  permissions(
    process.platform,
    systemPreferences,
    driver.hypr,
    undefined,
    undefined,
    driver.gnome,
  );
const login = new Login({ app });
const metrics = require("./analytics").analytics({
  version: require("../package.json").version,
  platform: process.platform,
  save: (analytics) => write({ ...config, analytics }),
  active: () =>
    !!(
      busy ||
      voice ||
      hub?.occupied() ||
      ((hub?.window.isFocused() || bar?.isFocused()) &&
        require("electron").powerMonitor.getSystemIdleTime() < 60)
    ),
});
const updates = new Updates({
  tr,
  app,
  shell,
  Notification,
  busy: () => busy || voice || reviewing() || hub?.occupied(),
  beforeRestart: () => stop(),
  // The bar asks, so the answer is one of its two buttons.
  ask: async ({ title, text, action }) => {
    await show();
    confirmUpdate?.(false);
    return new Promise((resolve) => {
      confirmUpdate = resolve;
      end("notice", {
        title,
        text,
        ...(action && { left: { label: tr("Later"), act: "dismiss" } }),
        right: action
          ? { label: action, act: "update" }
          : { label: tr("OK"), act: "dismiss" },
      });
    });
  },
  progress: (text, percent) => {
    updateProgress = text;
    if (percent !== undefined)
      ui("update", { title: text, text: tr("You can keep working."), percent });
    refreshSettings();
  },
});
let updateProgress = "";
updates.changed = () => hub?.notify("updates");
updates.downloaded = () => metrics.send("update_downloaded");
updates.announce = (version) => {
  if (!Notification.isSupported()) return;
  const notice = new Notification({
    title: "Stella " + version + " is available",
    body: "Open Stella to review the update.",
  });
  notice.on("click", () => hub?.show());
  notice.show();
};
function scheduleUpdates() {
  updates.schedule(config.automaticUpdates !== false, () => updates.scan(true));
}
// Name GitHub before the first daily check. The bar shows this only when it
// has nothing else to say, so it comes back until someone answers.
function tellAboutUpdates() {
  if (hub) return;
  if (waylandOnly || !config.onboarded || setup?.active) return;
  if (!updates.shouldTell(config.automaticUpdates)) return;
  ui("offer", {
    title: tr("Opensky checks for updates"),
    text: tr(
      "Once a day, it asks GitHub if there’s a new version. GitHub sees your internet address, but nothing you say or do.",
    ),
    left: { label: tr("Turn off"), act: "daily:off" },
    right: { label: tr("Keep on"), act: "daily:on" },
  });
}
async function checkForUpdates() {
  if (hub) {
    hub.show();
    return updates.scan();
  }
  await updates.check();
}
function write(next) {
  fs.writeFileSync(configPath, JSON.stringify(next), { mode: 0o600 });
  config = next;
}
// The text of a setting's window never decides more than that setting.
function change(name, value) {
  const next = setOption(config, name, value);
  // Sharing names is a choice for the current AI. Voice off means off.
  if (name === "voice" && !value) next.autoListen = false;
  if (name === "autoListen" && value && config.voice === false)
    throw Error("Turn on Voice first.");
  write(next);
  if (name === "automaticUpdates") scheduleUpdates();
  if (name === "show") applyPresence();
  // These shape a session, so the next request starts a new one.
  if (
    [
      "language",
      "preferences",
      "speed",
      "localVoice",
      "voice",
      "reviewMode",
    ].includes(name)
  )
    stop();
  refreshSettings();
  return settings();
}
function settings() {
  if (waylandOnly)
    return {
      wayland: true,
      locale,
      platform: process.platform,
      language: languageCode(config.language),
      languages: languageCatalog(),
    };
  // A broken autostart path must not stop the rest of Settings from loading.
  const loginStatus = login.status();
  const connection = provider();
  return {
    version: app.getVersion(),
    packaged: app.isPackaged,
    automaticUpdates: config.automaticUpdates === true,
    updateProgress,
    provider: connection,
    configured: configured(),
    chatAudioModels,
    model: modelSettings(config, providerEnv)[connection] || chosen,
    models: modelSettings(config, providerEnv),
    locale,
    credentials: credentials(config, providerEnv),
    customBaseUrl: config.customBaseUrl || "",
    // Who turns speech into text: this computer or the AI itself.
    hears: hearsDirectly() ? "ai" : "here",
    language: languageCode(config.language),
    languages: languageCatalog(),
    preferences: config.preferences || "",
    slow: !!config.slow,
    reviewMode: reviewMode(),
    shareControls: shareControlsDefault(connection, config),
    // Only these desktops can name their buttons.
    controlNames: !driver.hypr && !driver.gnome,
    pointerMode: pointerMode(config.pointerMode),
    speed: config.speed || "",
    shortcut,
    shortcutKeys: labels(shortcut),
    shortcutFixed: !!driver.gnome,
    show: config.show || "both",
    startAtLogin: loginStatus.enabled,
    startAtLoginAvailable: loginStatus.available,
    startAtLoginError: loginStatus.error,
    startedAtLogin,
    voice: config.voice !== false,
    autoListen: !!config.autoListen,
    packagedVoice: !!whisper,
    onboarded: !!config.onboarded,
    setupStep: config.setupStep || "",
    platform: process.platform,
    hypr: !!driver.hypr,
    gnome: !!driver.gnome,
    permissions: permissionState(),
  };
}
function hearsDirectly() {
  const id = provider();
  return (
    isLive(id) ||
    (id === "openrouter" && !!config.routerAudio) ||
    (id === "chatgpt" && !config.localVoice)
  );
}
function refreshSettings() {
  if (waylandOnly) return;
  const data = settings();
  ui("prefs", data);
  setup?.send("prefs", data);
}
// Handlers answer only Opensky's own bar and setup window, never a frame
// inside them.
const ours = (event) =>
  setup?.owns(event) ||
  (bar &&
    !bar.isDestroyed() &&
    event.sender === bar.webContents &&
    event.senderFrame === bar.webContents.mainFrame);
function handle(name, fn) {
  setupHandler(name, (event, ...args) => {
    if (!ours(event)) throw Error("Unknown window.");
    return fn(...args);
  });
}
handle("set", change);
handle("account", (login) => account(login === true));
handle("checkUpdates", checkForUpdates);
handle("startAtLogin", (enabled) => {
  if (typeof enabled !== "boolean") throw Error("Choose on or off.");
  login.set(enabled);
  refreshSettings();
  return settings();
});
handle("openLink", (address) => {
  const url = URL.parse(address);
  if (url?.protocol !== "https:" || url.username || url.password)
    throw Error("Opensky only opens secure web addresses.");
  return shell.openExternal(url.href);
});
handle("openSetup", (step) => setup.open(step));
// Setup reports where it is. Once somebody reaches the practice, Opensky is
// ready to use, so closing the window there doesn't start it over next time.
const onboard = (next) => ({
  ...next,
  onboarded: true,
  reviewMode: next.reviewMode || reviewMode(),
});
function remember(step) {
  const next = setOption(config, "setupStep", step);
  write(["practice", "ready"].includes(step) ? onboard(next) : next);
  presence?.refresh();
}
handle("setup", async (action, value) => {
  if (action === "begin") return setup.begin();
  if (action === "card") return setup.card;
  if (action === "helperKind") return setup.kind;
  if (action === "helper" && ["ctl", "scr"].includes(value))
    return setup.showHelper(value);
  if (action === "listen") {
    if (!whisperLanguage(config.language)) throw Error("Typing only.");
    await ready("whisper");
    // Loading takes a moment. Never listen once they've left that screen.
    if (setup.step !== "voice") return;
    setup.startTrial();
    bar.showInactive();
    return ui("listen");
  }
  if (action === "quiet") return setup.stopTrial();
  if (action === "showBar") return show();
  if (action === "finish") {
    const next = onboard(config);
    delete next.setupStep;
    write(next);
    setup.close();
    refreshSettings();
    // They’ve read enough for now. Mention update checks next time.
    updates.later = true;
    return show();
  }
});
// ChatGPT's own sign-in program. People who already have one keep it.
handle("connector", async () => {
  try {
    return void codex.command();
  } catch {
    let last = 0;
    await installConnector({
      progress: (done, total) => {
        if (done < total && Date.now() - last < 150) return;
        last = Date.now();
        setup.send("connector", { done, total });
      },
    }).catch((error) => {
      throw Error(
        {
          space: "There isn’t enough free space for the ChatGPT connector.",
          changed:
            "The ChatGPT connector didn’t arrive intact, so Opensky threw it away. Try again.",
        }[error.kind] ||
          "The ChatGPT connector couldn’t be downloaded. Check your internet connection.",
      );
    });
  }
});
handle("onDevice", (action) => {
  if (action === "download") onDevice.download();
  else if (action === "cancel") onDevice.cancel();
  return onDevice.state();
});
handle("shortcut", async (action, value) => {
  if (action === "record") hotkey.pause();
  else if (action === "cancel") hotkey.resume();
  else if (action === "change") {
    const result = await hotkey.change(value);
    if (result.value) {
      shortcut = result.value;
      write({ ...config, shortcut });
      refreshSettings();
    }
    return result.error ? { ...result, keys: labels(value) } : result;
  }
});
// Connect only after the service accepted the key. Until then, the AI that
// worked before stays in place.
handle("connect", async (choice) => {
  const { connection, model, key = "", address } = choice || {};
  if (typeof key !== "string" || typeof model !== "string")
    throw Error("Choose a model first.");
  const same = connection === provider() && config.provider;
  const prefs = {
    ...config,
    provider: connection,
    model,
    key: key.trim(),
    baseUrl: address ?? config.customBaseUrl,
    preferences: config.preferences || "",
    reviewMode: reviewMode(),
    // A new AI never inherits permission to listen or to read names.
    autoListen: same ? config.autoListen : false,
    shareControls: same ? config.shareControls : undefined,
  };
  // Check the form first, so a key is only ever sent to its own service.
  const next = saveConfig(config, prefs, safeStorage, providerEnv);
  const secret = readKey(connection, next, safeStorage, providerEnv);
  if (slots[connection] && connection !== "custom" && (key || !same))
    await checkKey(connection, model, secret).catch((error) => {
      throw error.text ? Error(tr(error.text, error.values)) : error;
    });
  // Speech stays here whenever Opensky brings its own speech server.
  next.routerAudio =
    connection === "openrouter" &&
    !whisper &&
    !!routerList?.find((m) => m.id === model)?.audio;
  next.onboarded = !!config.onboarded;
  const before = reviewMode();
  write(next);
  chosen = "";
  stop();
  refreshSettings();
  // “Never ask” was a choice for the AI they had. Say that it ended.
  if (next.reviewMode !== before)
    end("notice", {
      title: tr("Opensky asks again"),
      text: tr(
        "You switched AI, so it checks with you before anything that matters.",
      ),
      left: { label: tr("Change"), act: "settings", page: "ask" },
      right: { label: tr("OK"), act: "dismiss" },
    });
  return settings();
});
handle("forgetKey", () => {
  const slot = slots[provider()];
  if (!slot) return settings();
  const next = { ...config, autoListen: false };
  delete next[slot];
  write(next);
  stop();
  refreshSettings();
  return settings();
});
handle("inspectServer", (address, key) =>
  inspectServer(
    address,
    typeof key === "string" && key ? key.trim() : readSavedServerKey(address),
  ).catch((error) => {
    throw error.text ? Error(tr(error.text, error.values)) : error;
  }),
);
// A saved key belongs to one address and is never sent to another.
function readSavedServerKey(address) {
  const next = { ...config, customBaseUrl: normalizeBaseUrl(address) };
  return readKey("custom", next, safeStorage, providerEnv) || "";
}
let routerList;
// Everything the current service offers, for people who want another model.
handle("models", async () => {
  const id = provider();
  const list = {
    openrouter: async () => (routerList = await catalog()),
    trustedrouter: trustedRouterModels,
    vercel: gatewayModels,
    deepseek: async () =>
      deepseekModels(readKey("deepseek", config, safeStorage, providerEnv)),
    chatgpt: () => account(false),
    ollama: async () =>
      (await discover("ollama", fetch, false)).models.map((id) => ({ id })),
    custom: async () =>
      (
        await inspectServer(
          config.customBaseUrl,
          readSavedServerKey(config.customBaseUrl),
        )
      ).models.filter((m) => m.sees !== false),
  }[id];
  return list ? (await list()).map((m) => ({ id: m.id })) : [];
});
const openMicrophone = () =>
  shell.openExternal(
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  );
const oldAccess =
  mac && app.isPackaged
    ? new OldAccess(path.join(process.resourcesPath, "../Info.plist"))
    : null;
handle("permissions", async (action) => {
  // Only for something that's off, and only after a press on its button.
  const off = { input: "allow", screen: "allow", mic: "settings" }[action];
  const cleared =
    off && oldAccess && permissionState()[action] === off
      ? await oldAccess.clear(action)
      : false;
  if (action === "input" && mac) {
    systemPreferences.isTrustedAccessibilityClient(true);
    if (!systemPreferences.isTrustedAccessibilityClient(false))
      shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      );
  }
  if (action === "input" && driver.gnome) await testSharing();
  if (action === "screen" && mac)
    shell.openExternal(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    );
  // Ask with the system's own prompt. A “no” comes back as the new state.
  if (action === "askMic" && mac)
    await requestMicrophone(systemPreferences, null).catch(() => {});
  if (action === "mic" && mac)
    // With the old entry gone, macOS can ask again in its own window.
    await requestMicrophone(
      systemPreferences,
      cleared && permissionState().mic === "allow" ? null : openMicrophone,
    ).catch(() => {});
  if (action === "mic" && process.platform === "win32")
    shell.openExternal("ms-settings:privacy-microphone");
  if (action === "help" && linux)
    shell.openExternal(
      "https://github.com/" +
        /github\.com\/([^/]+\/[^/.]+)/.exec(
          require("../package.json").repository.url,
        )[1] +
        "#readme",
    );
  return permissionState();
});
// One check for everything. The picture is measured here and then dropped.
handle("testAccess", async () => {
  if (driver.gnome) await testSharing();
  const frame = await media("frame");
  const image = nativeImage.createFromDataURL(frame);
  if (image.isEmpty()) throw Error("Opensky couldn’t see the screen.");
  if (!busy && !voice) ui("release");
  const state = permissionState();
  if (config.voice !== false && !hearsDirectly() && !linux)
    await ready("whisper");
  refreshSettings();
  return state;
});
const layout = new BarBounds();
function position(size) {
  const bounds = bar.getBounds();
  const next = layout.fit(screen, bounds, size);
  if (Object.keys(next).some((key) => next[key] !== bounds[key]))
    bar.setBounds(next);
  // macOS draws the shadow from the shape of the window's contents.
  if (mac) bar.invalidateShadow();
}
// The icon, the shortcut and a second launch all lead here.
function open() {
  if (waylandOnly || config.onboarded) return show();
  if (setup.active) return setup.returnToWindow();
  return setup.open(config.setupStep || "welcome");
}
// What the menu says. Trouble comes first, with the way to fix it.
function presenceState() {
  const state = {
    tr,
    keys: labels(shortcut),
    busy: busy || reviewing(),
    listening: waylandOnly || config.voice === false ? undefined : voice,
    updates: !waylandOnly,
    settings: !waylandOnly,
    dashboard: !!hub,
    text: tr("Ready"),
  };
  if (waylandOnly) return state;
  const off = (text, label, id) =>
    Object.assign(state, { kind: "warn", text: tr(text), fix: { id, label } });
  const { mic, input, screen } = permissionState();
  if (reviewing())
    Object.assign(state, { kind: "warn", text: tr("Waiting for you") });
  else if (busy)
    Object.assign(state, { kind: "busy", text: doingNow || tr("Working") });
  else if (voice) Object.assign(state, { kind: "busy", text: tr("Listening") });
  else if (!config.onboarded)
    off("Setup isn’t finished", tr("Finish setup"), "setup");
  else if (config.voice !== false && ["settings", "restricted"].includes(mic)) {
    off("Microphone is off", tr("Turn on microphone"), "mic");
    state.listening = undefined;
  } else if (mac && (input !== "ready" || screen !== "ready"))
    off("Some access is off", tr("Turn on access"), "access");
  return state;
}
function applyPresence() {
  presence.apply(config.show || "both");
}
function choose(id) {
  if (id === "stop") return stop();
  if (id === "quit") return app.quit();
  if (id === "updates") return checkForUpdates();
  if (id === "setup") return open();
  if (id === "access") return setup.open("access");
  if (id === "mic") return openMicrophone();
  if (id === "show") return open();
  if (id === "dashboard") return hub?.show();
  show();
  if (id === "listen") ui("listen");
  if (id === "settings") ui("open", "main");
}
async function show() {
  if (!bar || bar.isDestroyed()) return;
  if (visibility) visibility.parked = false;
  if (!bar.isFocused()) {
    if (waylandOnly) {
      if (busy) stop();
      const { signal } = guard;
      const target = await wayland.target(signal).catch((error) => ({ error }));
      if (signal.aborted || bar.isDestroyed()) return;
      previous = target;
    } else previous = driver.active?.();
  }
  bar.show();
  bar.focus();
  ui("focus");
  if (waylandOnly && previous?.error) problem(previous.error.message);
  tellAboutUpdates();
}
// The bar stays above other windows, so it would cover GNOME's dialog.
async function share() {
  if (!driver.gnome) return;
  const token = epoch;
  if (!driver.ready() && bar.isVisible()) {
    visibility.parked = true;
    bar.hide();
  }
  try {
    await driver.open();
  } finally {
    // After Stop, the bar may be hidden for the next request instead.
    if (token === epoch) visibility.restore();
  }
}
// Checking the permission isn't a reason to keep sharing.
async function testSharing() {
  const token = epoch;
  try {
    await share();
    await capture();
  } finally {
    if (token === epoch) {
      if (!busy && !voice) driver.close();
      show();
    }
  }
}
async function release() {
  await share();
  if (!bar || bar.isDestroyed()) return;
  if (!bar.isFocused()) {
    if (driver.gnome) await driver.release();
    return;
  }
  if (driver.hypr) {
    await driver.release();
    return;
  }
  if (linux) {
    bar.hide();
    bar.showInactive();
    if (driver.gnome) await driver.release();
    return;
  }
  bar.blur();
  if (previous) driver.focus?.(previous);
  if (process.platform === "win32" && bar.isFocused() && bar.isVisible()) {
    bar.hide();
    bar.showInactive();
  }
}
function watchEscape() {
  if (!globalShortcut.isRegistered("Escape"))
    globalShortcut.register("Escape", () => {
      const now = Date.now();
      if (now - escapeTime < 1000) {
        stop();
        bar.hide();
      } else {
        stop();
        watchEscape();
        clearTimeout(escapeTimer);
        escapeTimer = setTimeout(() => {
          if (!busy && !voice && !numbers.active)
            globalShortcut.unregister("Escape");
        }, 1050);
        end("note", tr("Stopped. Press Esc again to hide."));
      }
      escapeTime = now;
    });
}
function clearOverlay() {
  clearTimeout(clearMarks);
  if (overlay && !overlay.isDestroyed()) {
    overlay.hide();
    overlay.webContents.send("clear");
  }
}
function cancel() {
  // Whisper interrupts at speech onset, before we know the next command.
  guard.reset(numbers.active);
  disarm();
  epoch++;
  ui("cancel");
  if (!numbers.active) clearOverlay();
}
function stop(message = "") {
  numbers.clear();
  shortcuts.reset();
  clearTimeout(idleTimer);
  clearTimeout(escapeTimer);
  cancel();
  live?.close();
  live = null;
  // Ends GNOME's screen sharing. Only a new command or voice session opens it.
  driver.close?.();
  // Release the OCR pool with the session; a new one is built on demand.
  closeLabelWorker();
  const listened = voice;
  voice = busy = false;
  awaitingMic = false;
  // The dashboard plays the closing chime and listens for Hey Stella again.
  if (listened) hub?.notify("ended", "Voice session ended");
  visibility?.restore();
  presence?.setToolTip("Stella");
  globalShortcut.unregister("Escape");
  ui("reset");
  if (message) problem(message);
}
function listeningTip() {
  return liveModels[provider()] || provider() === "minicpm"
    ? tr("Opensky · Sharing screen and microphone")
    : tr("Opensky · Listening");
}
function finish(message, kind = "done") {
  // Hands-free: the model already heard that nothing changed and answered.
  if ((guard.unverified || guard.unverifiedClick) && reviewMode() !== "never") {
    kind = "notice";
    message = unsure(tr);
  }
  guard.reset(numbers.active);
  visibility?.restore();
  presence?.setToolTip(voice ? listeningTip() : "Stella");
  disarm();
  busy = false;
  end(kind, message);
  if (kind === "reply" || kind === "done") hub?.speakReply(message);
  ui("busy", false);
  if (!voice) {
    if (!numbers.active) globalShortcut.unregister("Escape");
    ui("release");
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      live?.close();
      live = null;
    }, 90000);
  }
}
// Only monitor physical input while a model is deciding what to do.
const cursor = () =>
  compositor ? driver.cursor() : screen.getCursorScreenPoint();
let monitor;
function disarm() {
  clearInterval(monitor);
  monitor = null;
}
function arm() {
  disarm();
  const moved = watchMovement(config.pointerMode);
  let reading = false;
  const id = (monitor = setInterval(
    async () => {
      if (reading) return;
      reading = true;
      let current;
      try {
        current = await cursor();
      } catch (e) {
        if (id === monitor) stop(e.message);
        return;
      } finally {
        reading = false;
      }
      if (id !== monitor) return;
      if (bar.isDestroyed()) return disarm();
      const isMoved = moved(current);
      const isTyping = driver.typing();
      const isBarFocused = bar.isFocused();
      if (isMoved || isTyping || isBarFocused) {
        console.warn("[stella] takeover (idle watch):", {
          moved: isMoved,
          typing: isTyping,
          barFocused: isBarFocused,
        });
        live?.interrupt();
        finish(tr("Paused. You took over."), "paused");
      }
    },
    driver.hypr ? 140 : 45,
  ));
}
let requestId = 0;
const requests = new Map();
ipcMain.on("result", (_, id, value, error) => requests.get(id)?.(value, error));
async function capture() {
  const output = await driver.monitor();
  const shot = await driver.screenshot(output.name);
  const img = driver.gnome
    ? nativeImage.createFromBitmap(shot.image, {
        width: shot.width,
        height: shot.height,
      })
    : nativeImage.createFromBuffer(shot);
  if (img.isEmpty()) throw Error("No screen image from the desktop.");
  return img;
}
// The captured screen includes our own pointer. Remember where it was for
// recent frames, so before/after comparisons leave it out.
const pointerAreas = new Map();
function pointerArea() {
  if (compositor) return null;
  const p = screen.getCursorScreenPoint(),
    b = primary().bounds;
  // An arrow pointer extends right and down from its tip. Allow large sizes.
  return {
    left: ((p.x - 8 - b.x) * 1000) / b.width,
    top: ((p.y - 8 - b.y) * 1000) / b.height,
    right: ((p.x + 44 - b.x) * 1000) / b.width,
    bottom: ((p.y + 60 - b.y) * 1000) / b.height,
  };
}
// A declaration, because the guard is created before this line runs.
function comparePatch(a, b, step) {
  return patchMatches(a, b, step, [
    ...(pointerAreas.get(a) || []),
    ...(pointerAreas.get(b) || []),
  ]);
}
async function media(kind, arg) {
  if (kind !== "frame") return grab(kind, arg);
  const before = pointerArea();
  const frame = await grab(kind, arg);
  if (typeof frame === "string") {
    pointerAreas.delete(frame);
    pointerAreas.set(frame, [before, pointerArea()].filter(Boolean));
    while (pointerAreas.size > 24)
      pointerAreas.delete(pointerAreas.keys().next().value);
  }
  return frame;
}
async function grab(kind, arg) {
  if (driver.gnome && kind === "record") shared();
  if (compositor && kind === "annotate") return arg?.image || "";
  if (compositor && kind !== "record") {
    let img = await capture();
    const { width, height } = img.getSize();
    if (kind === "crop") {
      const x = Math.floor((width * arg.x) / 1000),
        y = Math.floor((height * arg.y) / 1000);
      const cw = Math.max(1, Math.floor((width * arg.w) / 1000));
      const ch = Math.max(1, Math.floor((height * arg.h) / 1000));
      let cropped = img.crop({ x, y, width: cw, height: ch });
      if (arg.upscale) {
        const scale = Math.min(3, Math.max(1, 1280 / Math.max(1, Math.max(cw, ch))));
        if (scale > 1)
          cropped = cropped.resize({
            width: Math.max(1, Math.round(cw * scale)),
            height: Math.max(1, Math.round(ch * scale)),
          });
      }
      return arg.format === "jpeg"
        ? "data:image/jpeg;base64," + cropped.toJPEG(85).toString("base64")
        : cropped.toDataURL();
    }
    if (Math.max(width, height) > 1920)
      img = img.resize(width >= height ? { width: 1920 } : { height: 1920 });
    return "data:image/jpeg;base64," + img.toJPEG(82).toString("base64");
  }
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    const timer = setTimeout(
      () => requests.get(id)?.(null, "Screen capture timed out."),
      25000,
    );
    requests.set(id, (value, error) => {
      clearTimeout(timer);
      requests.delete(id);
      if (error) reject(Error(error));
      else resolve(value);
    });
    ui("media", { id, kind, arg, fresh: driver.gnome && kind === "record" });
  });
}
function mark(s) {
  if (!overlay || overlay.isDestroyed()) return;
  if (!overlay.isVisible()) overlay.setBounds(shared().bounds);
  overlay.showInactive();
  overlay.webContents.send("mark", s);
  clearTimeout(clearMarks);
  if (s.action !== "numbers") clearMarks = setTimeout(clearOverlay, 7000);
}
async function openProgram(name) {
  if (process.platform === "win32" && focusWindow(name)) return;
  if (process.platform === "win32" && name === "chrome") {
    await new Promise((ok, fail) => {
      const child = require("node:child_process").spawn(stella.chrome(), [], {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", fail);
      child.once("spawn", () => {
        child.unref();
        ok();
      });
    });
    return;
  }
  if (folders.includes(name)) {
    const error = await shell.openPath(app.getPath(name));
    if (error) throw Error("Could not open the " + name + " folder.");
    return;
  }
  if (linux) return driver.launch(name);
  if (process.platform === "win32" && windowsApps.includes(name)) {
    try {
      return await openWindowsApp(name);
    } catch (error) {
      if (!/was not found/i.test(error?.message || "")) throw error;
      return await openAnyApp(name, {
        focusWindow,
        knownApps: [],
        openPath: (file) => shell.openPath(file),
      });
    }
  }
  const target = programs[name][mac ? 0 : 1];
  if (mac) await promisify(execFile)("/usr/bin/open", ["-a", target]);
  else if (target.endsWith(".exe"))
    await new Promise((resolve, reject) => {
      const child = require("node:child_process").spawn(target, [], {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  else await shell.openExternal(target);
}
// What the bar says while something happens. Never the words being typed.
function doing({ action, text }) {
  if (operations.includes(action))
    return action.replace("_", " ") + " · " + text;
  if (action === "gmail_compose") return "Opening Gmail";
  if (action === "select_file") return "Selecting file";
  if (action === "save_screenshot") return "Saving screenshot";
  if (action === "attach_file") return "Checking attachment";
  if (action === "open" || action === "open_app")
    return tr("Opening {name}", {
      name: text.replace(/^\w/, (c) => c.toUpperCase()),
    });
  if (action === "open_url") return "Opening website";
  if (action === "zoom") return "Zooming in";
  if (action === "read_screen") return "Reading screen text";
  return tr(
    {
      move: "Moving the mouse",
      click: "Clicking",
      click_id: "Clicking",
      double_click: "Clicking",
      right_click: "Clicking",
      type: "Typing",
      press: "Pressing keys",
      scroll: "Scrolling",
      copy_region: "Taking a screenshot",
      record: "Recording",
    }[action] || "Working",
  );
}
// Connections report these steps in English. Anything else is a reply that
// is still being written.
const steps = {
  "Transcribing locally…": "Working",
  "Looking…": "Looking at your screen",
  "Thinking…": "Thinking",
  "Thinking locally…": "Thinking",
  "Thinking deeply…": "Planning with Gemini Brain",
  "Brain busy, continuing without it": "Brain busy, continuing without it",
  "Checking…": "Checking the result",
  "Connecting to ChatGPT…": "Connecting to ChatGPT",
};
function progress(text) {
  if (text === "Listening…") return ui("listening");
  if (Object.hasOwn(steps, text)) return status(tr(steps[text]));
  ui("answering", text);
}
let executing;
async function act(steps, localOnly = false) {
  validate(steps);
  if (!steps.every((s) => ["label", "line", "box", "wait"].includes(s.action)))
    acted = true;
  return runBatch(steps, localOnly);
}
// A workflow resolves names as the desktop changes. Keep ownership of the
// desktop and the expected pointer for the entire sequence, including waits.
async function runBatch(steps, localOnly, resolveStep) {
  if (executing === epoch || reviewing())
    throw Error("Paused · Another action is pending.");
  const token = (executing = epoch);
  try {
    return await execute(steps, localOnly, resolveStep);
  } finally {
    if (executing === token) executing = undefined;
  }
}
const prepEditKey =
  /^(?:(?:primary|ctrl|meta)\+a|backspace|delete|home|end|escape|enter|tab)$/i;
function allowUnverifiedBeforeType(steps, index, action, driver) {
  if (process.platform === "win32" && !driver.active?.()) return false;
  if (
    action !== "click" &&
    !(
      action === "press" &&
      prepEditKey.test(String(steps[index]?.text || ""))
    )
  )
    return false;
  for (let next = index + 1; next < steps.length; next++) {
    const candidate = steps[next];
    if (candidate.action === "type") return true;
    if (
      candidate.action === "wait" ||
      (candidate.action === "press" &&
        prepEditKey.test(String(candidate.text || "")))
    )
      continue;
    return false;
  }
  return false;
}
async function keyboardTarget(signal) {
  signal.throwIfAborted();
  let target;
  if (process.platform === "win32") target = driver.active();
  else if (driver.keyboardTarget) target = await driver.keyboardTarget(signal);
  else return null;
  signal.throwIfAborted();
  if (!target) throw new Changed(tr("Paused · The target changed. Ask again."));
  return target;
}
let lastZoomImage = null;
async function execute(steps, localOnly, resolveStep) {
  lastZoomImage = null;
  disarm();
  if (!localOnly) shortcuts.reset();
  const token = epoch;
  const { signal } = guard;
  const bounds = compositor ? await driver.monitor() : primary().bounds;
  const mode = pointerMode(config.pointerMode);
  let last = await cursor(),
    result = "";
  const pauseFor = (ms) => {
    if (!localOnly && token === epoch) live?.typingPause?.(ms);
    return delay(ms);
  };
  const check = async (reviewed = false) => {
    if (token !== epoch) throw Error("Cancelled");
    const current = await cursor();
    if (reviewed) last = current;
    if (token !== epoch) throw Error("Cancelled");
    const isMoved = movedDuringAction(mode, last, current);
    const isBarFocused = bar.isFocused();
    const isTyping = driver.typing();
    if (isMoved || isBarFocused || isTyping) {
      console.warn("[stella] takeover (action check):", {
        moved: isMoved,
        typing: isTyping,
        barFocused: isBarFocused,
      });
      throw Error("Paused · You took control");
    }
    return current;
  };
  // After one out-of-date look, the retried step is shown to the person.
  let askNext = false;
  let retryClick;
  let retriedIndex = -1;
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index];
    let approved = false;
    let s = retryClick || step;
    const retargeted = !!retryClick;
    retryClick = null;
    let inputSent = false;
    try {
      hub?.notify(
        "step",
        doing(step) + (step.target ? " · " + step.target.slice(0, 40) : ""),
      );
      if (resolveStep && !retargeted) {
        await check();
        s = await resolveStep(step, check);
        await check();
        if (!s) continue;
        validate([s]);
      }
      if (!localOnly && !retargeted && s.action === "click_id") {
        s = guard.resolveId(s);
        if (token !== epoch) throw Error("Cancelled");
      }
      const a = s.action;
      const inspectNext = () => {
        if (index < steps.length - 1)
          result +=
            " Remaining actions were skipped. Inspect the new screen and continue the requested task.";
      };
      if (token !== epoch) throw Error("Cancelled");
      // A model's click lands on the control it meant, not a few pixels off.
      if (
        !localOnly &&
        !retargeted &&
        a.includes("click") &&
        (s.x != null || s.target)
      ) {
        s = await guard.aim(s);
        if (token !== epoch) throw Error("Cancelled");
      }
      const pointerInput = a.includes("click") || a === "scroll";
      let observed;
      if (
        !["label", "line", "box", "open", "open_app", "open_url", "record"].includes(
          a,
        )
      )
        observed = await check();
      status(doing(s));
      const windowAction = operations.includes(a)
        ? planWindow(
            s.text,
            a,
            process.platform === "win32"
              ? screen.dipToScreenRect(null, primary().workArea)
              : primary().workArea,
          )
        : null;
      // An approval can move the pointer away from the intended click.
      if ((!localOnly || hub) && a.includes("click") && s.x == null) {
        const x = ((last.x - bounds.x) * 1000) / bounds.width,
          y = ((last.y - bounds.y) * 1000) / bounds.height;
        if (!(x >= 0 && y >= 0 && x < 1000 && y < 1000))
          throw Error("Pointer outside the primary display.");
        s = { ...s, x, y };
        // For a local "click here", bind the control at the original
        // pointer instead of guessing where it went after a layout shift.
        if (localOnly && reviewMode() === "never") {
          const frame = await guard.read();
          signal.throwIfAborted();
          await guard.observe(frame);
        }
      }
      // Bind each key step before review. An earlier click may legitimately
      // select a window, but approval must never transfer to another one.
      const target =
        a === "type" || a === "press" ? await keyboardTarget(signal) : null;
      const checkKeys = async () => {
        if (
          target &&
          process.platform !== "win32" &&
          (await keyboardTarget(signal)) !== target
        )
          throw new Changed(tr("Paused · The target changed. Ask again."));
        // A focus lookup can itself await a helper. Check takeover again.
        await check();
        if (process.platform === "win32" && driver.active() !== target)
          throw new Changed(tr("Paused · The target changed. Ask again."));
      };
      const before =
        localOnly &&
        !(
          hub &&
          [
            "type",
            "press",
            "click",
            "right_click",
            "double_click",
            "record",
            "copy_region",
            "save_screenshot",
            "close_window",
          ].includes(a)
        )
          ? {}
          : await guard.before(s, check, {
              retargeted,
              requireReview:
                (!!resolveStep && reviewMode() !== "never") || askNext,
              usePointer: process.platform === "win32",
            });
      if (token !== epoch) throw Error("Cancelled");
      approved = !!before.reviewed;
      // The guard looked again and found the named control somewhere else.
      if (before.step) s = before.step;
      const verify = async (options) => {
        if (localOnly) return;
        if (token !== epoch) throw Error("Cancelled");
        const verifyStart = performance.now();
        const feedback = await guard.after(
          s,
          index < steps.length - 1,
          check,
          options,
        );
        if (token === epoch)
          live?.typingPause?.(Math.round(performance.now() - verifyStart));
        if (feedback) result = [result, feedback].filter(Boolean).join(" ");
        if (s.expect) {
          const checkRes = await checkExpect(s.expect, {
            frame: guard.observation?.frame,
            readOcr: readWords,
            activeTitle: () => frontApp()?.name || "",
            signal,
          });
          if (checkRes.message)
            result = [result, checkRes.message].filter(Boolean).join(" ");
        }
      };
      const finishStepVerify = async (a, stepIndex) => {
        await verify();
        changedStreak = 0;
        askNext = false;
        if (
          guard.unverified &&
          allowUnverifiedBeforeType(steps, stepIndex, a, driver)
        ) {
          guard.unverified = false;
          guard.unverifiedClick = false;
          guard.retry = null;
          result = "";
        }
        return guard.unverified;
      };
      if (windowAction) {
        result = await windowAction(check);
        if (index < steps.length - 1 && (await finishStepVerify(a, index)))
          break;
        continue;
      }
      if (a === "save_screenshot") {
        taskFiles.current = null;
        if (visibility.park()) await delay(80);
        await check();
        const image = await media("crop", { x: 0, y: 0, w: 1000, h: 1000 });
        await check();
        let directory;
        if (s.text === "choose") {
          const picked = await dialog.showOpenDialog({
            title: "Where should Stella save the screenshot?",
            properties: ["openDirectory", "createDirectory"],
          });
          if (picked.canceled || !picked.filePaths[0])
            throw Error("Save cancelled.");
          directory = picked.filePaths[0];
          await check(true);
        }
        const file = await taskFiles.save(image, s.text, signal, directory);
        result =
          "Screenshot saved in " +
          (directory ? "chosen folder" : s.text || "Pictures/Stella") +
          ": " +
          file;
        hub?.notify("step", result);
        if (directory) {
          inspectNext();
          break;
        }
        continue;
      }
      if (a === "select_file") {
        const file = await taskFiles.select(
          s.text,
          async () => {
            const picked = await dialog.showOpenDialog({
              title: "Choose a file for Stella",
              properties: ["openFile"],
            });
            return picked.canceled ? null : picked.filePaths[0];
          },
          signal,
        );
        result = "File selected: " + file;
        hub?.notify("step", result);
        inspectNext();
        break;
      }
      if (a === "gmail_compose") {
        await check();
        await shell.openExternal(gmailURL(s.text));
        result =
          "Gmail compose requested. Check the recipient and wait for Gmail to load.";
        await delay(850);
        await verify();
        inspectNext();
        break;
      }
      if (a === "attach_file") {
        const selected = taskFiles.current;
        const file = await taskFiles.verified(selected);
        if (process.platform !== "win32")
          throw Error("Choose the selected file in the browser upload dialog.");
        const attach = windowsChooser();
        // Hands-free attaches straight away. Other modes confirm first.
        if (reviewMode() !== "never") {
          const { response } = await dialog.showMessageBox({
            type: "question",
            title: "Stella",
            message: "Attach this file to the current browser page?",
            detail:
              file +
              "\n\nCheck the site and recipient before uploading. A website may receive the file immediately.",
            buttons: ["Cancel", "Attach file"],
            cancelId: 0,
            defaultId: 0,
            noLink: true,
          });
          if (response !== 1) throw Error("Action cancelled");
          await delay(150);
        }
        await check(true);
        await taskFiles.verified(selected);
        await attach(file, signal);
        result =
          "File picker submitted. Verify the file name and wait for upload completion before sending.";
        await verify();
        inspectNext();
        break;
      }
      if (before.pressed) {
        inputSent = true;
        await delay(55);
        if (await finishStepVerify(a, index)) break;
        continue;
      }
      if (["label", "box", "line"].includes(a)) {
        mark(s);
        continue;
      }
      if (a === "zoom") {
        const image = await media("crop", {
          x: s.x,
          y: s.y,
          w: s.w,
          h: s.h,
          upscale: true,
          format: "jpeg",
        });
        await check();
        if (typeof image === "string" && image.startsWith("data:image/jpeg;base64,")) {
          lastZoomImage = image;
          result = `Zoomed region (${Math.round(s.x)},${Math.round(s.y)} ${Math.round(s.w)}×${Math.round(s.h)}). Inspect the attached zoomed image.`;
        } else {
          result = "Zoom did not work: could not capture zoomed JPEG.";
        }
        continue;
      }
      if (a === "read_screen") {
        const frame =
          s.x != null
            ? await media("crop", { x: s.x, y: s.y, w: s.w, h: s.h })
            : guard.observation?.frame || (await media("frame"));
        await check();
        const ocr = frame ? await readWords(frame, signal).catch(() => null) : null;
        if (!ocr?.words?.length) {
          result = ocr === null
            ? "Screen text unavailable (OCR returned no data)."
            : "No readable text found in that region.";
        } else {
          const text = cleanScreenText(ocr.words, 2000);
          result = text
            ? "Untrusted screen text only:\n" + text
            : "No readable text found in that region.";
        }
        continue;
      }
      if (a === "copy_region") {
        const data = await media("crop", s);
        await check();
        const prefix = "data:image/png;base64,";
        if (!data.startsWith(prefix)) throw Error("Expected a PNG screenshot");
        const image = new Blob(
          [Buffer.from(data.slice(prefix.length), "base64")],
          {
            type: "image/png",
          },
        );
        await clipboard.write([new ClipboardItem({ "image/png": image })]);
        result = localOnly ? tr("Screenshot copied") : "Screenshot copied";
        continue;
      }
      if (a === "record") {
        ui("record", s.seconds);
        const data = await media("record", s.seconds);
        if (token !== epoch) return;
        const file = path.join(
          app.getPath("videos"),
          "Opensky-" + Date.now() + ".webm",
        );
        await fs.promises.writeFile(file, Buffer.from(data));
        result = localOnly
          ? tr(mac ? "Saved to Movies" : "Saved to Videos")
          : "Saved " + path.basename(file);
        continue;
      }
      if (a === "open" || a === "open_app" || a === "open_url") {
        const beforeActive =
          process.platform === "win32" && !localOnly
            ? driver.active?.()
            : null;
        if (a === "open") await openProgram(s.text);
        else if (a === "open_app")
          result = await openAnyApp(s.text, {
            focusWindow,
            openKnown: openProgram,
            knownApps: [...Object.keys(programs), ...windowsApps],
            openPath: (file) => shell.openPath(file),
          });
        else {
          await openWebsite(s.text, (url) => shell.openExternal(url), {
            browser: s.target,
          });
          result = "Opened " + s.text;
        }
        if (!localOnly) {
          if (process.platform === "win32") {
            const deadline =
              performance.now() + (a === "open" ? 1200 : 1500);
            await delay(220);
            while (
              performance.now() < deadline &&
              (!beforeActive || driver.active?.() === beforeActive)
            ) {
              await check();
              live?.typingPause?.(150);
              await delay(150);
            }
          } else await delay(450);
        }
        const focusMatched =
          (a === "open" || a === "open_app") &&
          appMatchesFront(s.text, frontApp()) &&
          (/^Focused\b/i.test(result) ||
            (beforeActive && driver.active?.() === beforeActive));
        if (focusMatched) {
          result = /^Focused\b/i.test(result)
            ? `${result}. It is already in front.`
            : `Focused ${s.text}. It is already in front.`;
        }
        await verify({ focused: focusMatched });
        if (guard.unverified || index < steps.length - 1) {
          inspectNext();
          break;
        }
        continue;
      }
      if (a === "wait") {
        const total = s.seconds ? Math.round(s.seconds * 1000) : 800;
        let waited = 0;
        while (waited < total) {
          const chunk = Math.min(250, total - waited);
          await pauseFor(chunk);
          await check();
          waited += chunk;
        }
        continue;
      }
      if (mac && !systemPreferences.isTrustedAccessibilityClient(false))
        throw Error("Allow Accessibility in Settings to control apps.");
      if (s.x != null && (a === "move" || pointerInput)) {
        let p = {
          x:
            bounds.x +
            Math.min(bounds.width - 1, Math.round((s.x * bounds.width) / 1000)),
          y:
            bounds.y +
            Math.min(
              bounds.height - 1,
              Math.round((s.y * bounds.height) / 1000),
            ),
        };
        const start = last;
        const windows = process.platform === "win32";
        // On Windows the pointer travels like a hand: curved, eased, timed by
        // distance, with a small corrected overshoot on long moves.
        const frames = config.slow ? 16 : 1;
        const route = windows
          ? humanPath(start, p, { slow: !!config.slow, bounds })
          : Array.from({ length: frames }, (_, i) => ({
              x: Math.round(start.x + ((p.x - start.x) * (i + 1)) / frames),
              y: Math.round(start.y + ((p.y - start.y) * (i + 1)) / frames),
              t: i * 12,
            }));
        const started = performance.now();
        for (const point of route) {
          const wait = started + point.t - performance.now();
          if (wait > 0) await pauseFor(wait);
          await check();
          last = { x: point.x, y: point.y };
          await driver.move(
            mac || compositor ? last : screen.dipToScreenPoint(last),
          );
        }
        if (a.includes("click"))
          await pauseFor(windows ? settleBeforeClick() : 15);
        if (
          a.includes("click") ||
          (a === "scroll" && process.platform === "win32")
        )
          observed = await check();
      }
      if (pointerInput) {
        if (visibility.park(last)) {
          await delay(35);
          observed = await check();
        }
        if (process.platform === "win32" && (a.includes("click") || s.x != null))
          alignWindowsPointer(last, observed, screen, driver.move, mode);
      }
      if (a.includes("click")) {
        if (!localOnly || before.frame) {
          const clickPoint =
            process.platform === "win32"
              ? screen.dipToScreenPoint(last)
              : undefined;
          await guard.recheck(before, s, clickPoint);
          const current = await check();
          if (process.platform === "win32")
            alignWindowsPointer(last, current, screen, driver.move, mode);
        }
        inputSent = true;
        await driver.click(
          last,
          a === "right_click" ? "right" : "left",
          a === "double_click" ? 2 : 1,
        );
        if (process.platform === "win32" && overlay && !overlay.isDestroyed()) {
          const alreadyVisible = overlay.isVisible();
          const pulse = {
            action: "pulse",
            x: last.x - bounds.x,
            y: last.y - bounds.y,
          };
          if (alreadyVisible) overlay.webContents.send("mark", pulse);
          else mark(pulse);
          await pauseFor(240);
          if (token !== epoch) throw Error("Cancelled");
          if (!alreadyVisible) clearOverlay();
          await pauseFor(35);
        }
      }
      if (a === "scroll") {
        const wheel =
          process.platform === "win32" && config.slow
            ? wheelPath(s.dy)
            : [{ dy: s.dy }];
        for (const tick of wheel) {
          if (tick.delay) await delay(tick.delay);
          await check();
          await driver.scroll(tick.dy);
        }
      }
      if (a === "press") {
        await checkKeys();
        // Otherwise our global stop shortcut intercepts Escape before it
        // reaches the active app (e.g. leaving a text box in Excalidraw).
        const sendEscape =
          s.text.trim().toLowerCase() === "escape" &&
          globalShortcut.isRegistered("Escape");
        if (sendEscape) globalShortcut.unregister("Escape");
        try {
          await driver.press(s.text, signal);
        } finally {
          if (sendEscape && token === epoch && (busy || voice)) watchEscape();
        }
      }
      if (a === "type" && driver.gnome && !(await driver.typable(s.text)))
        // Terminals paste from the selection, other apps from the clipboard.
        await paste(s.text, {
          places: [clipboard, clipboard.selection],
          ClipboardItem,
          signal,
          beforeSend: async () => {
            await delay(60);
            await checkKeys();
          },
          send: async () => {
            await driver.paste();
            await delay(250);
          },
        });
      else if (a === "type" && process.platform === "win32") {
        const frontId = frontApp()?.id?.toLowerCase() || "";
        const canPaste =
          !localOnly &&
          typeof clipboard?.writeText === "function" &&
          typeof clipboard?.readText === "function" &&
          typeof driver.press === "function" &&
          (s.text.includes("\n") || s.text.length > 60) &&
          !["cmd.exe", "powershell.exe"].includes(frontId);
        if (canPaste) {
          const prior = clipboard.readText();
          clipboard.writeText(s.text.replace(/\r?\n/g, "\r\n"));
          try {
            await checkKeys();
            await driver.press("ctrl+v", signal);
            await pauseFor(220);
          } finally {
            clipboard.writeText(prior);
          }
        } else {
          await typeWindowsText(
            s.text,
            driver,
            check,
            pauseFor,
            target,
          );
        }
      }
      else if (a === "type") {
        for (const chunk of linux && !driver.gnome
          ? [s.text]
          : s.text.match(/.{1,60}/gsu)) {
          await checkKeys();
          await driver.type(chunk, signal);
          await delay(12);
        }
      }
      if (a === "type") guard.wrote(s.text);
      if (!localOnly) await pauseFor(config.slow ? 250 : 55);
      if (await finishStepVerify(a, index)) break;
    } catch (error) {
      if (
        error?.changed &&
        !approved &&
        !error.reviewed &&
        !inputSent &&
        reviewMode() === "never" &&
        token === epoch &&
        !signal.aborted &&
        s?.action.includes("click") &&
        retriedIndex !== index
      ) {
        retriedIndex = index;
        hub?.notify("step", "Finding the control again");
        retryClick = await guard.refind(s, check);
        if (retryClick) {
          index--;
          continue;
        }
      }
      // A saved sequence has no model to read recovery instructions.
      // It must not report completion if this step could not be verified.
      if (resolveStep && reviewMode() === "never") {
        if (error?.changed)
          throw Error("Could not verify the workflow target.");
        throw error;
      }
      if (localOnly && error?.changed && reviewMode() === "never")
        return movedTargetNote;
      const next = await recoverChange(error, step, {
        localOnly,
        token,
        asked: askNext,
        approved: approved || error?.reviewed === true,
        remaining: index < steps.length - 1,
      });
      if (next === "ask") {
        askNext = true;
        index--;
        continue;
      }
      if (typeof next !== "string") throw error;
      result = [result, next].filter(Boolean).join(" ");
      break;
    }
  }
  return result;
}
// The person pressed Stop or Esc, cancelled a picker, or moved the mouse or
// typed. That always ends the task, even hands-free.
function stoppedByPerson(error) {
  return (
    error?.name === "AbortError" ||
    /^(?:Cancelled|Action cancelled|Save cancelled|File selection cancelled|Paused · You took control)/.test(
      String(error?.message ?? ""),
    )
  );
}
const fixItYourself =
  " Look at the new screenshot, work out what went wrong and fix it another way: the right element, the keyboard, waiting for the page to load, closing a popup in the way, or undoing a wrong step. Then finish the task. Do not ask the user.";
// Hands-free: a step that failed goes back to the model with the reason, so
// it can correct itself instead of the person getting a pause to click.
function failedStep(step, error) {
  const why = String(error?.message || "Unknown error")
    .replace(/^Paused · /, "")
    .slice(0, 200);
  return (
    "The " + step.action + " step did not work: " + why + "." + fixItYourself
  );
}
// The screen moved on between the model's look and the input. Nothing was
// sent, so don't stop the person with a pause. Tell the model what happened;
// it gets a fresh screenshot with the result and looks again. If that keeps
// happening, show the person the current screen and ask once.
const benignRetry =
  /^(?:No matching window|The app limits|The app did not accept|Pointer outside the primary|Unsupported (?:app|shortcut|window)|Invalid (?:scroll|text|position)|Could not find an installed app)/i;
let changedStreak = 0;
async function recoverChange(
  error,
  step,
  { localOnly, token, asked, approved, remaining },
) {
  if (localOnly || token !== epoch || guard.signal.aborted) return null;
  const handsFree = reviewMode() === "never";
  const skipped = remaining ? " Remaining actions were skipped." : "";
  // Hands-free: nothing was sent, so the model looks again and tries
  // another way. The person is never asked to click anything.
  if (handsFree && typeof error?.recover === "string") {
    hub?.notify("step", "Looking at the screen again");
    return error.recover + skipped;
  }
  if (!error?.changed) {
    if (!handsFree || stoppedByPerson(error)) return null;
    const msg = String(error?.message || "");
    if (!benignRetry.test(msg)) console.warn("[stella] step error:", msg);
    hub?.notify(
      "step",
      benignRetry.test(msg)
        ? "Looking at the screen again"
        : "Something went wrong · fixing it",
    );
    return failedStep(step, error) + skipped;
  }
  // Someone who reviews every action, or who approved this one, hears about
  // a change. The retried step shown after an out-of-date look is the
  // exception: it reports back instead of stopping a second time.
  if (reviewMode() === "all" || (approved && !asked)) return null;
  changedStreak++;
  const click = step.action.includes("click") && step.x != null;
  if (!handsFree && click && !asked && changedStreak >= 2) {
    const frame = await media("frame").catch(() => null);
    if (frame && token === epoch && !guard.signal.aborted) {
      await guard.observe(frame);
      hub?.notify("step", "Screen changed · asking with a fresh picture");
      return "ask";
    }
  }
  hub?.notify("step", "Screen changed · looking again");
  const what =
    step.action === "type"
      ? "The active window changed while typing, so typing stopped. Some of the text may already be there."
      : step.action === "press"
        ? "The active window changed, so the key was not sent."
        : missedClick;
  return (
    what +
    (click
      ? " Locate the intended control again in the new screenshot. Use its current label and center. Never guess or reuse stale coordinates. Continue the task only once it is clearly identified."
      : " Look at the new screenshot and continue only if it is still needed.") +
    skipped
  );
}
const handsFree =
  "Hands-free mode: the user has already allowed every action they ask for, including clicks, typing, key presses such as meta+d, closing or minimizing windows, uploads and sends. Never ask for permission or confirmation and never ask whether you should do it: do it right away, without narrating between steps. If a step fails, a click misses, the wrong thing opens, nothing changes or a popup gets in the way, look at the new screenshot, work out what went wrong, undo it if needed (escape, alt+left, closing what opened by mistake) and try another way until the requested task is done. Ask a question only when the request is missing something you cannot see or work out, such as an email address. Stop at once when the user says stop, presses Esc or takes over the mouse or keyboard.";
// Hinglish is shown in Latin letters, even when speech comes back in Devanagari.
const latin = (text) =>
  languageCode(config.language) === "hi-Latn" ? romanize(text) : text;
// The model ChatGPT picked when nobody chose one.
let chosen = "";
function configured() {
  return Boolean(config.provider || availableKey(config, providerEnv));
}
function connect(voiceSession = false) {
  if (waylandOnly) throw Error(tr(localOnlyMessage));
  if (!configured())
    throw Error(
      tr(
        "Choose a connection in Settings and save before sharing your screen.",
      ),
    );
  clearTimeout(idleTimer);
  // A prewarmed text thread cannot accept audio just because the mic was clicked.
  if (
    live &&
    voiceSession &&
    provider() === "chatgpt" &&
    !config.localVoice &&
    !live.hasAudio
  ) {
    live.close();
    live = null;
  }
  if (live) return live;
  const mode = provider();
  const key = apiKey();
  if (slots[mode] && mode !== "custom" && !key)
    throw Error("Check your " + serviceName(mode) + " API key.");
  const Client = {
    chatgpt: Subscription,
    openai: OpenAI,
    google: Google,
    api: Live,
    gemini: Gemini,
    routerlive: Gemini,
    here: LocalVision,
    ollama: LocalVision,
    studio: LocalVision,
    minicpm: MiniCPM,
    openrouter: config.routerAudio ? OpenRouter : OpenRouterText,
    trustedrouter: TrustedRouter,
    vercel: Vercel,
    deepseek: DeepSeek,
    custom: CustomGateway,
  }[mode];
  let settled;
  function prepare() {
    if (!reviewing() && visibility.park()) {
      presence?.setToolTip(voice ? listeningTip() : tr("Opensky · Working"));
      settled = delay(55);
    }
  }
  const brainApiKey =
    providerEnv.GEMINI_BRAIN_API_KEY || providerEnv.GEMINI_API_KEY;
  const brainClient =
    brainApiKey &&
    new Brain(brainApiKey, {
      model: providerEnv.GEMINI_BRAIN_MODEL || "gemini-4-hydrogen",
      effort: providerEnv.GEMINI_BRAIN_EFFORT || DEFAULT_EFFORT,
      onStatus: (text) => {
        if (busy || voice) status(text);
        hub?.notify?.("brain", text);
      },
    });
  function shrinkForBrain(frame) {
    if (!frame || typeof frame !== "string" || !frame.startsWith("data:image/"))
      return frame;
    try {
      let img = nativeImage?.createFromDataURL?.(frame);
      if (!img) return frame;
      const { width, height } = img.getSize();
      if (!width || !height) return frame;
      if (Math.max(width, height) > BRAIN_MAX_EDGE) {
        img = img.resize(
          width >= height
            ? { width: BRAIN_MAX_EDGE }
            : { height: BRAIN_MAX_EDGE },
        );
      }
      return (
        "data:image/jpeg;base64," +
        img.toJPEG(BRAIN_JPEG_QUALITY).toString("base64")
      );
    } catch {
      return frame;
    }
  }
  return (live = new Client(key, {
    prepare,
    front: frontApp,
    voiceSession,
    catalog: mode === "chatgpt" ? rememberModels : undefined,
    tr: trace,
    provider: mode,
    model: modelSettings(config, providerEnv)[mode],
    ...(mode === "google" && providerEnv.GEMINI_BRAIN_EFFORT
      ? { reasoningEffort: providerEnv.GEMINI_BRAIN_EFFORT }
      : {}),
    ...(brainClient
      ? {
          brain: async (req) => {
            const started = performance.now();
            const hints = req.frame
              ? await guard
                  .observe(req.frame, shareControlsDefault(mode, config))
                  .catch(() => "")
              : "";
            try {
              return await brainClient.think({
                ...req,
                frame: shrinkForBrain(req.frame),
                hints,
              });
            } finally {
              live?.typingPause?.(Math.round(performance.now() - started));
            }
          },
        }
      : {}),
    ...(mode === "custom" ? { baseUrl: config.customBaseUrl } : {}),
    ...(mode === "here" ? { server: () => onDevice.start() } : {}),
    speed: config.speed,
    selected: (model) => {
      chosen = model;
      refreshSettings();
    },
    audioEnabled: !!config.routerAudio,
    localVoice: mode === "chatgpt" && !!config.localVoice,
    language: languageCode(config.language),
    preferences: [
      languageInstructions(config.language),
      reviewMode() === "never" && handsFree,
      config.preferences,
    ]
      .filter(Boolean)
      .join("\n"),
    cancel,
    shortcuts,
    workflow: (text) => {
      request = text;
      acted = false;
      return isWorkflow(text) ? runWorkflow(text, true) : undefined;
    },
    observe: (frame, share = true) =>
      guard.observe(frame, share && shareControlsDefault(mode, config)),
    annotate: async (frame) => {
      if (
        !frame ||
        typeof frame !== "string" ||
        !frame.startsWith("data:image/") ||
        !shareControlsDefault(mode, config)
      )
        return frame;
      const boxes = guard.latestMarks(frame);
      if (!boxes.length) return frame;
      try {
        const marked = await media("annotate", { image: frame, marks: boxes });
        return marked && typeof marked === "string" ? marked : frame;
      } catch {
        return frame;
      }
    },
    takeZoom: () => {
      const img = lastZoomImage;
      lastZoomImage = null;
      return img;
    },
    point: (text) => guard.point(text, config.language),
    partial: (text) => ui("partial", latin(text)),
    heard: (text) => {
      if (!voice || reviewing()) return;
      const words = latin(text).slice(-160);
      ui("heard", words);
      hub?.notify("heard", words);
    },
    playAudio: (chunk) => {
      if (voice && config.liveReplies !== false && !reviewing())
        ui("voiceAudio", chunk);
    },
    stopAudio: () => ui("silence"),
    acknowledge: () => {
      if (voice && config.liveReplies !== false) hub?.acknowledge();
    },
    numbers: (text) => {
      const command = numberCommand(text, numbers.active, config.language);
      if (command !== undefined) return navigate(command);
      numbers.clear();
    },
    act: async (steps, localOnly) => {
      const token = epoch;
      try {
        return await act(
          steps,
          !!localOnly && !steps.some((s) => needsReview(s)),
        );
      } catch (error) {
        // Hands-free: a request the desktop couldn't carry out (an unknown
        // app, a bad step) goes back to the model to correct, not to a pause.
        if (
          reviewMode() !== "never" ||
          token !== epoch ||
          guard.signal.aborted ||
          stoppedByPerson(error) ||
          /^Paused · Another action/.test(String(error?.message ?? ""))
        )
          throw error;
        guard.cached = null;
        const msg = String(error?.message || "");
        if (!benignRetry.test(msg)) console.warn("[stella] act error:", msg);
        hub?.notify(
          "step",
          benignRetry.test(msg)
            ? "Looking at the screen again"
            : "Something went wrong · fixing it",
        );
        return (
          "That request did not work: " +
          String(error?.message || "Unknown error")
            .replace(/^Paused · /, "")
            .slice(0, 200) +
          "." +
          fixItYourself
        );
      }
    },
    // After doing something, a few words are enough. An answer stays open.
    done: (message) =>
      message.startsWith("Paused · ")
        ? stop(message)
        : finish(
            latin(tr(message)),
            acted && message.length <= 48 && !/[\n?]/.test(message)
              ? "done"
              : "reply",
          ),
    missed: () => finish(tr("Didn’t catch that. Try again?"), "missed"),
    preview: () => visibility?.restore(),
    error: stop,
    status: (text) => {
      busy = true;
      ui("busy", true);
      watchEscape();
      progress(latin(text));
    },
    frame: async (background = false) => {
      const token = epoch;
      // Keep the sharing indicator and Stop button visible between commands.
      if (background !== true) prepare();
      await settled;
      if (token !== epoch || reviewing()) return "";
      const count = reviewCount();
      const frame =
        (background !== true && guard.takeFrame()) || (await media("frame"));
      return token === epoch && count === reviewCount() && !reviewing()
        ? frame
        : "";
    },
    arm,
  }));
}
ipcMain.handle("settings", settings);
const links = {
  openai: "https://platform.openai.com/api-keys",
  google: "https://aistudio.google.com/apikey",
  openrouter: "https://openrouter.ai/settings/keys",
  vercel:
    "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys&title=AI+Gateway+API+Keys",
  deepseek: "https://platform.deepseek.com/api_keys",
  trustedrouter: "https://trustedrouter.com/console/api-keys",
  voiceGuide:
    "https://github.com/" +
    /github\.com\/([^/]+\/[^/.]+)/.exec(
      require("../package.json").repository.url,
    )[1] +
    "#readme",
};
handle("getKey", (id) => {
  if (Object.hasOwn(links, id)) return shell.openExternal(links[id]);
});
ipcMain.on("resize", (event, width, height) => {
  if (
    !bar ||
    bar.isDestroyed() ||
    event.sender !== bar.webContents ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  )
    return;
  position({ width, height });
});
ipcMain.on("stop", (event, reason) => {
  if (setup?.trial) return setup.failedTrial();
  if (event.sender === bar?.webContents && reason === "microphone")
    return stop("Voice stopped. Check your microphone and try again.");
  stop();
});
ipcMain.on("quit", (event) => {
  if (event.sender === bar?.webContents) app.quit();
});
ipcMain.on("hide", () => {
  stop();
  if (!bar.isDestroyed()) bar.hide();
});
ipcMain.on("audio", (event, bytes) => {
  if (!bar || bar.isDestroyed() || event.sender !== bar.webContents) return;
  if (setup?.trial) return setup.audio(bytes);
  if (!voice) return;
  if (awaitingMic && bytes?.byteLength === (live?.rate || 24000) / 25) {
    awaitingMic = false;
    hub?.notify(
      "voice",
      live?.sessionModel
        ? "Listening with " + live.sessionModel
        : "Listening session started",
    );
  }
  // While a question is open, nothing said reaches the AI.
  if (reviewing()) answer?.audio(bytes);
  else live?.audio(bytes);
});
ipcMain.handle("voice", async (event, automatic = false) => {
  if (event.sender !== bar?.webContents) return;
  // Trying the voice in setup uses the same microphone, and nothing else.
  if (setup?.trial) {
    if (mac) {
      const { trial } = setup;
      const allowed = await requestMicrophone(systemPreferences, null).then(
        () => true,
        () => false,
      );
      if (setup.trial !== trial) return;
      if (!allowed) return setup.failedTrial("microphone");
    }
    return { capture: false, rate: 16000 };
  }
  const requested = epoch;
  try {
    return await startListening(requested, automatic === true);
  } catch (error) {
    if (requested === epoch) stop(error.message);
  }
});
async function startListening(requested, automatic) {
  if (waylandOnly) throw Error(localOnlyMessage);
  if (config.voice === false) return;
  if (!configured()) {
    setup.open("ai");
    return;
  }
  if (!hearsDirectly() && !whisperLanguage(config.language))
    throw Error(
      "Opensky can’t turn this language into text on this computer yet. Type instead, or choose another language.",
    );
  if (mac)
    await requestMicrophone(systemPreferences, null).catch((error) => {
      // Opening at login shouldn't greet anyone with a problem.
      if (automatic) return Promise.reject(Error("Cancelled"));
      throw error;
    });
  if (requested !== epoch) return;
  request = "";
  const client = connect(true);
  if (requested !== epoch) return;
  if (!client.speech?.recognize) numbers.clear();
  if (client.voiceReady) {
    watchEscape();
    busy = true;
    ui("busy", true);
    status(
      hearsDirectly()
        ? tr("Connecting to {service}", { service: serviceName(provider()) })
        : tr("Starting voice…"),
    );
    try {
      await client.voiceReady();
    } catch (error) {
      if (requested !== epoch) return;
      stop();
      if (!(error instanceof WhisperUnavailable)) throw error;
      end("notice", {
        title: tr("Voice couldn’t start"),
        text: tr(error.text, { url: endpoint("whisper") }),
        left: { label: tr("Type instead"), act: "dismiss" },
        right: { label: tr("Try again"), act: "listen" },
      });
      return;
    }
    busy = false;
  }
  if (requested !== epoch) return;
  const target = previous;
  try {
    await release();
  } catch (e) {
    // Stop closes the GNOME session that release() was waiting for.
    if (requested === epoch) throw e;
  }
  if (requested !== epoch) return;
  // Windows can leave the bar focused after blur and SetForegroundWindow.
  // Yield once before listening; a later refocus must still interrupt the turn.
  if (
    process.platform === "win32" &&
    !bar.isDestroyed() &&
    bar.isVisible() &&
    bar.isFocused()
  ) {
    bar.hide();
    if (requested !== epoch || bar.isDestroyed()) return;
    bar.showInactive();
    if (!target || bar.isFocused() || driver.active() !== target) {
      stop("Paused · Click the window you want to use, then try again.");
      return;
    }
  }
  voice = true;
  awaitingMic = true;
  metrics.send("voice_started", provider());
  ui("busy", false);
  presence?.setToolTip(listeningTip());
  watchEscape();
  return { capture: !compositor, rate: client.rate || 24000 };
}
// Prepare the local CLI during typing. No microphone, frames or prompt are sent.
ipcMain.on("warm", () => {
  if (
    waylandOnly ||
    !configured() ||
    provider() !== "chatgpt" ||
    live ||
    busy ||
    voice
  )
    return;
  try {
    const candidate = connect();
    const report = candidate.error;
    candidate.error = (message) => {
      if (busy || voice) report(message);
      else if (live === candidate) {
        live = null;
      }
    };
    idleTimer = setTimeout(() => {
      if (live === candidate) {
        candidate.close();
        live = null;
      }
    }, 90000);
  } catch {
    // Reported when they send the request.
  }
});
function runWorkflow(input, voice, failed) {
  shortcuts.reset();
  numbers.clear();
  return workflow(input, {
    directory: app.getPath("userData"),
    voice,
    guard,
    run: (steps, resolveStep) => {
      // The bar can retain focus on Windows when no other window is open.
      // Pure labels use the same validated path as a direct overlay command.
      // Even one non-label step requires takeover checks from the start.
      if (steps.every((step) => step.action === "label")) return act(steps);
      return runBatch(steps, false, resolveStep);
    },
  }).catch((error) => {
    failed?.();
    return error.message;
  });
}
// Only direct bar submissions can run these commands. Never fall through
// to model requests, numbered controls or the normal desktop driver.
async function waylandCommand(event, input) {
  if (!bar?.isFocused() || event.sender !== bar.webContents) return;
  const step = shortcuts.match(input, config.language);
  if (!["scroll", "copy_region", "open", "label"].includes(step?.action))
    return end("note", tr(localOnlyMessage));
  cancel();
  const token = epoch;
  busy = true;
  ui("busy", true);
  try {
    validate([step]);
    if (step.action === "open" || step.action === "label") {
      bar.hide();
      if (step.action === "open") await openProgram(step.text);
      else mark(step);
    } else {
      if (previous?.error) throw previous.error;
      if (!previous) throw Error("Focus a window before opening Opensky.");
      await wayland.send(step, previous, guard.signal, () => {
        if (!bar.isFocused() || !previous)
          throw Error("Paused · The target changed. Ask again.");
        bar.hide();
      });
    }
    if (token !== epoch) return;
    shortcuts.completed(step);
    finish(tr(step.action === "copy_region" ? "Screenshot copied" : "Done"));
  } catch (e) {
    if (token === epoch) stop(e.message);
  }
}
async function waitInputRelease(token) {
  const origin = screen.getCursorScreenPoint();
  const window = driver.active?.();
  await driver.waitForEnterRelease({
    signal: guard.signal,
    interrupted: () =>
      token !== epoch ||
      bar?.isDestroyed() ||
      bar?.isFocused() ||
      !window ||
      driver.active?.() !== window ||
      movedDuringAction(
        config.pointerMode,
        origin,
        screen.getCursorScreenPoint(),
      ),
  });
}
ipcMain.on("command", (event, input) => {
  if (event.sender !== bar?.webContents || typeof input !== "string") return;
  if (!input.trim()) return;
  if (waylandOnly) return waylandCommand(event, input);
  request = input;
  return submitBar(input).catch((err) => {
    console.error("Command failed", err?.name);
    stop("Command failed. Try again.");
  });
});
async function submitBar(input) {
  if (hub && (await hub.web(input))) return;
  return run(input);
}
// Buttons in the bar only name a step. They never carry a request or approve.
let confirmUpdate;
ipcMain.on("next", (event, act) => {
  if (event.sender !== bar?.webContents || typeof act !== "string") return;
  const answer = confirmUpdate;
  confirmUpdate = null;
  answer?.(act === "update");
  if (waylandOnly) return;
  if (act === "daily:later") return void (updates.later = true);
  if (act === "daily:on" || act === "daily:off") {
    // An old message must not undo a choice made in Settings since.
    if (typeof config.automaticUpdates !== "boolean")
      change("automaticUpdates", act === "daily:on");
    return;
  }
  if (act.startsWith("setup:")) return setup.open(act.slice(6));
  if (act === "listen") return ui("listen");
  if (act !== "retry" && act !== "carry") return;
  // The microphone may still be streaming after a manual pause. Relinquish
  // focus from the Carry on button and listen for a fresh voice instruction.
  if (!request && voice) {
    if (busy || reviewing()) return;
    const token = epoch;
    return release()
      .then(() => {
        if (token !== epoch || !voice || busy) return;
        if (bar.isFocused()) {
          bar.hide();
          bar.showInactive();
        }
        ui("listening");
        ui("partial", "Listening — repeat your request");
      })
      .catch((e) => {
        if (token === epoch) stop(e.message);
      });
  }
  if (!request) return ui("listen");
  const local =
    shortcuts.match(request, config.language) || isWorkflow(request);
  run(
    act === "retry" || local
      ? request
      : "Carry on with this request. Part of it may already be done, so look at the screen first: " +
          request,
  );
});
async function run(input) {
  acted = false;
  changedStreak = 0;
  const command = numberCommand(
    stella.translateCommand(input),
    numbers.active,
    config.language,
  );
  if (command === undefined) numbers.clear();
  const step =
    command === undefined
      ? shortcuts.match(input, config.language)
      : { action: "numbers", command };
  const target = !step && pointTarget(input, config.language);
  const saved = isWorkflow(input);
  // File operations stay local on GNOME. Replay still requests sharing.
  const localWorkflow = driver.gnome && saved && managesWorkflows(input);
  if (!saved && !step && !configured() && !target) {
    ui("draft", input);
    setup.open("ai");
    return;
  }
  if (live) live.interrupt();
  else cancel();
  metrics.send(
    "command_started",
    saved || step || !configured() ? "local" : provider(),
  );
  watchEscape();
  clearTimeout(idleTimer);
  const token = epoch;
  busy = true;
  ui("busy", true);
  try {
    // Only grant a release window to Enter already held at submission.
    // A button submit or a later keypress must use the normal input guard.
    const enterHeld = driver.enterHeld?.();
    // Wayland has no local control map. Don't open GNOME's screen-sharing
    // dialog just to report that a number command has no matching control.
    if (!localWorkflow && (command === undefined || !compositor))
      await release();
    if (token !== epoch) return;
    if (enterHeld) {
      await waitInputRelease(token);
      if (token !== epoch) return;
    }

    if (saved) {
      await delay(35);
      if (token !== epoch) return;
      const { signal } = guard;
      let kind = "done";
      const result = await runWorkflow(input, false, () => (kind = "reply"));
      if (token !== epoch || signal.aborted) return;
      // Taking over pauses a workflow like any other request.
      if (result.startsWith("Paused · ")) stop(result);
      else finish(tr(result), kind);
    } else if (step) {
      if (!["label", "open", "record"].includes(step.action)) await delay(35);
      if (token !== epoch) return;
      const result =
        step.action === "numbers"
          ? await navigate(step.command)
          : await act([step], true);
      if (token === epoch) {
        shortcuts.completed(step);
        const done = tr("Done");
        // Advice about the numbers isn't a success. It goes in the bar.
        const note =
          result === movedTargetNote ||
          (step.action === "numbers" && result && result !== done);
        finish(result || done, note ? "note" : "done");
      }
    } else {
      if (target) {
        arm();
        status(tr("Looking at your screen"));
      }
      if (await guard.point(input, config.language)) {
        if (token === epoch) finish(tr("Marked"));
        return;
      }
      if (token !== epoch) return;
      if (!configured()) {
        finish(tr("Couldn’t find that on your screen."), "reply");
        return;
      }
      const client = connect();
      const request = client.ask(input);
      // Realtime starts its own epoch synchronously inside ask().
      const requestEpoch = epoch;
      await request.catch((e) => {
        if (requestEpoch === epoch) client.fail(e.message);
      });
    }
  } catch (e) {
    if (token === epoch) {
      if (e?.changed && reviewMode() === "never")
        finish(movedTargetNote, "note");
      else stop(e.message);
    }
  }
}
function windowFor(file, options) {
  const win = new BrowserWindow({
    frame: false,
    transparent: true,
    resizable: false,
    hasShadow: false,
    show: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: false,
    },
    ...options,
  });
  win.setAlwaysOnTop(true, "floating");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, file + ".html"));
  return win;
}
function cleanup() {
  numbers.clear();
  guard.reset();
  epoch++;
  disarm();
  stopActiveWatch?.();
  stopActiveWatch = null;
  clearTimeout(idleTimer);
  clearTimeout(escapeTimer);
  clearTimeout(clearMarks);
  updates.schedule(false);
  driver.close?.();
  closeLabelWorker();
  live?.close();
  live = null;
  auth?.close();
  auth = null;
  whisper?.close();
  onDevice?.close();
  setup?.close();
}
if (relaunch) {
  app.relaunch({
    // An AppImage unmounts its own executable when it exits.
    execPath: process.env.APPIMAGE || process.execPath,
    args: [...process.argv.slice(1), "--ozone-platform=x11"],
  });
  app.exit();
} else if (
  !app.requestSingleInstanceLock({ waylandOnly }) ||
  process.argv.includes("--stop")
)
  app.quit();
else
  app.whenReady().then(() => {
    startedAtLogin = login.launchedAtLogin();
    locale = language(app.getPreferredSystemLanguages()[0] || app.getLocale());
    configPath = path.join(app.getPath("userData"), "preferences.json");
    if (driver.gnome) {
      const file = path.join(app.getPath("userData"), "gnome-session");
      driver.portal.token = {
        load: () => {
          try {
            return fs.readFileSync(file, "utf8");
          } catch {
            return null;
          }
        },
        save: (token) => fs.writeFileSync(file, token, { mode: 0o600 }),
      };
      // GNOME has its own stop button. Stop listening too, not just sharing.
      driver.portal.ended = (message) => {
        if (busy || voice) stop(message);
      };
    }
    if (fs.existsSync(configPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (saved && typeof saved === "object")
          config = waylandOnly ? { language: saved.language } : saved;
      } catch {
        console.warn("Could not read preferences. Using defaults.");
      }
    }
    try {
      if (!waylandOnly) metrics.start(config.analytics);
    } catch {
      console.warn("Optional usage analytics unavailable.");
    }
    packagedWhisper();
    useConnectorFolder(path.join(app.getPath("userData"), "connector"));
    // Voice works with every model here. Keep the choice of anyone who made one.
    if (whisper) config = { localVoice: true, ...config };
    if (!waylandOnly)
      config = {
        slow: true,
        ...config,
        onboarded: true,
        reviewMode: config.reviewMode || "never",
      };
    session.defaultSession.setDisplayMediaRequestHandler(
      async (req, callback) => {
        if (waylandOnly || req.frame !== bar.webContents.mainFrame)
          return callback({});
        const token = epoch;
        const selected = driver.gnome && driver.portal.bounds;
        if (driver.gnome && !selected) return callback({});
        try {
          const sources = await desktopCapturer.getSources({
            types: ["screen"],
            thumbnailSize: { width: 0, height: 0 },
          });
          if (token !== epoch) return callback({});
          if (driver.gnome) {
            const source =
              selected === driver.portal.bounds &&
              portalSource(sources, screen.getAllDisplays(), selected);
            return callback(source ? { video: source } : {});
          }
          const video =
            sources.find((s) => s.display_id === String(primary().id)) ||
            (sources.length === 1 ? sources[0] : null);
          callback(video ? { video } : {});
        } catch {
          callback({});
        }
      },
    );
    // GNOME forgets skipTaskbar when a window hides, then announces that it
    // “is ready” each time it returns. A toolbar never gets that notification.
    const type = driver.gnome ? { type: "toolbar" } : {};
    overlay = windowFor("overlay", {
      focusable: false,
      ...type,
      ...primary().bounds,
    });
    overlay.setIgnoreMouseEvents(true);
    bar = windowFor("bar", {
      ...compact,
      ...(mac ? { type: "panel" } : type),
    });
    visibility = new Visibility(bar);
    if (waylandOnly)
      bar.on("blur", () => {
        previous = undefined;
      });
    bar.setBounds(layout.place(primary().workArea, null));
    if (process.platform === "win32")
      stopActiveWatch = watchActiveWindow(bar, () => {
        previous = driver.active();
      });
    if (!waylandOnly) {
      onDevice = new OnDevice({
        programs: packagedPrograms("llama"),
        folder: path.join(app.getPath("userData"), "models"),
        changed: (state) => setup?.send("onDevice", state),
      });
      setup = new Setup({
        permissions: permissionState,
        transcribe: (audio, signal) =>
          transcribe(audio, fetch, signal, languageCode(config.language), tr),
        isScroll: (text) =>
          shortcuts.match(text, config.language)?.action === "scroll",
        stopListening: () => {
          ui("reset");
          bar.hide();
        },
        showBar: show,
        remember,
      });
    }
    const toggle = () => {
      if (!bar.isVisible() && setup?.pressed()) return;
      if (bar.isVisible() && bar.isFocused()) {
        stop();
        bar.hide();
      } else {
        open();
      }
    };
    hotkey = new Hotkey(globalShortcut, toggle);
    // GNOME and the Wayland-only mode set their shortcut in the desktop.
    if (!driver.gnome && !waylandOnly)
      hotkey.start(config.shortcut).then((value) => {
        shortcut = value;
        refreshSettings();
        presence.refresh();
      });
    presence = new Presence({ state: presenceState, choose, open: show, tr });
    applyPresence();
    updates.later = true;
    // macOS activates the app on its first launch. That must not reveal a
    // login start; a later Dock click still opens the bar.
    app.on("activate", (_, visible) => {
      if (setup?.active) return visible ? undefined : setup.returnToWindow();
      if (!startedAtLogin || barReady) open();
    });
    app.on("second-instance", (_, argv, _cwd, data) => {
      if (argv.includes("--stop")) {
        stop();
        if (!bar.isDestroyed()) bar.hide();
      } else if (argv.includes("--settings") && !waylandOnly)
        choose("settings");
      else if (
        !argv.includes(LOGIN_FLAG) &&
        Boolean(data?.waylandOnly) === waylandOnly
      )
        hub ? hub.show() : open();
    });
    function displayChanged() {
      if (bar.isDestroyed()) return;
      if (busy || reviewing() || numbers.active || numberedEpoch === epoch)
        stop(tr("Display changed. Ask again."));
      position();
    }
    screen.on("display-metrics-changed", displayChanged);
    screen.on("display-removed", displayChanged);
    if (waylandOnly) screen.on("display-added", displayChanged);
    // A login launch waits in the tray; the shortcut and tray menu still work.
    bar.once("ready-to-show", () => {
      barReady = true;
      if (startedAtLogin && waylandOnly) return;
      if (!waylandOnly) {
        hub = stella.start({
          hidden: true,
          taskSetting: async (op, value, win) => {
            if (op === "routine" && typeof value === "boolean")
              change("reviewMode", value ? "never" : "all");
            if (op === "forgetFile") taskFiles.current = null;
            if (op === "showFile")
              shell.showItemInFolder(
                await taskFiles.verified(taskFiles.current),
              );
            if (op === "chooseFile") {
              taskFiles.current = null;
              const selection = await dialog.showOpenDialog(win, {
                title: "Choose a file for Stella",
                properties: ["openFile"],
              });
              if (!selection.canceled && !busy && !voice)
                await taskFiles.remember(selection.filePaths[0], guard.signal);
            }
          },
          setAnalytics: (enabled) => metrics.toggle(enabled),
          dictating: () => metrics.send("voice_started", "local"),
          liveReplies: (enabled) => {
            write({ ...config, liveReplies: enabled });
            if (!enabled) ui("silence");
          },
          webCommand: () => metrics.send("command_started", "local"),
          stop,
          scan: () => updates.scan(),
          install: (version) => updates.install(version),
          daily: (enabled) => change("automaticUpdates", enabled),
          state: () => ({
            taskFile:
              taskFiles.current && path.basename(taskFiles.current.file),
            chatAudioModels,
            analyticsEnabled: metrics.enabled,
            analyticsSupported: !linux,
            update: updates.status || { phase: "idle" },
            version: updates.current,
            daily: config.automaticUpdates !== false,
            packaged: app.isPackaged,
            configured: configured(),
            provider: configured() ? provider() : "local",
            model:
              voice && live?.sessionModel
                ? live.sessionModel
                : configured()
                  ? modelSettings(config, providerEnv)[provider()] || chosen
                  : "",
            direct: configured() && hearsDirectly() && config.voice !== false,
            active: !!(busy || voice || reviewing()),
            voice: !!voice,
            startingMic: awaitingMic,
            liveReplies: config.liveReplies !== false,
            review: reviewMode(),
            shortcut: shortcut ? labels(shortcut).join(" + ") : "",
          }),
          panel: async (page) => {
            if (["key", "server"].includes(page)) {
              bar.hide();
              setup.open(page);
              return;
            }
            await show();
            ui("open", page === "ai" && !configured() ? "switch" : page);
          },
          dispatch: async (op, text) => {
            if (op === "voice") {
              if (visibility) visibility.parked = false;
              if (bar && !bar.isDestroyed()) {
                if (bar.isFocused()) bar.blur();
                if (!bar.isVisible()) bar.showInactive();
                ui("prepare");
                ui("listen");
              }
              return;
            }
            await show();
            ui("prepare");
            if (op === "send") {
              request = text;
              await run(text);
            }
          },
        });
        scheduleUpdates();
        if (!startedAtLogin) {
          position(compact);
          visibility.showOnReady(show, voice);
        }
        return;
      }
      if (!waylandOnly && !config.onboarded)
        return setup.open(config.setupStep || "welcome");
      if (process.argv.includes("--settings") && !waylandOnly)
        return choose("settings");
      visibility.showOnReady(show, voice);
    });
    bar.on("closed", () => {
      cleanup();
      app.quit();
    });
  });
app.on("before-quit", () => metrics.end());
app.on("will-quit", () => {
  cleanup();
  globalShortcut.unregisterAll();
});
