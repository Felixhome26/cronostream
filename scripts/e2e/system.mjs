// What the checks do outside the app, on Linux and on Windows: withdraw
// rights, keep a file from being deleted, press the window's ✕, answer the one
// save dialog the app's backend opens itself, find files.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { powershell, pressClose, windowsFolders } from "./windows-driver.mjs";

export const windows = process.platform === "win32";
export const python = windows ? "python" : "python3";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/// The app's own folders: settings and log, and what it unpacks for a while.
export const appFolders = (env) =>
  windows ? windowsFolders() : { config: join(env.XDG_CONFIG_HOME, "com.felixheck.cronostream"), cache: join(env.XDG_CACHE_HOME, "com.felixheck.cronostream") };

/// Every file below `dir`, relative and with "/", sorted.
export function filesBelow(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join("/"))
    .sort();
}

const EVERYONE = "*S-1-1-0";
const icacls = (...args) => execFileSync("icacls.exe", args, { stdio: ["ignore", "ignore", "pipe"] });
/// Takes `rights` away from everyone; returns how to give them back.
function deny(path, rights, mode, back) {
  if (windows) {
    icacls(path, "/deny", `${EVERYONE}:(${rights})`);
    return () => icacls(path, "/remove:d", EVERYONE);
  }
  chmodSync(path, mode);
  return () => chmodSync(path, back);
}
/// A folder nothing can be written into.
export const readOnlyFolder = (dir) => deny(dir, "WD,AD,DC", 0o555, 0o755);
export const unreadableFolder = (dir) => deny(dir, "RD", 0o000, 0o755);
export const unreadableFile = (file) => deny(file, "RD", 0o000, 0o644);

/// Keeps `file` from being deleted until the returned function is called: on
/// Windows another program has it open, on Linux its folder is write-protected.
export async function undeletable(file) {
  if (!windows) return readOnlyFolder(dirname(file));
  const flag = join(tmpdir(), `freigeben-${process.pid}`);
  rmSync(flag, { force: true });
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-Command", `for ($i = 0; -not $f -and $i -lt 20; $i++) { try { $f = [IO.File]::Open($env:CS_FILE, 'Open', 'Read', 'Read') } catch { Start-Sleep -Milliseconds 250 } }; if (-not $f) { exit 1 }; [Console]::Out.WriteLine('GESPERRT'); for ($i = 0; $i -lt 900 -and -not (Test-Path $env:CS_FLAG); $i++) { Start-Sleep -Milliseconds 100 }; $f.Close()`],
    { env: { ...process.env, CS_FILE: file, CS_FLAG: flag }, stdio: ["ignore", "pipe", "inherit"] },
  );
  const ended = new Promise((done) => child.on("exit", done));
  await new Promise((done, fail) => {
    child.stdout.on("data", (chunk) => String(chunk).includes("GESPERRT") && done());
    child.on("exit", () => fail(new Error("Testaufbau: Die Datei ließ sich nicht sperren")));
  });
  return async () => {
    writeFileSync(flag, "");
    await ended;
  };
}

/// The window's own close button, as the window manager sends it, to the
/// windows of the tested app only. Returns what was found.
export function closeWindow(app) {
  if (windows) return pressClose(app.s.child) ? "Hauptfenster" : "";
  return execFileSync(python, ["-I", "-c", `
import os, sys
from Xlib import X, display
from Xlib.protocol import event
d = display.Display()
pid, wm, delete = (d.intern_atom(n) for n in ("_NET_WM_PID", "WM_PROTOCOLS", "WM_DELETE_WINDOW"))
def walk(w):
    yield w
    for c in w.query_tree().children: yield from walk(c)
for w in walk(d.screen().root):
    p, name = w.get_full_property(pid, X.AnyPropertyType), w.get_wm_name()
    if not p or not w.get_full_property(wm, X.AnyPropertyType) or w.get_attributes().map_state != X.IsViewable: continue
    exe = os.path.realpath(f"/proc/{p.value[0]}/exe")
    if exe != sys.argv[1] and not (sys.argv[1].endswith(".AppImage") and "/.mount_" in exe): continue
    print(name)
    w.send_event(event.ClientMessage(window=w, client_type=wm, data=(32, [delete, X.CurrentTime, 0, 0, 0])))
d.sync()
`, realpathSync(app.binary)], { encoding: "utf8" }).trim();
}

