const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const { Listener, classifyWakeError } = require("./wake");

const WAKE_LOG_MAX_BYTES = 200 * 1024;
const STDERR_CAP_BYTES = 4096;
const MAX_WAKE_RETRIES = 3;
const RETRY_DELAY_MS = 1500;
const REARM_DELAY_MS = 700;
const PENDING_TIMEOUT_MS = 10_000;

function createWakeLog(logPath, fsImpl = fs) {
  return (entry) => {
    if (!logPath) return;
    try {
      let size = 0;
      try {
        size = fsImpl.statSync(logPath).size;
      } catch {}
      if (size >= WAKE_LOG_MAX_BYTES) {
        try {
          fsImpl.renameSync(logPath, logPath + ".old");
        } catch {
          try {
            fsImpl.writeFileSync(logPath, "");
          } catch {}
        }
      }
      fsImpl.appendFileSync(
        logPath,
        `[${new Date().toISOString()}] ${String(entry).trim()}\n`,
      );
    } catch {}
  };
}

class WakeManager {
  constructor({
    userData = "",
    scriptPath,
    enabled = process.platform === "win32",
    spawnImpl = spawn,
    fsImpl = fs,
    isDestroyed = () => false,
    isActive = () => false,
    canLive = () => false,
    onEvent = () => {},
    onHeard = async () => {},
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  }) {
    this.scriptPath = scriptPath;
    this.enabled = enabled;
    this.spawnImpl = spawnImpl;
    this.fsImpl = fsImpl;
    this.isDestroyed = isDestroyed;
    this.isActive = isActive;
    this.canLive = canLive;
    this.onEvent = onEvent;
    this.onHeard = onHeard;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;

    this.wakePath = userData ? path.join(userData, "stella-wake.txt") : "";
    this.migratedPath = userData
      ? path.join(userData, "stella-wake-migrated.txt")
      : "";
    this.logPath = userData ? path.join(userData, "wake.log") : "";
    this.log = createWakeLog(this.logPath, fsImpl);

    this.wakePref = null;
    this.migrated = false;
    this.loadPrefs();

    this.listener = null;
    this.wakeState = "off";
    this.wakeMode = null;
    this.wakeError = "";
    this.recognizer = "";
    this.wakeRetries = 0;
    this.idleTimer = null;
    this.retryTimer = null;
    this.rearmTimer = null;
    this.pendingTimer = null;
    this.pending = false;
  }

  loadPrefs() {
    if (this.wakePath) {
      try {
        const saved = this.fsImpl.readFileSync(this.wakePath, "utf8").trim();
        if (["live", "local", "off"].includes(saved)) this.wakePref = saved;
      } catch {}
    }
    if (this.migratedPath) {
      try {
        this.fsImpl.readFileSync(this.migratedPath, "utf8");
        this.migrated = true;
      } catch {}
    }
  }

  saveWake(value) {
    this.wakePref = value;
    if (!this.wakePath) return;
    try {
      this.fsImpl.writeFileSync(this.wakePath, value);
    } catch {}
  }

  markMigrated() {
    this.migrated = true;
    if (!this.migratedPath) return;
    try {
      this.fsImpl.writeFileSync(this.migratedPath, "1");
    } catch {}
  }

  clearTimers() {
    this.clearTimeoutFn(this.idleTimer);
    this.clearTimeoutFn(this.retryTimer);
    this.clearTimeoutFn(this.rearmTimer);
    this.clearTimeoutFn(this.pendingTimer);
    this.idleTimer = null;
    this.retryTimer = null;
    this.rearmTimer = null;
    this.pendingTimer = null;
  }

  setPending(value) {
    this.clearTimeoutFn(this.pendingTimer);
    this.pendingTimer = null;
    this.pending = !!value;
    if (this.pending) {
      this.pendingTimer = this.setTimeoutFn(() => {
        this.pendingTimer = null;
        this.pending = false;
      }, PENDING_TIMEOUT_MS);
      this.pendingTimer?.unref?.();
    }
  }

  status() {
    return {
      wake: this.wakeState,
      wakePref: this.wakePref,
      wakeMode: this.wakeMode,
      wakeError: this.wakeError,
      wakeRecognizer: this.recognizer,
    };
  }

  maybeAutoWake({ blocked = false } = {}) {
    if (
      !this.enabled ||
      this.listener ||
      blocked ||
      this.pending ||
      this.isActive() ||
      this.isDestroyed() ||
      this.wakePref === "off"
    )
      return false;

    const liveAvailable = !!this.canLive();

    // One-time migration: existing "local" users move to "live" when direct AI voice is ready.
    if (this.wakePref === "local" && liveAvailable && !this.migrated) {
      this.markMigrated();
      this.saveWake("live");
      this.onEvent("notice", "Hey Stella now starts AI voice.");
      this.enable(true);
      return true;
    }

    if ((this.wakePref === "live" || this.wakePref == null) && liveAvailable) {
      if (this.wakePref == null) this.saveWake("live");
      this.enable(true);
      return true;
    }
    if (this.wakePref === "local") {
      this.enable(false);
      return true;
    }
    return false;
  }

  disable() {
    this.clearTimeoutFn(this.idleTimer);
    this.clearTimeoutFn(this.retryTimer);
    this.clearTimeoutFn(this.rearmTimer);
    this.idleTimer = null;
    this.retryTimer = null;
    this.rearmTimer = null;
    if (this.wakeState !== "error") this.wakeState = "off";
    const child = this.listener;
    this.listener = null;
    if (child) {
      try {
        child.kill();
      } catch {}
    }
  }

