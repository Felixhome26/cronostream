// Runs the end-to-end checks of this folder one after the other against the
// installed app on a throwaway Windows machine (job "Checks" of
// .github/workflows/windows-app-test.yml) and sums them up:
//   node scripts/e2e/windows-all.mjs --installer <setup.exe> --report <folder> [--part csp,mail] [--only mail]
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultBinary } from "./webdriver.mjs";
import { powershell } from "./windows-driver.mjs";

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : "");
if (!(process.platform === "win32" && process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted")) {
  console.error("windows-all: läuft nur auf einem Wegwerf-Rechner von GitHub Actions.");
  process.exit(2);
}

const ALL = ["csp", "mail", "import", "fileops", "folders", "streams", "relocation", "robust", "disk-search", "privacy-diary", "dates", "dialogs", "undo", "timeline", "media-server"];
const list = (name) => option(name).split(/[ ,]+/).filter(Boolean);
const unknown = [...list("--only"), ...list("--part")].filter((name) => !ALL.includes(name));
if (unknown.length) throw new Error(`Unbekannt: ${unknown.join(", ")}. Es gibt: ${ALL.join(", ")}`);
// Of this machine's part, what was asked for.
const mine = (list("--part").length ? list("--part") : ALL).filter((name) => !list("--only").length || list("--only").includes(name));
if (!mine.length) process.exit(0);

const here = dirname(fileURLToPath(import.meta.url));
const report = resolve(option("--report"));
mkdirSync(report, { recursive: true });
execFileSync(resolve(option("--installer")), ["/S"], { timeout: 170000 });
if (!existsSync(defaultBinary())) throw new Error(`Nach dem Installieren fehlt ${defaultBinary()}`);

// GitHub's account holds the rights of a backup program, which passes over
// folders one may not read or write. No user's CronoStream runs like that, so
// this process gives them up, and with it everything it starts.
powershell(
  `Add-Type -Namespace W -Name T -MemberDefinition @'
     [StructLayout(LayoutKind.Sequential, Pack=4)] public struct P { public uint n; public long luid; public uint attr; }
     [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint a, bool i, uint pid);
     [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr p, uint a, out IntPtr t);
     [DllImport("advapi32.dll", CharSet=CharSet.Unicode)] static extern bool LookupPrivilegeValue(string s, string n, out long l);
     [DllImport("advapi32.dll", SetLastError=true)] static extern bool AdjustTokenPrivileges(IntPtr t, bool all, ref P p, uint l, IntPtr a, IntPtr b);
     public static int Drop(uint pid, string name) { IntPtr t; if (!OpenProcessToken(OpenProcess(0x400, false, pid), 0x28, out t)) return -1; var p = new P { n = 1, attr = 0 }; LookupPrivilegeValue(null, name, out p.luid); AdjustTokenPrivileges(t, false, ref p, 0, IntPtr.Zero, IntPtr.Zero); return Marshal.GetLastWin32Error(); }
'@;
   foreach ($name in 'SeBackupPrivilege', 'SeRestorePrivilege') { $r = [W.T]::Drop([uint32]$env:CS_PID, $name); if ($r -ne 0) { throw "$name $r" } }`,
  { CS_PID: String(process.pid) },
);
console.log(spawnSync("whoami.exe", ["/priv"], { encoding: "utf8" }).stdout.split(/\r?\n/).filter((l) => /Backup|Restore/.test(l)).join("\n"));

// Not the usual temporary folder: its name there is a short one
// (RUNNER~1), and it lies under AppData, where nobody keeps photos.
const temp = join(homedir(), "e2e");
const summary = join(report, "zusammenfassung.md");
writeFileSync(summary, "## Bedientests unter Windows\n");
let failed = 0;
for (const [round, name] of mine.entries()) {
  const label = mine.indexOf(name) === round ? name : `${name}-${round + 1}`;
  rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  mkdirSync(temp, { recursive: true });
  const from = Date.now();
  const run = spawnSync(process.execPath, [join(here, `${name}-check.mjs`), "--keep"], { env: { ...process.env, TEMP: temp, TMP: temp }, encoding: "utf8", timeout: 10 * 60000, maxBuffer: 1 << 26 });
  const output = `${run.stdout}\n${run.stderr}${run.error ? `\nFAIL  ${run.error.message}` : ""}`;
  spawnSync("taskkill.exe", ["/IM", "cronostream.exe", "/T", "/F"], { stdio: "ignore" });
  spawnSync("taskkill.exe", ["/IM", "msedgedriver.exe", "/T", "/F"], { stdio: "ignore" });
  const lines = output.split(/\r?\n/);
  const good = lines.filter((l) => /^(ok|FIXED)\s/.test(l)).length;
  const bad = lines.filter((l) => /^FAIL\s/.test(l));
  const ok = run.status === 0;
  if (!ok) failed += 1;
  console.log(`\n==== ${label}: ${ok ? "bestanden" : "GESCHEITERT"} (${Math.round((Date.now() - from) / 1000)} s)\n${output.trim()}`);
  appendFileSync(summary, `\n### ${ok ? "✅" : "❌"} ${label}: ${good} bestanden, ${bad.length} gescheitert\n${bad.map((l) => `- ${l.slice(4).trim().replace(/[<>`]/g, " ").slice(0, 600)}`).join("\n")}\n`);
  writeFileSync(join(report, `${label}.log`), output);
  for (const e of readdirSync(temp, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith("cronostream-e2e"))) {
    mkdirSync(join(report, label), { recursive: true });
    for (const file of readdirSync(join(temp, e.name)).filter((n) => /\.png$|^driver\.log$/.test(n))) copyFileSync(join(temp, e.name, file), join(report, label, file));
  }
}
console.log(`\n${readFileSync(summary, "utf8")}`);
process.exit(failed ? 1 : 0);
