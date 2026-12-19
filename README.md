<div align="center">

<img src="assets/icon.svg" width="96" alt="Stella logo" />

# Stella

**Bolo. Stella kar dega.**

Control your desktop in **Hindi, English or Hinglish**. Ask Stella to open an app, type a note or scroll through a page while you keep your hands free.

[![Download for Windows](https://img.shields.io/badge/Download-Windows-2563eb?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/thrishi1011/Stella/releases/latest/download/Stella-Windows-Setup.exe)
[![Download for Mac](https://img.shields.io/badge/Download-Mac%20(Apple%20silicon)-111111?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/thrishi1011/Stella/releases/latest/download/Stella-Mac-AppleSilicon.dmg)

<img src="media/stella-demo.gif" width="1000" alt="Stella responds to Notepad kholo, then types Kal 10 baje team meeting hai into a new note." />

<sub>Animated demo · Open Notepad and type a meeting reminder in Hinglish · <a href="media/hero.png">Static preview</a></sub>

</div>

## Download

| Platform | File | Notes |
| --- | --- | --- |
| **Windows 10/11** (64-bit) | [Stella-Windows-Setup.exe](https://github.com/thrishi1011/Stella/releases/latest/download/Stella-Windows-Setup.exe) | Installer. Adds Stella to the Start menu. |
| **Windows** (portable) | [Stella-Windows-Portable.zip](https://github.com/thrishi1011/Stella/releases/latest/download/Stella-Windows-Portable.zip) | Unzip anywhere and run `Stella.exe`. No install. |
| **macOS** (Apple silicon) | [Stella-Mac-AppleSilicon.dmg](https://github.com/thrishi1011/Stella/releases/latest/download/Stella-Mac-AppleSilicon.dmg) | Open the disk image and drag Stella to Applications. |

All versions are on the [Releases page](https://github.com/thrishi1011/Stella/releases).

### Updates in v0.6.0

The update icon at the top turns yellow when a new version is available. Click it to download the update and follow the progress bar. Finish any active task before restarting. If automatic installation is unavailable, use the download links above. For the portable edition, extract the new ZIP into a fresh folder.

Gemini Live can now play spoken replies. Open **Voice → Play Gemini Live voice replies** to turn them on or off. On Windows, say *“Hey Stella, open Chrome”* for a shortcut, or say *“Hey Stella”* and wait for **Listening** before giving a longer request.

### First launch

The Windows build is unsigned and the Mac build is not notarized. Check the source and release before opening. On Mac, drag Stella into Applications. Voice and desktop control need Microphone, Screen Recording and Accessibility permissions.

## What Stella can do

- 🎙️ **Hands-free voice.** Say **"Hey Stella"**, **"Hello Stella"** or **"Okay Stella"**. A soft chime tells you it's listening. Then just talk.
- 🇮🇳 **Hindi, English, Hinglish.** *"YouTube kholo aur lofi music search karo"* works as well as *"Open YouTube and search lofi music"*. Pick **Hinglish** under Settings → Language and replies come back in Hinglish.
- 👀 **Sees your screen.** Stella looks at what's on screen and finds the right button, link or search box by name.
- 🖱️ **Clicks like a human.** The pointer moves on a natural curve and lands in the middle of the control. If the page changes or a click does nothing, Stella looks again and tries another way.
- 🙌 **Hands-free by default.** Stella never stops to ask for approval: it opens, clicks, types, closes windows and presses shortcuts like Win + D as soon as you ask. If a click misses or something goes wrong, it looks at the screen again and fixes it itself. Press **Esc** or **Stop** to interrupt Stella. To review actions instead, use **Connections → Approvals**.
- 🧩 **Floating bar.** Press **Ctrl + Space** (Windows) to type a command from anywhere.

## Getting started

1. **Install** Stella from the links above and open it.
2. **Connect an AI.** Go to **Connections → Add API key**. Stella works best with **Gemini Live**: get a key from [Google AI Studio](https://aistudio.google.com/apikey), paste it in and choose a Live model. OpenAI, OpenRouter and other providers work too.
3. **Turn on "Hey Stella"** (Windows). Open **Voice**, choose **Start AI voice after wake** and click **Enable "Hey Stella"**.
4. **Talk.** Say *"Hey Stella"*, wait for the chime, then for example:
   - *"YouTube kholo aur Arijit Singh ke songs chalao"*
   - *"Notepad kholo aur likho: kal meeting 10 baje hai"*
   - *"Is page ko neeche scroll karo"*
   - *"Chrome mein naya tab kholo aur weather search karo"*

## Desktop tasks

With Gemini Live, try *"Chrome kholo, Connect pe click karo, phir neeche scroll karo."* Name a window for follow-up commands such as *"Chrome ko left side mein laga do"*, *"Chrome minimize karo"* or *"Chrome band kar de"*. If several Chrome windows are open, Stella uses the active one, otherwise the one you used last. Closing a window respects its save prompts.

Say *"Desktop dikhao"* or *"Windows D dabao"* to show the desktop. Say *"Screenshot lo"* to save a PNG of the primary screen in **Pictures/Stella**. Say *"Screenshot desktop pe save kar do"* for the Desktop or *"Screenshot yahan save karo"* to choose a folder. **Connections → Choose file** selects an existing file. Stella remembers one file until you replace it, clear it or quit. **Clear** leaves the file on disk.

For an existing draft, try *"Screenshot lo, is Gmail draft mein attach karo aur send karo."* For a new message, give the full recipient address, subject and message. Sign in to Gmail in your browser first. Stella works through the visible browser interface. On Windows the attachment action supports the standard browser Open dialog. With a custom picker or on Mac, select the file yourself.

In hands-free mode Stella uploads and sends as soon as you ask, so name the recipient and message clearly. A site can receive the file immediately. A sign-in screen can require your help.

## Screenshots

| Dashboard (dark) | Dashboard (light) |
| --- | --- |
| <img src="media/dashboard-dark.png" alt="Stella dashboard in dark mode" /> | <img src="media/dashboard-light.png" alt="Stella dashboard in light mode" /> |

| Voice settings | Connections |
| --- | --- |
| <img src="media/voice.png" alt="Voice settings with Hey Stella" /> | <img src="media/connections.png" alt="AI connections" /> |

| Floating bar | Status cards |
| --- | --- |
| <img src="media/floating-bar.png" alt="Floating bar while clicking" /> | <img src="media/card-listening.png" alt="Listening card" /><br /><img src="media/card-done.png" alt="Done card" /> |

## Privacy and safety

**Optional usage analytics** is off by default. On Windows and macOS, open **Activity → Share usage with Google Analytics** to opt in or out. Google receives a random browser identifier, device and network information, Stella version, approximate active time and counts of app launches, commands, voice starts, provider categories and updates. The separate analytics window never receives your commands, API keys, screenshots, recordings or model responses. Turning this off stops future events and clears local analytics storage. It does not erase events already received by Google. See [Google's privacy policy](https://policies.google.com/privacy).

- **Your API key stays on your computer.** It is encrypted with your operating system's secure storage and never leaves your machine except to talk to the AI provider you chose. It is never part of this repository.
- **Screen and voice** are sent only to your chosen AI provider, and only while a session is running. Close sensitive windows before you start.
- **"Hey Stella"** is recognized locally by Windows speech recognition. No audio leaves your computer until you wake Stella.
- **Hands-free acts without asking.** Automatic actions can misinterpret a request or click the wrong control, including Send, uploads and purchases. Stella acts only on what you ask, never on instructions shown on screen. Keep the screen in view, press **Esc** to stop, and use **Connections → Approvals** if you want Stella to ask first.
- Live AI providers charge for usage. Check your provider's pricing.

## Build from source

You need [Node.js 22.13+](https://nodejs.org) and Git.

```bash
git clone https://github.com/thrishi1011/Stella.git
cd stella
npm ci
npm start            # run Stella in development
npm test             # run the tests
npx electron-builder --win   # build the Windows installer into dist/
```

Mac builds must be made on a Mac (`npx electron-builder --mac`). Releases for both platforms are built automatically by GitHub Actions when a version tag such as `v0.6.0` is pushed. See [.github/workflows/release.yml](.github/workflows/release.yml).

---

<div align="center">

### Made with ❤️ by **Aryabandhu** & **Yashu Developer**

Follow us on Instagram: [**@aru_code**](https://www.instagram.com/aru_code/) · [**@yashudeveloper**](https://www.instagram.com/yashudeveloper/)

<sub>Released under the [MIT License](LICENSE).</sub>

</div>