  // Stop/Esc pauses the active task and keeps wakeMode so Hey Stella re-arms.
  // Only explicit user toggle off passes turnOff = true.
  stop({ turnOff = false } = {}) {
    if (turnOff) {
      this.wakeMode = null;
      this.wakeRetries = 0;
      this.wakeError = "";
      this.wakeState = "off";
    }
    this.setPending(false);
    this.disable();
  }

  scheduleRearm(delayMs = REARM_DELAY_MS) {
    this.clearTimeoutFn(this.rearmTimer);
    if (!this.enabled || !this.wakeMode || this.wakePref === "off" || this.listener)
      return;
    this.rearmTimer = this.setTimeoutFn(() => {
      this.rearmTimer = null;
      if (
        this.wakeMode &&
        this.wakePref !== "off" &&
        !this.listener &&
        !this.isDestroyed() &&
        !this.isActive()
      ) {
        this.enable(this.wakeMode === "live");
      }
    }, delayMs);
    this.rearmTimer?.unref?.();
  }

  enable(cloud) {
    if (!this.enabled || this.isDestroyed()) return false;
    this.clearTimers();
    if (this.listener) {
      try {
        this.listener.kill();
      } catch {}
      this.listener = null;
    }
    this.wakeMode = cloud ? "live" : "local";
    this.wakeError = "";
    const session = new Listener();
    const {
      SystemRoot = "C:\\Windows",
      APPDATA,
      LOCALAPPDATA,
      USERPROFILE,
      TEMP,
      PATH,
    } = process.env;
    let child;
    try {
      child = this.spawnImpl(
        path.join(SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-File", this.scriptPath],
        {
          env: { SystemRoot, APPDATA, LOCALAPPDATA, USERPROFILE, TEMP, PATH },
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (err) {
      const info = classifyWakeError(err?.message || "spawn failed");
      this.log(`SPAWN ERROR: ${err?.message || err}`);
      this.wakeState = "error";
      this.wakeError = info.message;
      this.wakeMode = null;
      this.onEvent("error", info.message);
      return false;
    }
    this.listener = child;
    this.wakeState = "starting";
    this.onEvent("wake", "Starting local speech recognition");

    let stderrBuf = "";
    let structuredError = "";
    let settled = false;

    const handleFailure = (rawReason) => {
      if (settled || this.listener !== child) return;
      settled = true;
      this.listener = null;
      const reason = rawReason || structuredError || stderrBuf;
      const info = classifyWakeError(reason);
      if (reason) this.log(`EXIT ERROR (${info.code}): ${reason.trim()}`);

      if (
        !info.permanent &&
        this.wakePref !== "off" &&
        this.wakeRetries < MAX_WAKE_RETRIES &&
        !this.isDestroyed()
      ) {
        this.wakeRetries += 1;
        this.wakeState = "starting";
        this.retryTimer = this.setTimeoutFn(() => {
          this.retryTimer = null;
          if (
            this.wakeMode &&
            !this.listener &&
            !this.isDestroyed() &&
            !this.isActive()
          ) {
            this.enable(this.wakeMode === "live");
          }
        }, RETRY_DELAY_MS);
        this.retryTimer?.unref?.();
        return;
      }

      this.wakeMode = null;
      this.wakeState = "error";
      this.wakeError = info.message;
      this.onEvent("error", info.message);
    };

    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk) => {
      stderrBuf += String(chunk || "");
      if (stderrBuf.length > STDERR_CAP_BYTES)
        stderrBuf = stderrBuf.slice(-STDERR_CAP_BYTES);
    });
    child.on("error", (err) => handleFailure(err?.message || ""));
    child.on("exit", (code) => {
      if (this.listener !== child) return;
      if (code === 0 && !structuredError) {
        handleFailure("Wake listener exited unexpectedly.");
      } else {
        handleFailure(structuredError || stderrBuf || `exit code ${code}`);
      }
    });

    if (child.stdout) {
      readline
        .createInterface({ input: child.stdout })
        .on("line", async (line) => {
          if (this.listener !== child) return;
          const standby = () => {
            this.wakeRetries = 0;
            this.wakeError = "";
            this.wakeState = cloud ? "armed" : "standby";
            this.onEvent(
              "wake",
              cloud
                ? "Say Hey Stella to start AI voice"
                : "Say Hey Stella to wake",
            );
          };
          if (line.startsWith("RECOGNIZER ")) {
            this.recognizer = line.slice(11).trim();
            this.log(`RECOGNIZER ${this.recognizer}`);
            return;
          }
          if (line.startsWith("ERROR ")) {
            structuredError = line;
            handleFailure(line);
            return;
          }
          if (line === "READY") {
            standby();
            return;
          }
          if (!line.startsWith("HEARD ")) return;
          const cmd = session.hear(line.slice(6), Date.now(), cloud);
          if (!cmd) return;
          this.clearTimeoutFn(this.idleTimer);
          this.idleTimer = null;
          await this.onHeard({ cmd, cloud, child, standby });
        });
    }
    return true;
  }

  armIdle(standby, ms = 30_000) {
    this.clearTimeoutFn(this.idleTimer);
    this.idleTimer = this.setTimeoutFn(standby, ms);
    this.idleTimer?.unref?.();
  }

  destroy() {
    this.clearTimers();
    this.stop({ turnOff: true });
  }
}

module.exports = {
  WakeManager,
  createWakeLog,
  WAKE_LOG_MAX_BYTES,
  MAX_WAKE_RETRIES,
  PENDING_TIMEOUT_MS,
};
