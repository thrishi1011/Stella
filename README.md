<div align="center">

<img src="assets/icon.svg" width="96" alt="Stella logo" />

# Stella

**Hands-free voice & vision desktop assistant for Windows and macOS.**

Stella sees your screen, plans multi-step tasks with a deep-reasoning Gemini Brain, and controls apps, browsers, and code editors from a compact top floating bar or **"Hey Stella"** wake command.

<br />

<img src="media/floating-bar.png" width="380" alt="Stella floating command bar" />

<sub>Compact floating bar at the top center on launch · Press <strong>Ctrl + Space</strong> to toggle anywhere</sub>

</div>

---

## Screenshots

| Dashboard (Dark) | Dashboard (Light) |
| --- | --- |
| <img src="media/dashboard-dark.png" alt="Stella dashboard in dark mode" /> | <img src="media/dashboard-light.png" alt="Stella dashboard in light mode" /> |

| Voice & Wake Word | Connections & Desktop Control |
| --- | --- |
| <img src="media/voice.png" alt="Stella voice settings with Hey Stella" /> | <img src="media/connections.png" alt="Stella connections and hands-free controls" /> |

---

## Key Features

- **Top Floating Bar on Launch** — Running `npm start` opens the lightweight **Ask Stella…** pill bar at the top center of your screen without cluttering the desktop. Open the full dashboard anytime from the system tray (**Open dashboard**).
- **Fast Local "Hey Stella" Wake Word (Windows)** — Continuous background listening powered by Windows `System.Speech` (`RecognizeAsync(Multiple)` in `app/wake.ps1`). Automatically selects the best installed English recognizer (`en-US`, `en-IN`, `en-GB`, `en-AU`, `en-CA`, then any `en-*`), accepts `"Hey Stella <anything>"` via wildcard grammar to start AI voice in one breath, logs failures to `userData/wake.log`, and re-arms automatically after voice sessions or **Stop / Esc**. No audio leaves your machine until Stella wakes.
- **Dual-Model Architecture (Live Executor + Deep Brain)** — Pairs a fast live voice/vision session (`GEMINI_API_KEY`) with a separate deep-reasoning planner (`app/brain.js`, `GEMINI_BRAIN_API_KEY`). Complex, multi-step, or coding tasks consult `plan_task` with a 1280 px JPEG snapshot and visible UI coordinates. Defaults to `gemini-4-hydrogen` (`medium` effort) with automatic fallback to `gemini-3.8-flash`, a per-model 429/503 circuit breaker honoring `Retry-After`, zero-fetch fast-fail while rate-limited, and a concise `"Brain busy, continuing without it"` status so tasks never stall.
- **Full Desktop Control** — Opens desktop apps and websites, moves the cursor smoothly to control centers, clicks, types, pastes, scrolls, manages windows, captures screenshots, and attaches files.
- **Reliable High-DPI & Multi-Step Execution** — Handles Windows display scaling (e.g. 125% DPI) cleanly, scans Windows UI Automation controls (`button`, `link`, `tab`, `field`, `listitem`, `treeitem`, `item`, `menuitem`, plus same-process popups), numbers controls on a model-facing copy of the screenshot for `click_id` targeting, waits for the screen to settle before checking results, detects repeated failed attempts, verifies expectations with local OCR (`expect`, `read_screen`, `zoom`), and keeps long tasks coherent with persistent `task_state` and `remember` memory.
- **Stateful Gemini Brain with Safe Timeouts** — Passes task state, attempt history, and previous advice to `plan_task`, enforces a total fallback timeout budget across models, and sends a session heartbeat while the Brain runs so long reasoning calls never drop the live connection.
- **Hands-Free by Default with Instant Interrupt** — Executes your requests immediately without constant approval popups. Press **Esc** or click **Stop** at any time to interrupt, or switch to manual review under **Connections → Approvals**.
- **Multi-Provider Support** — Works with Google Gemini (recommended), OpenAI, OpenRouter, DeepSeek, or any OpenAI-compatible vision server (including local Ollama).
- **Multilingual Commands** — Understands English, Hindi, and Hinglish commands (e.g. *"Open Chrome and search Hugging Face"* or *"Notepad kholo"*).

---

## Quick Start

### Prerequisites

