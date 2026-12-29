// End-to-end check of the finished app on Windows: installs the real setup
// .exe, operates the installed program, uninstalls it and looks whether the
// stream survived. Made for the throwaway machine of
// .github/workflows/windows-app-test.yml and refuses to run anywhere else:
// it uses the real user folders and removes the program again.
//
//   node scripts/e2e/windows-check.mjs --installer <setup.exe> --report <folder>
//
// WebView2 is driven by msedgedriver directly. tauri-driver would only start
// the app and pass everything on, and has to be compiled first. Here the app
// is started like any program, with a debugging port for its webview, and
// msedgedriver attaches to it. The port comes from a machine-wide policy for
// cronostream.exe, taken back at the end: GitHub runs everything as
// administrator, and for such programs WebView2 (since version 150) ignores
// the environment variable WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
// (learn.microsoft.com/microsoft-edge/webview2/concepts/security).
//
// The steps in between are the same on both systems, so they can be tried on
// Linux before a run is spent on them (build as in csp-check.mjs; the app gets
// folders of its own there, installing and uninstalling are left out):
//   xvfb-run -a -s "-screen 0 1024x768x24" node scripts/e2e/windows-check.mjs --probelauf --report <folder>
//
// The report folder gets a screenshot per step, the logs and
// zusammenfassung.md. It is rewritten after every step, so a run that is cut
// off still says how far it got.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pdf } from "./fixtures.mjs";
import { App, KEY, sleep } from "./harness.mjs";
import { Session, startDriver } from "./webdriver.mjs";

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const rehearsal = process.platform === "linux" && args.includes("--probelauf");
if (!rehearsal && !(process.platform === "win32" && process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted")) {
  console.error("windows-check: läuft nur auf einem Wegwerf-Rechner von GitHub Actions (oder unter Linux mit --probelauf).");
  process.exit(2);
}

const here = dirname(fileURLToPath(import.meta.url));
const report = resolve(option("--report") ?? "windows-bericht");
mkdirSync(report, { recursive: true });
const APP_ID = "com.felixheck.cronostream";
const STREAM = "Familie Müller & Söhne";
const DEADLINE = Date.now() + 10 * 60000;

// ---- steps and report --------------------------------------------------------------

const steps = [];
let current = null;

function writeReport() {
  const mark = { bestanden: "✅", gescheitert: "❌", ausgelassen: "⏭️", läuft: "⏳" };
  const out = ["## CronoStream unter Windows", ""];
  const count = (state) => steps.filter((s) => s.state === state).length;
  out.push(`**${count("bestanden")} Schritte bestanden, ${count("gescheitert")} gescheitert, ${count("ausgelassen")} ausgelassen**`, "");
  out.push("| | Schritt | Dauer |", "|---|---|---|");
  for (const s of steps) out.push(`| ${mark[s.state]} | ${s.name} (${s.state}) | ${s.seconds ?? "–"} s |`);
  for (const s of steps) {
    out.push("", `### ${mark[s.state]} ${s.name}`);
    if (s.why) out.push("", `Ausgelassen: ${s.why}`);
    for (const line of s.lines) out.push(`- ${line}`);
  }
  writeFileSync(join(report, "zusammenfassung.md"), `${out.join("\n")}\n`);
}

const inline = (text) => String(text).replace(/\s*\n\s*/g, " | ").replace(/[<>`]/g, " ").slice(0, 500);

function check(label, ok, detail = "") {
  current.lines.push(`${ok ? "✅" : "❌ **FEHLER**"} ${label}${detail !== "" ? ` (${inline(detail)})` : ""}`);
  if (!ok) current.failed = true;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail !== "" ? `  (${detail})` : ""}`);
  return Boolean(ok);
}
/// Worth knowing, but neither right nor wrong.
function note(text) {
  current.lines.push(`ℹ️ ${inline(text)}`);
  console.log(`  info ${text}`);
}

/// Runs one step. `needs` names steps without which it makes no sense; if one
/// of them failed, this one is reported as left out.
async function step(name, { needs = [], limit = 100 }, body) {
  current = { name, state: "läuft", lines: [], failed: false };
  steps.push(current);
  const missing = needs.filter((n) => steps.find((s) => s.name === n)?.state !== "bestanden");
  // A step whose groundwork exists despite a failed detail may go on.
  const blocked = missing.filter((n) => !steps.find((s) => s.name === n)?.usable);
  console.log(`\n== ${name}`);
  if (blocked.length || Date.now() > DEADLINE) {
    current.state = "ausgelassen";
    current.why = blocked.length ? `braucht „${blocked.join("“, „")}“` : "Zeitgrenze des Laufs erreicht";
    console.log(`  AUSGELASSEN: ${current.why}`);
    writeReport();
    return;
  }
  writeReport();
  const from = Date.now();
  let timer;
  try {
    await Promise.race([
      body(),
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`nach ${limit} s abgebrochen`)), limit * 1000))),
    ]);
  } catch (e) {
    check("Schritt ohne Abbruch", false, e.message);
    console.log(e.stack);
  } finally {
    clearTimeout(timer);
  }
  current.seconds = Math.round((Date.now() - from) / 1000);
  current.state = current.failed ? "gescheitert" : "bestanden";
  if (current.failed) await picture("fehler").catch(() => {});
  writeReport();
}