/// Waits for the system's save dialog, types `path` and presses Enter.
export async function saveAs(path, picture) {
  if (windows) return answerDialog(`${path}{ENTER}`, picture);
  const desk = (...a) => { try { return execFileSync("xdotool", a, { encoding: "utf8" }).trim(); } catch { return ""; } };
  const found = () => desk("search", "--onlyvisible", "--class", "cronostream").split("\n");
  for (let i = 0; i < 30 && found().length < 2; i++) await sleep(200);
  await sleep(800);
  execFileSync("import", ["-window", "root", picture]);
  desk("windowfocus", found().at(-1));
  desk("key", "ctrl+a");
  desk("type", "--delay", "30", path);
  await sleep(500);
  desk("key", "Return");
}

/// Windows: waits for a dialog of the app (class #32770, which covers file
/// dialogs and questions), photographs the screen, brings the dialog to the
/// front and types `keys` as SendKeys knows them. Returns the texts in it, or
/// null if none came. Without keys it only looks.
export function answerDialog(keys, picture = "", seconds = 8) {
  const said = powershell(
    `Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes;
     Add-Type -Namespace W -Name D -UsingNamespace System.Text, System.Collections.Generic -MemberDefinition @'
       public delegate bool P(IntPtr h, IntPtr l);
       [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
       [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, P p, IntPtr l);
       [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
       [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
       [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
       [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
       [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
       public static IntPtr Find(uint[] pids) { IntPtr hit = IntPtr.Zero; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); var c = new StringBuilder(64); GetClassName(h, c, 64); if (IsWindowVisible(h) && c.ToString() == "#32770" && Array.IndexOf(pids, p) >= 0) { hit = h; return false; } return true; }, IntPtr.Zero); return hit; }
       public static string Text(IntPtr d) { var all = new List<string>(); var t = new StringBuilder(2000); GetWindowText(d, t, 2000); all.Add(t.ToString()); EnumChildWindows(d, (h, l) => { var s = new StringBuilder(2000); GetWindowText(h, s, 2000); if (s.Length > 0) all.Add(s.ToString()); return true; }, IntPtr.Zero); return string.Join(" | ", all); }
'@;
     $d = [IntPtr]::Zero;
     for ($i = 0; $i -lt [int]$env:CS_TRIES -and $d -eq [IntPtr]::Zero; $i++) { Start-Sleep -Milliseconds 200; $d = [W.D]::Find([uint32[]]@(Get-Process cronostream -ErrorAction SilentlyContinue | ForEach-Object Id)) }
     if ($d -ne [IntPtr]::Zero) {
       Start-Sleep -Milliseconds 700;
       if ($env:CS_FILE) { $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $p = New-Object Drawing.Bitmap $b.Width, $b.Height; [Drawing.Graphics]::FromImage($p).CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size); $p.Save($env:CS_FILE) }
       # A question draws its text itself; only the screen readers' interface knows it.
       $all = [Windows.Automation.AutomationElement]::FromHandle($d).FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name } | Where-Object { $_ };
       [Console]::Out.WriteLine('DIALOG ' + (([W.D]::Text($d) + ' | ' + ($all -join ' | ')) -replace '\\s+', ' '));
       if ($env:CS_KEYS) { [void][W.D]::SetForegroundWindow($d); Start-Sleep -Milliseconds 300; [Windows.Forms.SendKeys]::SendWait($env:CS_KEYS) }
     }`,
    { CS_KEYS: keys ?? "", CS_FILE: picture, CS_TRIES: String(seconds * 5) },
  );
  return said.startsWith("DIALOG ") ? said.slice(7) : null;
}

/// Windows: whether a program shows a window with `title` in its name. It is
/// closed again.
export async function openedWindow(title, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
    const hit = powershell(`$p = Get-Process | Where-Object { $_.MainWindowTitle -like ('*' + $env:CS_TITLE + '*') } | Select-Object -First 1; if ($p) { $p.MainWindowTitle; Stop-Process -Id $p.Id -Force }`, { CS_TITLE: title });
    if (hit) return hit;
  }
  return null;
}

/// The mark Windows gives files from the internet, or null.
export function zoneOf(file) {
  try {
    return readFileSync(`\\\\?\\${file}:Zone.Identifier`, "utf8");
  } catch {
    return null;
  }
}
