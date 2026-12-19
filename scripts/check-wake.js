const { spawnSync } = require("node:child_process");
const path = require("node:path");

if (process.platform !== "win32") {
  console.log("check:wake is Windows-only; skipping on " + process.platform + ".");
  process.exit(0);
}

const script = path.join(__dirname, "../app/wake.ps1");
const ps = path.join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

function runFlag(flag) {
  return spawnSync(
    ps,
    ["-NoProfile", "-NonInteractive", "-File", script, flag],
    { encoding: "utf8", timeout: 20_000, windowsHide: true },
  );
}

console.log("== Installed recognizers & audio devices ==");
const list = runFlag("-List");
if (list.stdout) console.log(list.stdout.trim());
if (list.stderr) console.error(list.stderr.trim());
if (list.status !== 0) process.exit(list.status || 1);

console.log("\n== Wake & command recognition self-test ==");
const test = runFlag("-TestAudio");
if (test.stdout) console.log(test.stdout.trim());
if (test.stderr) console.error(test.stderr.trim());
if (test.status !== 0) process.exit(test.status || 1);