// ---- the system ----------------------------------------------------------------------

/// PowerShell with its inputs as environment variables: no quoting to get wrong.
function powershell(script, vars = {}, timeout = 60000) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; ${script}`], {
    env: { ...process.env, ...vars },
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

let shots = 0;
const shotName = (name, ending) => join(report, `${String(++shots).padStart(2, "0")}-${name}.${ending}`);
/// The page as the webview draws it, or else the whole desktop.
async function picture(name) {
  if (app.running()) {
    try {
      writeFileSync(shotName(name, "png"), await app.s.screenshot());
      return;
    } catch {
      // The desktop then.
    }
  }
  desktop(name);
}
function desktop(name) {
  if (rehearsal) return;
  try {
    powershell(
      `Add-Type -AssemblyName System.Windows.Forms, System.Drawing;
       $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $i = New-Object Drawing.Bitmap $b.Width, $b.Height;
       [Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size);
       $i.Save($env:CS_FILE, [Drawing.Imaging.ImageFormat]::Jpeg)`,
      { CS_FILE: shotName(`${name}-bildschirm`, "jpg") },
    );
  } catch (e) {
    note(`Kein Bild vom Bildschirm: ${e.message.split("\n")[0]}`);
  }
}

/// What the installer wrote into the registry, or null.
function installed() {
  const text = powershell(
    `$k = 'HKCU:','HKLM:' | ForEach-Object { "$_\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\CronoStream" } | Where-Object { Test-Path $_ } | Select-Object -First 1;
     if ($k) { $p = Get-ItemProperty $k; @{ key = $k; dir = $p.InstallLocation; uninstall = $p.UninstallString; version = $p.DisplayVersion } | ConvertTo-Json -Compress }`,
  );
  if (!text) return null;
  const entry = JSON.parse(text);
  const bare = (s) => (s ?? "").replace(/^"|"$/g, "");
  return { ...entry, dir: bare(entry.dir), uninstall: bare(entry.uninstall) };
}
function runValue() {
  // The key itself is missing until the first program enters itself.
  return powershell(`(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -ErrorAction SilentlyContinue).'CronoStream Ablage'`);
}
/// The debugging port for the app's webview, or null to take it away again.
function debugPolicy(port) {
  powershell(
    `$k = 'HKLM:\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments';
     if (-not (Test-Path $k)) { [void](New-Item $k -Force) }
     if ($env:CS_ARGS) { [void](New-ItemProperty $k -Name 'cronostream.exe' -Value $env:CS_ARGS -PropertyType String -Force) }
     else { Remove-ItemProperty $k -Name 'cronostream.exe' -ErrorAction SilentlyContinue }`,
    { CS_ARGS: port ? `--remote-debugging-port=${port}` : "" },
  );
}
const startMenu = () => {
  const dir = join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "CronoStream");
  return existsSync(dir) ? readdirSync(dir) : [];
};

/// Relative path → SHA-256 of every file below `dir`.
function prints(dir) {
  const out = new Map();
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const file = join(e.parentPath, e.name);
    out.set(relative(dir, file), createHash("sha256").update(readFileSync(file)).digest("hex"));
  }
  return out;
}
const contents = (map) => JSON.stringify([...map.values()].sort());
const print = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/// Keeps `file` from being deleted until the returned function is called: on
/// Windows another process has it open without sharing, on Linux its folder is
/// write-protected.
async function hold(file) {
  if (rehearsal) {
    chmodSync(dirname(file), 0o555);
    return async () => chmodSync(dirname(file), 0o755);
  }
  const flag = join(process.env.RUNNER_TEMP, "freigeben");
  rmSync(flag, { force: true });
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-Command", `for ($i = 0; -not $f -and $i -lt 20; $i++) { try { $f = [IO.File]::Open($env:CS_FILE, 'Open', 'Read', 'None') } catch { Start-Sleep -Milliseconds 250 } }; if (-not $f) { exit 1 }; [Console]::Out.WriteLine('GESPERRT'); for ($i = 0; $i -lt 900 -and -not (Test-Path $env:CS_FLAG); $i++) { Start-Sleep -Milliseconds 100 }; $f.Close()`],
    { env: { ...process.env, CS_FILE: file, CS_FLAG: flag }, stdio: ["ignore", "pipe", "inherit"] },
  );
  let ended = false;
  child.on("exit", () => (ended = true));
  await new Promise((done, fail) => {
    child.stdout.on("data", (chunk) => String(chunk).includes("GESPERRT") && done());
    child.on("exit", () => fail(new Error("Testaufbau: Die Datei ließ sich nicht sperren")));
  });
  return async () => {
    writeFileSync(flag, "");
    for (let i = 0; i < 50 && !ended; i++) await sleep(100);
    if (!ended) child.kill();
  };
}

// ---- the app under msedgedriver ----------------------------------------------------------

/// A hint lying over a button is closed with its ✕, as a user would, and
/// written down.
class CheckedApp extends App {
  async click(css, label = null, options = {}) {
    for (let left = 3; ; left--) {
      try {
        return await super.click(css, label, options);
      } catch (e) {
        if (!left || !/^Verdeckt.*toast/.test(e.message)) throw e;
        const hint = await this.text(".toast");
        current.lines.push(`⚠️ Auffälligkeit: Ein Hinweis verdeckt den Knopf „${inline(label ?? css)}“ (${inline(hint ?? "")})`);
        console.log(`  auffällig: Hinweis über „${label ?? css}“`);
        if (await this.count(".toast__close")) await super.click(".toast__close").catch(() => {});
        await sleep(500);
      }
    }
  }
}

class WindowsApp extends CheckedApp {
  driverBase = "http://127.0.0.1:9515";
  port = 9221;

  running() {
    return Boolean(this.child && this.child.exitCode === null && this.s);
  }

  async launch() {
    const log = openSync(join(report, "app-ausgabe.log"), "a");
    this.port += 1; // a fresh one each time, the old one may still be winding down
    debugPolicy(this.port);
    const child = spawn(this.binary, [], { stdio: ["ignore", log, log] });
    this.child = child;
    const debug = (path) => fetch(`http://127.0.0.1:${this.port}${path}`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json());
    const browser = await this.until(async () => {
      if (child.exitCode !== null) throw new Error(`Die App hat sich beim Start beendet (Code ${child.exitCode})`);
      return debug("/json/version").catch(() => null);
    }, 45000);
    if (!browser) throw new Error("Testaufbau: Die App läuft, aber WebView2 öffnet keinen Debug-Anschluss");
    if (!this.driver) await this.startEdgeDriver(browser.Browser.split("/")[1]);
    const refusals = [];
    let id = null;
    for (const browserName of ["webview2", "MicrosoftEdge"]) {
      const res = await fetch(`${this.driverBase}/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ capabilities: { alwaysMatch: { browserName, "ms:edgeOptions": { debuggerAddress: `127.0.0.1:${this.port}` } } } }),
      });
      const { value } = await res.json();
      if (res.ok) id = value.sessionId;
      else refusals.push(`${browserName}: ${value?.message ?? res.status}`);
      if (id) break;
    }
    if (!id) throw new Error(`Testaufbau: msedgedriver kann sich nicht verbinden (${refusals.join("; ")})`);
    this.s = new Session(this.driverBase, id);
    await this.s.setTimeouts(60000);
    // The hidden drop box is a page of its own.
    const main = await this.until(async () => {
      for (const handle of await this.s.cmd("GET", "/window/handles")) {
        await this.s.cmd("POST", "/window", { handle });
        if ((await this.s.exec(`return window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label;`)) === "main") return handle;
      }
    }, 20000);
    if (!main) throw new Error(`Hauptfenster nicht gefunden: ${JSON.stringify((await debug("/json")).map((t) => [t.type, t.title, t.url]))}`);
    if (!(await this.s.waitFor(`return document.body && document.body.innerText.includes("Stream")`, 20000))) throw new Error("Das Hauptfenster bleibt leer");
    this.dpr = 1; // msedgedriver counts in CSS pixels
  }

  async startEdgeDriver(version) {
    note(`WebView2-Laufzeit ${version}`);
    const major = version.split(".")[0];
    let exe = join(process.env.EDGEWEBDRIVER ?? "-", "msedgedriver.exe");
    const has = existsSync(exe) ? execFileSync(exe, ["--version"], { encoding: "utf8" }) : "";
    if (!has.includes(` ${major}.`)) {
      const dir = join(process.env.RUNNER_TEMP, "edgedriver");
      mkdirSync(dir, { recursive: true });
      const res = await fetch(`https://msedgedriver.microsoft.com/${version}/edgedriver_win64.zip`);
      if (!res.ok) throw new Error(`Testaufbau: kein msedgedriver ${version} (HTTP ${res.status}, vorhanden: ${has.trim() || "keiner"})`);
      writeFileSync(join(dir, "driver.zip"), Buffer.from(await res.arrayBuffer()));
      execFileSync("C:\\Windows\\System32\\tar.exe", ["-xf", "driver.zip"], { cwd: dir });
      exe = join(dir, "msedgedriver.exe");
    }
    note(execFileSync(exe, ["--version"], { encoding: "utf8" }).trim().slice(0, 80));
    this.driver = spawn(exe, ["--port=9515", `--log-path=${join(report, "msedgedriver.log")}`], { stdio: "ignore" });
    const up = await this.until(() => fetch(`${this.driverBase}/status`).then((r) => r.ok, () => false), 15000);
    if (!up) throw new Error("Testaufbau: msedgedriver startet nicht");
  }

  /// Closes the window like its ✕ and waits for the process to end.
  async quit() {
    const asked = powershell(`(Get-Process -Id $env:CS_PID).CloseMainWindow()`, { CS_PID: String(this.child.pid) });
    if (asked !== "True") note("Windows findet kein Hauptfenster zum Schließen");
    const ended = await this.until(() => this.child.exitCode !== null, 15000);
    await this.s?.close().catch(() => {});
    this.s = null;
    return Boolean(ended);
  }
  kill() {
    // By process id, the webview's own processes included.
    if (this.child && this.child.exitCode === null) execFileSync("taskkill.exe", ["/PID", String(this.child.pid), "/T", "/F"], { stdio: "ignore" });
    this.s = null;
  }
  stop() {
    this.driver?.kill();
    debugPolicy(null);
  }
}

