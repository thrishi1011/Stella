const $ = (id) => document.getElementById(id),
  all = (q) => document.querySelectorAll(q);
const icons = {
  home: "M3 10 12 3 21 10V21H15V14H9V21H3Z",
  mic: "M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0ZM5 10a7 7 0 0 0 14 0M12 17v4",
  link: "M9 14l6-6M7 10l-2 2a5 5 0 0 0 7 7l2-2M10 7l2-2a5 5 0 0 1 7 7l-2 2",
  clock: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M12 7v5l4 2",
  float: "M2 5h20v14H2ZM11 11h8v5h-8Z",
  settings:
    "M3 7h4m4 0h10M3 17h10m4 0h4M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M13 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
  arrow: "M12 20V4M5 11l7-7 7 7",
};
for (const i of all("[data-icon]"))
  i.innerHTML =
    '<svg viewBox="0 0 24 24"><path d="' + icons[i.dataset.icon] + '"/></svg>';
for (let i = 0; i < 5; i++) $("wave").append(document.createElement("b"));
let modeChosen = false;
let current = {},
  toastTimer,
  lab = false,
  dictating = false;
function tab(id) {
  for (const s of all("section")) s.hidden = s.id !== id;
  for (const b of all("nav button"))
    b.classList.toggle("selected", b.dataset.tab === id);
}
function toast(msg) {
  $("toast").hidden = false;
  $("toast").textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 4500);
}
function mode() {
  const live = $("mode").value === "live";
  $("modeInfo").textContent = live
    ? "Say “Hey Stella, open Chrome” for a shortcut. For AI, say “Hey Stella” and wait for Listening. Your provider can receive audio and primary screen images. Charges may apply."
    : "Only the listed commands run. No cloud audio. After 30 seconds of silence, say Hey Stella again.";
}
function paintUpdate(d) {
  const { phase, version, percent } = d.update || {};
  const button = $("upgrade");
  const labels = {
    checking: "Checking…",
    available: "Install & restart",
    downloading: "Downloading " + percent + "%",
    installing: "Restarting…",
    waiting: "Restart to update",
    manual: "View release ↗",
    retry: "Retry install",
    offline: "Retry check",
  };
  const label = labels[phase] || "Check for updates";
  const downloading = phase === "downloading";
  const box = $("updates");
  box.dataset.phase = phase || "idle";
  button.setAttribute("aria-label", label);
  button.disabled = ["checking", "downloading", "installing"].includes(phase);
  button.classList.toggle("new", !!version && !button.disabled);
  const titles = {
    current: "Up to date",
    offline: "Could not connect",
    retry: "Update failed",
    waiting: "Ready to restart",
    available: "Update available",
    manual: "Manual update",
    checking: "Checking for updates…",
    installing: "Restarting Stella…",
    downloading: "Downloading update",
  };
  const hints = {
    available: "Click to install and restart Stella.",
    current: "Click to check again.",
    waiting: "End your session, then click to restart.",
    downloading:
      "Stella will restart after the download unless a session is active.",
    offline: "Check your connection and click to retry.",
    retry: "Click to retry the installation.",
    manual: "Click to open the release page.",
  };
  $("release").textContent = titles[phase] || label;
  $("updatePercent").textContent = downloading ? percent + "%" : "";
  $("updateBar").hidden = !downloading;
  $("updateBar").value = percent || 0;
  $("updateHint").textContent =
    "Stella " +
    (version || d.version) +
    (hints[phase] ? " · " + hints[phase] : "");
  $("daily").checked = d.daily && d.packaged;
  $("daily").parentElement.hidden = !d.packaged;
}
$("upgrade").onclick = () => {
  const version = current?.update?.version;
  return version ? action("install", version) : action("scan");
};
$("daily").onchange = () => action("daily", $("daily").checked);
function paint(d) {
  paintUpdate(d);
  $("routine").checked = d.review === "never";
  $("routine").disabled = !!d.active;
  $("chooseFile").disabled = !!d.active;
  $("forgetFile").disabled = !!d.active;
  $("showFile").disabled = !!d.active;
  $("showFile").hidden = $("forgetFile").hidden = !d.taskFile;
  $("taskFile").textContent =
    d.taskFile ||
    "Saved screenshots and chosen files appear here until you clear them or quit.";
  $("routineInfo").textContent =
    d.review === "never"
      ? "Hands-free is on. Stella never asks for approval and fixes its own mistakes. Press Esc to stop."
      : "Stella asks before some actions. Turn on hands-free to let it do everything you ask.";
  $("analyticsCard").hidden = !d.analyticsSupported;
  $("analytics").checked = !!d.analyticsEnabled;
  current = d;
  const names = {
    gemini: "Gemini Live",
    api: "OpenAI Realtime",
    openai: "OpenAI",
    chatgpt: "ChatGPT via Codex",
    google: "Google Gemini",
    routerlive: "Gemini via OpenRouter",
    custom: "Custom endpoint",
    local: "Local commands",
  };
  $("model").textContent = $("provider").textContent =
    names[d.provider] || d.provider;
  $("detail").textContent = d.configured
    ? (d.model || "Default model") +
      " · " +
      (d.direct
        ? "Direct voice available"
        : "Text and screenshots · Local dictation")
    : "No API key required for built-in commands.";
  $("hotkey").textContent = d.shortcut || "Use the sidebar";
  $("review").textContent =
    "Approvals: " +
    ({
      all: "Clicks & keys",
      clicks: "Clicks",
      never: "Never (hands-free)",
      matters: "Sensitive actions",
    }[d.review] || "Settings");
  $("hands").hidden = d.review !== "never";
  // Hey Stella and local dictation use Windows speech; the Freefall test needs
  // the developer's Python environment.
  for (const el of all("[data-windows]")) el.hidden = d.windows === false;
  $("demo").hidden = !d.lab;
  if (typeof d.sound === "boolean") $("sound").checked = d.sound;
  // With a live voice model, Hey Stella should start the AI by default.
  if (
    !modeChosen &&
    d.direct &&
    $("mode").value !== "live" &&
    d.wake === "off"
  ) {
    $("mode").value = "live";
    mode();
  }
  for (const b of all("[data-theme]"))
    b.classList.toggle("selected", d.theme === b.dataset.theme);
  if (d.kind === "lab") lab = true;
  if (d.kind === "dictating") dictating = true;
  if (["stop", "error", "done", "dictated"].includes(d.kind)) {
    lab = false;
    dictating = false;
  }
  const wakeActive = ["armed", "standby", "awake", "starting"].includes(d.wake),
    listening = d.voice || dictating || d.wake === "awake";
  const wakeLabel =
    d.wake === "armed" || d.wake === "standby" || d.wake === "awake"
      ? "Hey Stella: ready" + (d.wakeRecognizer ? ` (${d.wakeRecognizer})` : "")
      : d.wake === "starting"
        ? "Hey Stella: starting"
        : d.wake === "error"
          ? "Hey Stella: error: " + (d.wakeError || "unavailable")
          : d.wakePref === "off"
            ? "Hey Stella is off. Turn it on."
            : "Hey Stella: off";
  if ($("wakeStatus")) $("wakeStatus").textContent = wakeLabel;
  $("privacy").textContent = d.startingMic
    ? "Mic starting"
    : listening
      ? "Mic on · Listening"
      : wakeActive
        ? d.wake === "starting"
          ? "Hey Stella · starting"
          : "Hey Stella · ready"
        : d.wake === "error"
          ? "Hey Stella · error"
          : "Mic off";
  $("privacy").classList.toggle("on", wakeActive || listening);
  $("state").textContent = d.startingMic
    ? "Starting voice…"
    : lab
      ? "Testing Freefall"
      : listening
        ? "Listening…"
        : d.active
          ? "Working…"
          : wakeActive
            ? d.wake === "starting"
              ? "Starting “Hey Stella”…"
              : "Say “Hey Stella”"
            : "What can I do for you?";
  $("hint").textContent = d.startingMic
    ? "Wait for Listening before speaking."
    : lab
      ? "Scripted offline session"
      : d.voice
        ? "Voice and screen sharing active"
        : dictating
          ? "Speak one English command."
          : d.wake === "awake"
            ? "Try “open calculator” or “scroll down”."
            : d.wake === "error"
              ? d.wakeError || "Check microphone and Windows speech."
              : wakeActive
                ? d.wake === "armed"
                  ? "Wake to start AI voice and screen sharing."
                  : "Follow up within 30 seconds without repeating Hey Stella."
                : d.wakePref === "off" && d.windows
                  ? "Hey Stella is off. Turn it on."
                  : "Type a command or use the microphone.";
  const wake = wakeActive;
  $("wave").classList.toggle("active", !!(listening || d.active || lab));
  const micModel =
    d.provider === "chatgpt" &&
    d.direct &&
    (d.chatAudioModels?.includes(d.model) ? d.model : d.chatAudioModels?.[0]);
  $("mic").title = micModel
    ? "Start voice and share screen with " + micModel
    : d.direct
      ? "Start AI voice and share screen"
      : "Dictate one English command";
  if (micModel && micModel !== d.model)
    $("detail").textContent = "Text: " + d.model + " · Voice: " + micModel;
  for (const b of all("[data-start]"))
    b.textContent = wake ? "Turn off Hey Stella" : "Enable “Hey Stella”";
  if ($("testWake")) {
    $("testWake").onclick = async () => {
      const btn = $("testWake");
      const out = $("wakeReport");
      btn.disabled = true;
      out.hidden = false;
      out.textContent = "Testing microphone and speech recognizer…";
      try {
        const res = await pilot.send("test-wake");
        out.textContent = typeof res === "string" ? res : "Done.";
      } catch {
        out.textContent = "Could not run wake test.";
      } finally {
        btn.disabled = false;
      }
    };
  }
  $("mode").disabled = wake;
  $("liveReplies").checked = d.liveReplies !== false;
  if (d.kind === "heard") {
    $("hint").textContent = "Heard · " + d.text;
    return;
  }
  if (d.kind === "dictating" && d.text.startsWith("Say your"))
    $("hint").textContent = d.text;
  if (d.text) {
    const row = document.createElement("div"),
      time = document.createElement("time");
    row.textContent = d.text;
    row.className = d.kind;
    time.textContent = new Date().toLocaleTimeString("en-GB");
    row.append(time);
    $("feed").prepend(row);
    if ($("feed").children.length > 60) $("feed").lastChild.remove();
    $("latest").textContent = d.text + "  ›";
    if (d.kind === "error" || d.text.startsWith("Try open")) toast(d.text);
  }
}
async function action(op, data) {
  try {
    const d = await pilot.send(op, data);
    if (typeof d === "string") {
      toast(d);
      return false;
    }
    if (d) paint(d);
    return true;
  } catch {
    toast("Could not complete that action. Check Settings.");
    return false;
  }
}
pilot.watch(paint);
$("routine").onchange = async () => {
  await action("routine", $("routine").checked);
  await action("state");
};
for (const id of ["chooseFile", "showFile", "forgetFile"])
  $(id).onclick = () => action(id);
