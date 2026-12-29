// The Windows side of webdriver.mjs: starts the installed app, attaches
// msedgedriver to its WebView2 and ends it again, so the checks in this folder
// run there unchanged. For the throwaway machine of
// .github/workflows/windows-app-test.yml only, and refuses to run anywhere
// else: Windows gives a program no settings folder of its own by environment
// variable, so every check starts by deleting the app's real one.
//
// How the attaching works and why through a machine-wide policy:
// windows-check.mjs, which installs, uninstalls and has its own copy.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";

const APP_ID = "com.felixheck.cronostream";
const DRIVER_PORT = 9515;
export const windowsFolders = () => ({ config: join(process.env.APPDATA, APP_ID), cache: join(process.env.LOCALAPPDATA, APP_ID) });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(test, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await test();
    if (value) return value;
    await sleep(150);
  }
  return null;
}

/// PowerShell with its inputs as environment variables: no quoting to get wrong.
export function powershell(script, vars = {}, timeout = 60000) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; ${script}`], {
    env: { ...process.env, ...vars },
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

let driver = null;
let port = 9300 + (process.pid % 500);
let appLog = "ignore";

export async function startWindowsDriver({ log }) {
  if (!(process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted")) {
    throw new Error("Unter Windows laufen diese Prüfungen nur auf einem Wegwerf-Rechner von GitHub Actions: sie löschen die Einstellungen der App.");
  }
  for (const dir of Object.values(windowsFolders())) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  appLog = openSync(log, "a");
  return { stop: () => driver?.kill(), base: `http://127.0.0.1:${DRIVER_PORT}` };
}

async function startEdgeDriver(version) {
  const has = (exe) => existsSync(exe) && execFileSync(exe, ["--version"], { encoding: "utf8" }).includes(` ${version.split(".")[0]}.`);
  const dir = join(process.env.RUNNER_TEMP, "edgedriver");
  let exe = [join(process.env.EDGEWEBDRIVER ?? "-", "msedgedriver.exe"), join(dir, "msedgedriver.exe")].find(has);
  if (!exe) {
    mkdirSync(dir, { recursive: true });
    const res = await fetch(`https://msedgedriver.microsoft.com/${version}/edgedriver_win64.zip`);
    if (!res.ok) throw new Error(`Testaufbau: kein msedgedriver ${version} (HTTP ${res.status})`);
    writeFileSync(join(dir, "driver.zip"), Buffer.from(await res.arrayBuffer()));
    execFileSync("C:\\Windows\\System32\\tar.exe", ["-xf", "driver.zip"], { cwd: dir });
    exe = join(dir, "msedgedriver.exe");
  }
  driver = spawn(exe, [`--port=${DRIVER_PORT}`], { stdio: "ignore" });
  if (!(await until(() => fetch(`http://127.0.0.1:${DRIVER_PORT}/status`).then((r) => r.ok, () => false), 15000))) throw new Error("Testaufbau: msedgedriver startet nicht");
}

function endTree(child) {
  if (child.exitCode !== null) return;
  try {
    execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    // ended by itself in between
  }
}

/// Starts `binary` and returns the WebDriver session on its main window.
export async function launchWindowsApp(base, binary, call) {
  port += 1; // a fresh one each time, the old one may still be winding down
  powershell(
    `$k = 'HKLM:\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments';
     if (-not (Test-Path $k)) { [void](New-Item $k -Force) }
     [void](New-ItemProperty $k -Name 'cronostream.exe' -Value $env:CS_ARGS -PropertyType String -Force)`,
    { CS_ARGS: `--remote-debugging-port=${port}` },
  );
  // The tests' own ffmpeg stays out of the app's sight: it has to find the one
  // that came with the installer.
  const env = { ...process.env };
  const pathName = Object.keys(env).find((k) => k.toLowerCase() === "path");
  const tools = (process.env.E2E_TOOLS ?? "").toLowerCase();
  if (tools) env[pathName] = env[pathName].split(delimiter).filter((d) => d.toLowerCase() !== tools).join(delimiter);
  const child = spawn(binary, [], { env, stdio: ["ignore", appLog, appLog] });
  try {
    const browser = await until(async () => {
      if (child.exitCode !== null) throw new Error(`Die App hat sich beim Start beendet (Code ${child.exitCode})`);
      return fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json(), () => null);
    }, 45000);
    if (!browser) throw new Error("Die App läuft, aber WebView2 öffnet keinen Debug-Anschluss");
    if (!driver) await startEdgeDriver(browser.Browser.split("/")[1]);
    let id = null;
    let refusal;
    for (const browserName of ["webview2", "MicrosoftEdge"]) {
      try {
        id ??= (await call(base, "POST", "/session", { capabilities: { alwaysMatch: { browserName, "ms:edgeOptions": { debuggerAddress: `127.0.0.1:${port}` } } } })).sessionId;
      } catch (e) {
        refusal = e;
      }
    }
    if (!id) throw refusal;
    // The hidden drop box is a page of its own.
    const main = await until(async () => {
      for (const handle of await call(base, "GET", `/session/${id}/window/handles`)) {
        await call(base, "POST", `/session/${id}/window`, { handle });
        const label = await call(base, "POST", `/session/${id}/execute/sync`, { script: `return window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label;`, args: [] });
        if (label === "main") return handle;
      }
    }, 20000);
    if (!main) throw new Error("Hauptfenster nicht gefunden");
    return { id, child };
  } catch (e) {
    endTree(child);
    throw e;
  }
}

/// The window's ✕, as Windows sends it.
export const pressClose = (child) => powershell(`(Get-Process -Id $env:CS_PID).CloseMainWindow()`, { CS_PID: String(child.pid) }) === "True";

export async function endWindowsApp(child) {
  if (child.exitCode === null) pressClose(child);
  if (!(await until(() => child.exitCode !== null, 8000))) endTree(child);
  await until(() => child.exitCode !== null, 5000);
}

let mover = null;
/// msedgedriver cannot size a window it did not open; Windows can. One
/// PowerShell stays for all of them, starting it takes a second.
export async function sizeWindow(child, { width, height }) {
  if (!mover) {
    const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int t, uint f);';
      while ($line = [Console]::In.ReadLine()) { $n = $line.Split(' '); $h = (Get-Process -Id $n[0]).MainWindowHandle; [void][W.U]::ShowWindow($h, 9); [void][W.U]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, [int]$n[1], [int]$n[2], 0x44); [Console]::Out.WriteLine('ok') }`], { stdio: ["pipe", "pipe", "ignore"] });
    p.unref();
    mover = { p, lines: createInterface({ input: p.stdout })[Symbol.asyncIterator]() };
  }
  mover.p.stdin.write(`${child.pid} ${width} ${height}\n`);
  await mover.lines.next();
}