/// The same under Linux, for the rehearsal.
class LinuxApp extends CheckedApp {
  running() {
    return Boolean(this.s);
  }
  async launch() {
    if (!this.base) {
      for (const dir of Object.values(this.env)) mkdirSync(dir, { recursive: true });
      Object.assign(this, await startDriver({ env: this.env, port: 4460, log: join(report, "driver.log") }));
    }
    await super.launch();
    // About what a maximised window has on GitHub's 1024x768 screen.
    await this.s.cmd("POST", "/window/rect", { x: 0, y: 0, width: 1024, height: 720 });
    await sleep(500);
  }
  async quit() {
    await this.s.close();
    this.s = null;
    await sleep(1500);
    return true;
  }
  kill() {
    this.s = null;
  }
  stop() {}
}

const home = rehearsal ? join(report, "home") : homedir();
if (rehearsal) rmSync(home, { recursive: true, force: true });
const app = rehearsal ? new LinuxApp() : new WindowsApp();
Object.assign(app, { shots: 0, work: report, check });
if (rehearsal) {
  app.binary = option("--binary");
  app.env = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache") };
}

/// Clicks the stream's tile on the start screen. Returns what the app asked
/// before opening it, if anything: after a crash it offers to take over the
/// lock the last run left behind.
async function openTile() {
  await app.click(".project-tile", STREAM);
  await app.see(".project-shell, .modal-card", 20000);
  if (await app.count(".project-shell")) return null;
  const question = (await app.text(".modal-card")) ?? "";
  if (question) await app.click(".modal-card .btn--primary, .modal-card .btn--danger");
  await app.see(".project-shell", 20000);
  return question;
}