- [Node.js 22.13+](https://nodejs.org/)
- Git
- Windows 10/11 (full "Hey Stella" wake word + UI Automation support) or macOS (Apple silicon)

### Install & Run

```bash
git clone https://github.com/thrishi1011/Stella.git
cd Stella
npm ci
npm start
```

Stella launches directly into the floating bar at the top center of your display. Right-click the Stella tray icon and choose **Open dashboard** to access Voice, Connections, Activity, and Settings.

---

## Configuration (`.env`)

Create a `.env` file in the project root (it is git-ignored and loaded automatically by `app/env.js` without overriding system environment variables):

```env
# Primary API key for Gemini Live / screen control
GEMINI_API_KEY=your_gemini_api_key_here

# Optional: separate Gemini API key for Stella's deep-thinking planning Brain
# Falls back to GEMINI_API_KEY if omitted
GEMINI_BRAIN_API_KEY=your_gemini_brain_api_key_here

# Optional Brain model settings (defaults shown)
GEMINI_BRAIN_MODEL=gemini-4-hydrogen
GEMINI_BRAIN_EFFORT=medium
```

Get a free API key from [Google AI Studio](https://aistudio.google.com/apikey). You can also add or change provider keys securely inside the app under **Connections → Add API key**.

---

## Example Commands

- **Quick apps & media:** *"Open Chrome"*, *"Open YouTube and play lofi music"*, *"Open Calculator"*, *"Notepad kholo"*
- **Coding tasks:** *"Open an online C++ compiler, write a binary search program, and click Run"*
- **Multi-step research:** *"Open Settings, check my PC specs in About, then find the best open-source model I can run locally from Hugging Face"*
- **Window management:** *"Snap Chrome to the left"*, *"Minimize Chrome"*, *"Show desktop"*, *"Take a screenshot"*
- **Local wake phrases (Windows):** *"Hey Stella, open Notepad"*, *"Show numbers"*, *"Scroll down"*, *"Go to sleep"*, *"Stop"*

---

## Project Structure

```text
Stella/
├── app/
│   ├── main.js              # Electron main process, tray, floating bar, IPC, action loop
│   ├── stella.js            # Dashboard window lifecycle, wake listener management, chimes
│   ├── stella.html          # Dashboard UI (Home, Voice, Connections, Activity)
│   ├── bar.html / bar.js    # Top-center floating command bar
│   ├── brain.js             # Gemini deep-reasoning planner (plan_task + model fallback)
│   ├── env.js               # Local .env loader
│   ├── gemini.js            # Gemini Live session & tool execution loop
│   ├── providers.js         # Provider registry and isolated env key mapping
│   ├── input-guard.js       # High-DPI pointer guard & user takeover detection
│   ├── wake.ps1 / wake.json # Continuous Windows System.Speech wake listener
│   └── controls/windows.js  # Windows UI Automation element probing & actions
├── assets/                  # App icons and tray artwork
├── media/                   # Fresh Stella UI screenshots used in this README
├── scripts/                 # Start, build, packaging, and check scripts
└── test/                    # Automated Node test suite
```

---

## Development & Tests

```bash
npm start                      # Launch Stella (top floating bar)
npm test                       # Run the Node.js test suite
npm run check:wake             # Diagnose Windows speech recognizers & wake word
npx electron-builder --win     # Build Windows installer & portable zip into dist/
npx electron-builder --mac     # Build macOS DMG/zip (must run on macOS)
```

---

## Privacy & Safety

- **Secrets stay local.** `.env` is ignored by Git, and keys entered through the UI are stored with OS-level secure storage.
- **Local wake detection.** On Windows, `"Hey Stella"` is recognized locally by `System.Speech`. No microphone audio is sent to the cloud until Stella wakes.
- **Explicit screen sharing & control names.** Screenshots and voice are sent only to your configured AI provider while a session is active. Control names, roles, and positions are shared **by default** for standard providers (never typed text; secret-like names are dropped) so Stella can target controls accurately with `click_id`; turn off **Share button names** in Settings anytime. Custom API base URLs remain opt-in, and `minicpm` never shares control names. Close sensitive windows before starting a task.
- **Instant override.** Hands-free mode executes actions immediately without confirmation dialogs. Keep your screen in view, press **Esc** to stop, or enable approvals in **Connections → Approvals**.
- **Optional analytics.** Disabled by default and never includes commands, screenshots, audio, keys, or model outputs.

---

<div align="center">

<sub>Released under the [MIT License](LICENSE).</sub>

</div>