$("analytics").onchange = async () => {
  const box = $("analytics");
  box.disabled = true;
  try {
    if (!(await action("analytics", box.checked))) await action("state");
  } finally {
    box.checked = !!current.analyticsEnabled;
    box.disabled = false;
  }
};
pilot.transcript((s) => {
  tab("home");
  $("prompt").value = s;
  $("prompt").focus();
});
for (const b of all("[data-tab]")) b.onclick = () => tab(b.dataset.tab);
for (const b of all("[data-op]")) b.onclick = () => action(b.dataset.op);
for (const b of all("[data-theme]"))
  b.onclick = () => action("theme", b.dataset.theme);
for (const b of all("[data-text]"))
  b.onclick = () => {
    $("prompt").value = b.dataset.text;
    $("prompt").focus();
  };
const dialog = document.querySelector("dialog");
for (const b of all("[data-start]"))
  b.onclick = () => {
    if (["armed", "standby", "awake", "starting"].includes(current.wake))
      return action("wake", "off");
    if ($("mode").value === "live" && !current.direct) {
      toast("Select a direct voice model first.");
      tab("models");
      return;
    }
    $("consent").textContent =
      $("mode").value === "live"
        ? "Windows listens locally. Hey Stella followed by a listed shortcut runs it automatically. Nearby voices can trigger actions. Hey Stella alone starts sharing microphone audio and the primary display with your AI provider. Usage may cost money."
        : "Your mic stays on locally until Stop. After “Hey Stella”, recognized app and navigation commands run automatically. Nearby voices can trigger actions. Say “go to sleep” for standby.";
    dialog.showModal();
  };
$("cancel").onclick = () => dialog.close();
$("allow").onclick = () => {
  dialog.close();
  tab("home");
  action("wake", $("mode").value);
};
$("mode").onchange = () => {
  modeChosen = true;
  mode();
};
$("sound").onchange = () => action("sound", $("sound").checked);
mode();
$("speak").onchange = () => action("speak", $("speak").checked);
$("liveReplies").onchange = () =>
  action("liveReplies", $("liveReplies").checked);
$("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText("http://localhost:11434/v1");
    toast("Copied http://localhost:11434/v1");
  } catch {
    toast("http://localhost:11434/v1");
  }
};
$("clear").onclick = () => {
  $("feed").replaceChildren();
  $("latest").textContent = "View activity";
};
document.querySelector("form").onsubmit = async (e) => {
  e.preventDefault();
  const v = $("prompt").value;
  if (v.trim() && (await action("send", v)) && $("prompt").value === v)
    $("prompt").value = "";
};
document.onkeydown = (e) => {
  if (e.key === "Escape" && !dialog.open) action("stop");
};
action("state");