/// A window to work in: starts the app again if the step before lost it, and
/// goes back to the open stream.
async function inStream() {
  if (!app.running()) {
    app.kill();
    await app.launch();
  }
  await app.ready();
  if (!(await app.count(".project-shell"))) {
    await openTile();
  }
  await app.until(() => app.count(".timeline-tile"), 15000);
  await sleep(700);
}

// ---- test files ------------------------------------------------------------------------------

const sources = join(home, "Pictures", "Quellen für CronoStream");
const places = join(home, "Documents", "Meine Streams");
const files = {};
let path = null; // the stream's folder
const rows = () => app.rows(path, "SELECT * FROM items");
const row = (name) => rows().find((r) => r.original_filename === name);

function makeFiles() {
  mkdirSync(sources, { recursive: true });
  mkdirSync(places, { recursive: true });
  const given = (name) => readFileSync(join(here, "windows-fixtures", name));
  const list = [
    ["foto", "Geburtstag Müller & Söhne.jpg", given("foto.jpg"), 2016],
    ["gemaelde", "Großvaters Ölgemälde (1).png", given("gemaelde.png"), 2017],
    ["pdf", "Urkunde Überführung.pdf", Buffer.from(pdf("Windows-Test PDF"), "latin1"), 2018],
    ["film", "Sommer in Österreich.mp4", given("film.mp4"), 2019],
    ["gesperrt", "gesperrte Datei.jpg", given("gesperrt.jpg"), 2020],
    ["text", "Notiz.txt", Buffer.from("Kraniche über dem Moor\r\n"), 2021],
  ];
  for (const [key, name, content, year] of list) {
    files[key] = join(sources, name);
    writeFileSync(files[key], content);
    const date = new Date(Date.UTC(year, 5, 15, 12));
    utimesSync(files[key], date, date);
  }
}
const names = () => Object.values(files).map((f) => f.slice(sources.length + 1));

// ---- the steps ---------------------------------------------------------------------------------

const INSTALL = "1. Installieren", START = "2. Erster Start", CREATE = "3. Stream anlegen", IMPORT = "4. Dateien hinzufügen";

try {
  if (!rehearsal) {
    await step(INSTALL, { limit: 180 }, async () => {
      check("Vorher ist kein CronoStream da", installed() === null);
      const from = Date.now();
      execFileSync(resolve(option("--installer")), ["/S"], { timeout: 170000 });
      note(`Installer nach ${Math.round((Date.now() - from) / 1000)} s fertig`);
      const entry = installed();
      check("In der Programmliste von Windows eingetragen", entry?.version === "1.0.0", JSON.stringify(entry));
      app.binary = join(entry.dir, "cronostream.exe");
      app.entry = entry;
      const there = ["cronostream.exe", "ffmpeg.exe", "ffprobe.exe", "uninstall.exe", join("pdfium", "pdfium.dll")].filter((f) => !existsSync(join(entry.dir, f)));
      check("Alle Programmdateien liegen im Installationsordner", there.length === 0, there.length ? `fehlt: ${there.join(", ")}` : entry.dir);
      if (existsSync(app.binary)) current.usable = true;
      check("Drei Einträge im Startmenü (Programm, Ablage, Deinstallieren)", startMenu().length === 3, startMenu().join(", ") || "keine");
      desktop("installiert");
    });
  }

  await step(START, { needs: rehearsal ? [] : [INSTALL], limit: 150 }, async () => {
    const from = Date.now();
    await app.launch();
    note(`Fenster nach ${((Date.now() - from) / 1000).toFixed(1)} s bedienbar`);
    current.usable = true;
    const greeted = await app.see(".welcome", 10000);
    await sleep(700);
    await picture("erster-start");
    desktop("erster-start");
    check("Begrüßung erscheint", greeted, (await app.text(".welcome .modal-card__title")) ?? "");
    await app.click(".welcome__actions .btn--primary");
    check("Begrüßung lässt sich mit dem Knopf schließen", await app.gone(".welcome"));
    if (!rehearsal) check("Autostart der Ablage eingetragen, wie vorausgewählt", runValue().includes("cronostream.exe"), runValue() || "kein Eintrag");
    await app.ready();
    check("Oberfläche auf Deutsch, Startbildschirm bereit", await app.says("Willkommen bei CronoStream!"));
    const broken = await app.s.exec(`return [...document.images].filter((i) => i.complete && !i.naturalWidth).length;`);
    check("Keine kaputten Bilder", broken === 0, `${broken} kaputt`);
    await picture("startbildschirm");
  });

  await step(CREATE, { needs: [START] }, async () => {
    makeFiles();
    await app.click("button", "Ersten Stream erstellen");
    await app.fill(".modal-card .text-input", STREAM);
    // The one thing not operated for real: Windows' folder dialog.
    await app.dialog(places);
    await app.click(".modal-card .btn--primary", "Speicherort wählen");
    const open = await app.see(".project-shell", 15000);
    check("Stream mit Umlaut und „&“ im Namen angelegt und geöffnet", open && (await app.text(".project-shell__title")) === STREAM, open ? "" : ((await app.text(".modal-card__error")) ?? "keine Meldung"));
    const [folder] = readdirSync(places);
    path = join(places, folder ?? "fehlt");
    check("Ordner mit Datenbank liegt auf der Platte", existsSync(join(path, "cronostream.db")), path);
    if (open && existsSync(join(path, "cronostream.db"))) current.usable = true;
    await picture("stream-leer");
  });

  await step(IMPORT, { needs: [CREATE] }, async () => {
    if (!(await app.count(".file-browser"))) await app.click(".project-shell__topbar button", "Dateien hinzufügen");
    await app.see(".path-input__field");
    await sleep(800);
    await app.fill(".path-input__field", sources);
    await app.click(".path-input button", "Los");
    const listed = await app.until(async () => (await app.count(".file-tile:not(.file-tile--dir)")) === names().length, 10000);
    check("Dateibrowser zeigt den eingetippten Ordner", listed, `${await app.count(".file-tile")} Kacheln, ${await app.text(".file-browser__path")}`);
    for (const name of names()) await app.click(".file-tile", name, { modifier: KEY.control });
    await picture("dateibrowser");
    await app.click(".collect-fab");
    await app.click(".collect-dialog .btn--primary", "Hinzufügen");
    await app.until(() => rows().length === names().length, 45000);
    const all = rows();
    check("Alle sechs Dateien im Stream", all.length === names().length && names().every((n) => row(n)), all.map((r) => r.original_filename).join(", "));
    if (all.length) current.usable = true;
    const wrong = Object.values(files).filter((f) => {
      const copy = row(f.slice(sources.length + 1))?.stored_path;
      return !copy || !existsSync(copy) || print(copy) !== print(f);
    });
    check("Jede Kopie liegt auf der Platte und gleicht dem Original", wrong.length === 0, wrong.join(", "));
    note(`Abgelegt als: ${[...prints(join(path, "originals")).keys()].join(", ")}`);
    const bare = all.filter((r) => !r.thumbnail_path || !existsSync(r.thumbnail_path)).map((r) => r.original_filename);
    const film = files.film.slice(sources.length + 1);
    check("Vorschaubilder für Fotos und PDF", !bare.some((n) => /\.(jpg|png|pdf)$/.test(n)), bare.length ? `ohne: ${bare.join(", ")}` : "");
    note(bare.includes(film) ? "Das Video hat kein Vorschaubild; dafür braucht die App die Media Foundation von Windows" : "Auch das Video hat ein Vorschaubild");
    if (await app.count(".modal-card")) note(`Danach offen: ${await app.text(".modal-card")}`);
    if (await app.count(".file-browser")) await app.leaveManager();
    await app.s.waitFor(`return document.querySelectorAll(".timeline-tile").length >= arguments[0] && [...document.images].every((i) => i.complete);`, 15000, names().length);
    await sleep(700);
    const shown = await app.count(".timeline-tile");
    const broken = await app.s.exec(`return [...document.querySelectorAll(".timeline-tile img")].filter((i) => !i.naturalWidth).length;`);
    check("Zeitleiste zeigt alle Dateien, keine kaputten Bilder", shown === names().length && broken === 0, `${shown} Kacheln, ${broken} kaputte Bilder`);
    await picture("zeitleiste");
    desktop("zeitleiste");
  });

  await step("5. Video und PDF ansehen", { needs: [IMPORT] }, async () => {
    await inStream();
    const close = async () => {
      for (let i = 0; i < 4 && (await app.count(".viewer-overlay")); i++) {
        await app.keys(KEY.escape);
        await sleep(400);
      }
    };
    // Opens tile after tile until the viewer shows the file.
    const open = async (name) => {
      const count = await app.count(".timeline-tile");
      for (let i = 0; i < count; i++) {
        await close();
        const middle = () => app.s.exec(`const r = document.querySelectorAll(".timeline-tile")[arguments[0]].getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };`, i);
        // Hovering grows a tile; the click waits until it has settled.
        await app.pointer([{ type: "pointerMove", ...app.at(await middle()), duration: 0 }]);
        await sleep(500);
        await app.clickAt(await middle());
        await app.see(".viewer-overlay", 3000);
        const title = await app.s.exec(`const i = document.querySelector(".viewer-card__name-input"); return i ? i.value || i.placeholder : null;`);
        if (title === name) return true;
      }
      return false;
    };
    const film = await open(files.film.slice(sources.length + 1));
    check("Video öffnet sich in der Detailansicht", film && (await app.see("video", 5000)));
    if (film) {
      const played = await app.s.execAsync(`const done = arguments[arguments.length - 1]; const v = document.querySelector("video");
        v.muted = true;
        const timer = setTimeout(() => done({ error: "keine Antwort", ready: v.readyState }), 15000);
        v.play().then(() => setTimeout(() => { clearTimeout(timer); done({ time: v.currentTime, width: v.videoWidth, error: v.error && v.error.message }); }, 1500),
                      (e) => { clearTimeout(timer); done({ error: String(e), code: v.error && v.error.code }); });`);
      check("Video (H.264) spielt ab", played.time > 0.5 && played.width === 320 && !played.error, JSON.stringify(played));
      await picture("video");
    }
    const urkunde = await open(files.pdf.slice(sources.length + 1));
    const page = urkunde && (await app.s.waitFor(`return [...document.querySelectorAll(".viewer-overlay img")].some((i) => i.complete && i.naturalWidth > 100);`, 10000));
    check("PDF öffnet sich mit Seitenbild", page);
    await sleep(500);
    await picture("pdf");
    await close();
  });

  await step("6. Gesperrte Datei endgültig löschen", { needs: [IMPORT] }, async () => {
    await inStream();
    const name = files.gesperrt.slice(sources.length + 1);
    await app.manage("Datei-Operationen");
    await app.mark(name);
    await app.action("Aus dem Stream entfernen");
    check("Entfernte Datei liegt im Papierkorb", await app.until(() => row(name)?.removed_at));
    await app.manage("Papierkorb");
    const copy = row(name).stored_path;
    const before = print(copy);
    // Whatever the notices say, however short they are there.
    await app.s.exec(`window.__notices = new Set(); const look = () => document.querySelectorAll("[class*=toast]").forEach((e) => e.innerText.trim() && window.__notices.add(e.innerText.trim()));
      new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true });`);
    const notices = () => app.s.exec(`return [...window.__notices].join(" ");`);
    const purge = async () => {
      await app.mark(name);
      await app.action("Löschen + aus Datenbank");
      await app.confirm("Löschen + aus Datenbank");
    };
    const release = await hold(copy);
    try {
      await purge();
      const told = await app.until(async () => /Nicht löschbar, weil in einem anderen Programm geöffnet/.test(await notices()), 10000);
      check("Verständliche Meldung statt „gelöscht“", told, (await notices()) || "keine Meldung");
      await picture("gesperrte-datei");
      check("Datei und Eintrag sind beide noch da", existsSync(copy) && Boolean(row(name)), `Datei ${existsSync(copy) ? "da" : "weg"}, Eintrag ${row(name) ? "da" : "weg"}`);
    } finally {
      await release();
    }
    check("Inhalt der Datei unverändert", existsSync(copy) && print(copy) === before);
    await sleep(700);
    if (row(name)) {
      await purge();
      const gone = await app.until(() => !existsSync(copy) && !row(name), 10000);
      check("Nach der Freigabe lässt sie sich löschen", gone, `Datei ${existsSync(copy) ? "da" : "weg"}, Eintrag ${row(name) ? "da" : "weg"}`);
    }
    check("Das Original außerhalb des Streams ist unberührt", existsSync(files.gesperrt));
    await picture("papierkorb-danach");
  });

  await step("7. Ordner aufräumen", { needs: [IMPORT] }, async () => {
    await inStream();
    const before = prints(join(path, "originals"));
    await app.manage("Ordner aufräumen");
    await app.see(".folders-tab__preview");
    // Another scheme than the one new streams have, so there is something to do.
    await app.s.exec(`document.querySelectorAll('input[name="folder-scheme"]')[1].click();`);
    await app.s.waitFor(`return /\\d/.test(document.querySelector(".folders-tab__preview .archive-tab__summary")?.innerText ?? "") && !document.querySelector(".folders-tab .btn--primary")?.disabled;`, 8000);
    await app.click(".folders-tab .btn--primary", "Ordner aufräumen");
    const told = await app.s.waitFor(`return document.querySelector(".folders-tab .archive-tab__report")?.innerText;`, 30000);
    await sleep(700);
    await picture("aufgeraeumt");
    const after = prints(join(path, "originals"));
    check("Aufgeräumt ohne Fehler", /verschoben/.test(told ?? "") && !/⚠/.test(told ?? ""), told ?? "kein Bericht");
    check("Keine Datei verloren oder verändert (Fingerabdrücke)", before.size > 0 && contents(before) === contents(after), `${before.size} vorher, ${after.size} nachher`);
    check("Dateien liegen wirklich woanders", [...after.keys()].some((f) => !before.has(f)), [...after.keys()].join(", "));
    const lost = rows().filter((r) => !existsSync(r.stored_path)).map((r) => r.stored_path);
    check("Datenbank kennt jeden neuen Ort", lost.length === 0, lost.join(", "));
    await app.leaveManager();
    await app.s.waitFor(`return document.querySelectorAll(".timeline-tile").length > 0 && [...document.images].every((i) => i.complete);`, 15000);
    const broken = await app.s.exec(`return [...document.querySelectorAll(".timeline-tile img")].filter((i) => !i.naturalWidth).length;`);
    check("Zeitleiste danach ohne kaputte Bilder", broken === 0 && (await app.count(".timeline-tile")) > 0, `${await app.count(".timeline-tile")} Kacheln, ${broken} kaputt`);
  });

  await step("8. Beenden und neu starten", { needs: [IMPORT], limit: 150 }, async () => {
    if (!app.running()) await inStream();
    const live = () => rows().filter((r) => !r.removed_at);
    const before = live().length;
    const ended = await app.quit();
    check("Schließen des Fensters beendet das Programm", ended);
    if (!ended) app.kill();
    await sleep(1500);
    await app.launch();
    await app.see(".project-tile, .project-shell", 15000);
    await sleep(500);
    await picture("neustart");
    check("Startbildschirm nennt den Stream", (await app.count(".project-tile")) === 1 && (await app.text(".project-tile__name")) === STREAM, (await app.text(".project-tile__name")) ?? "keine Kachel");
    const question = await openTile();
    check("Stream öffnet sich wieder", (await app.count(".project-shell")) === 1);
    // WebKitWebDriver ends the app the hard way, so on Linux the question is right.
    if (!rehearsal) check("… ohne Rückfrage, das Beenden hat ihn sauber freigegeben", question === null, question ?? "");
    await app.s.waitFor(`return document.querySelectorAll(".timeline-tile").length >= arguments[0] && [...document.images].every((i) => i.complete);`, 15000, before);
    await sleep(700);
    const shown = await app.count(".timeline-tile");
    const broken = await app.s.exec(`return [...document.querySelectorAll(".timeline-tile img")].filter((i) => !i.naturalWidth).length;`);
    check("Alle Dateien wieder da, mit Bild", before > 0 && shown === before && broken === 0, `${before} im Stream, ${shown} Kacheln, ${broken} kaputte Bilder`);
    check("Jede Datei liegt auf der Platte", live().every((r) => existsSync(r.stored_path)));
    await picture("wieder-geoeffnet");
    desktop("wieder-geoeffnet");
  });

  if (!rehearsal) {
    await step("9. Deinstallieren", { needs: [INSTALL], limit: 150 }, async () => {
      if (app.running()) check("Programm vorher ordentlich beendet", await app.quit());
      app.kill();
      await sleep(2000);
      const before = path && existsSync(path) ? prints(path) : null;
      const quellen = existsSync(sources) ? prints(sources) : null;
      const { dir, uninstall } = app.entry;
      const cache = join(process.env.LOCALAPPDATA, APP_ID, "cache");
      check("Zwischenspeicher liegt außerhalb des Programmordners", existsSync(join(cache, "preview_cache.sqlite")) && !existsSync(join(dir, "preview_cache.sqlite")), cache);
      execFileSync(uninstall, ["/S"], { timeout: 60000 });
      // The uninstaller goes on from a copy of itself.
      const gone = await app.until(() => !existsSync(app.binary) && installed() === null, 60000);
      await sleep(2000);
      check("Programm entfernt, nicht mehr in der Programmliste", gone, existsSync(app.binary) ? "cronostream.exe ist noch da" : "");
      check("Installationsordner entfernt", !existsSync(dir), existsSync(dir) ? `übrig: ${readdirSync(dir).join(", ")}` : dir);
      check("Zwischenspeicher entfernt", !existsSync(cache), cache);
      check("Startmenü-Einträge entfernt", startMenu().length === 0, startMenu().join(", "));
      check("Symbol auf dem Desktop entfernt", !existsSync(join(homedir(), "Desktop", "CronoStream.lnk")));
      check("Autostart der Ablage entfernt", runValue() === "", runValue());
      if (before) {
        const after = existsSync(path) ? prints(path) : new Map();
        const changed = [...before].filter(([f, hash]) => after.get(f) !== hash).map(([f]) => f);
        check("Stream-Ordner unverändert erhalten, Datei für Datei", before.size > 0 && changed.length === 0 && after.size === before.size, `${before.size} Dateien vorher, ${after.size} nachher${changed.length ? `, verändert: ${changed.join(", ")}` : ""}`);
      } else check("Stream-Ordner unverändert erhalten", false, "nicht prüfbar, es gab keinen Stream");
      if (quellen) check("Quelldateien unverändert", contents(quellen) === contents(prints(sources)));
      const kept = [join(process.env.APPDATA, APP_ID), join(process.env.LOCALAPPDATA, APP_ID)].filter((d) => existsSync(d));
      note(`Einstellungen bleiben ohne das Häkchen „Anwendungsdaten löschen“ liegen: ${kept.join(", ") || "nichts übrig"}`);
      desktop("deinstalliert");
    });
  }
} catch (e) {
  current = { name: "Testskript", state: "gescheitert", lines: [], failed: true };
  steps.push(current);
  check("Testskript ohne Absturz", false, e.stack ?? String(e));
} finally {
  const log = rehearsal ? join(home, "config", APP_ID, "debug.log") : join(process.env.APPDATA, APP_ID, "debug.log");
  if (existsSync(log)) {
    copyFileSync(log, join(report, "app-debug.log"));
    const lines = readFileSync(log, "utf8").trim().split("\n");
    const bad = lines.filter((l) => /error|violation|panic|rejection|fehl/i.test(l));
    note(`Protokoll der App: ${lines.length} Zeilen, ${bad.length} davon klingen nach einem Fehler${bad.length ? `: ${bad.slice(0, 3).join(" | ")}` : ""}`);
  } else note("Die App hat kein Protokoll angelegt");
  writeReport();
  if (app.running()) await app.quit().catch(() => {});
  try {
    app.kill();
  } catch {
    // already gone
  }
  app.stop();
}
const bad = steps.filter((s) => s.state !== "bestanden").length;
console.log(`\n${steps.length - bad} von ${steps.length} Schritten bestanden`);
process.exit(bad ? 1 : 0);
