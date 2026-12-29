// End-to-end check of "Ordner aufräumen" (src-tauri/src/folder_tidy.rs) on a
// copy of an existing stream, ideally one from before the folder schemes:
// tidies it in the app, checks every file by its fingerprint, imports a file,
// switches the scheme and lets an older backup follow. Same build and setup
// as csp-check.mjs, then:
//   xvfb-run -a node scripts/e2e/folders-check.mjs [--stream <folder>] [--binary <path>] [--keep]
// The folder given is only read; everything happens on a copy. Without one, a
// stream of stand-ins is made.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { photo } from "./harness.mjs";
import { filesBelow, openedWindow, windows } from "./system.mjs";
import { Session, defaultBinary, sleep, startDriver } from "./webdriver.mjs";

const args = process.argv.slice(2);
const keep = args.includes("--keep");
const binary = args.includes("--binary") ? args[args.indexOf("--binary") + 1] : defaultBinary();

if (!existsSync(binary)) {
  console.error(`folders-check: no build at ${binary} (see the comment at the top of csp-check.mjs)`);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "cronostream-e2e-folders-"));
const env = {};
for (const [name, dir] of [["XDG_CONFIG_HOME", "config"], ["XDG_DATA_HOME", "data"], ["XDG_CACHE_HOME", "cache"]]) {
  env[name] = join(work, dir);
  mkdirSync(env[name], { recursive: true });
}

// Stands in for the desktop's xdg-open and notes what it was given, with its
// environment: nothing an AppImage sets for itself may get there, it makes the
// program started die without a word. An AppImage brings the real thing, for
// other builds a few variables are made up.
const opened = join(work, "geoeffnet.txt");
const appDir = join(work, "appdir");
mkdirSync(join(work, "bin"));
if (!windows) writeFileSync(join(work, "bin", "xdg-open"), `#!/bin/sh\n{ echo "$1"; env; } > '${opened}.neu' && mv '${opened}.neu' '${opened}'\n`, { mode: 0o755 });
env.PATH = `${join(work, "bin")}:${process.env.PATH}`;
if (!binary.endsWith(".AppImage")) Object.assign(env, { APPDIR: appDir, PYTHONHOME: appDir, LD_LIBRARY_PATH: appDir });

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const { stop, base } = await startDriver({ env, log: join(work, "driver.log") });
let s;
try {
  s = await Session.create(base, binary);
  await s.setTimeouts(30000);
  const shot = async (name) => writeFileSync(join(work, `${name}.png`), await s.screenshot());
  await s.waitFor(`return document.body.innerText.includes("Stream")`, 15000);

  // The stream names its folders in the language set when it is made.
  await s.exec(`localStorage.setItem("cronostream.language", "de"); location.reload();`);
  await sleep(1500);
  await s.waitFor(`return document.body.innerText.includes("Stream")`, 15000);
  const path = join(work, "projects", "Kopie");
  if (args.includes("--stream")) cpSync(args[args.indexOf("--stream") + 1], path, { recursive: true });
  else {
    // A stream of stand-ins, in another scheme than the one chosen below.
    mkdirSync(join(work, "projects"), { recursive: true });
    const one = readFileSync(photo(join(work, "muster.jpg"), "olive"));
    mkdirSync(join(work, "vorlagen"));
    const made = Array.from({ length: 60 }, (_, i) => {
      const file = join(work, "vorlagen", i % 6 ? `Foto ${i} Ä.jpg` : `Notiz ${i}.txt`);
      writeFileSync(file, i % 6 ? Buffer.concat([one, Buffer.from(String(i))]) : `Notiz ${i}`);
      const date = new Date(Date.UTC(2005 + (i % 12), i % 11, 1 + (i % 27), 10));
      utimesSync(file, date, date);
      return file;
    });
    await s.invoke("create_project", { name: "Kopie", parentPath: join(work, "projects") });
    await s.invoke("add_items", { paths: made });
    await s.invoke("tidy_folders", { scheme: "year_month_day", dateInName: false, operationId: "vorher" });
    rmSync(join(path, "cronostream-folders-log.txt"), { force: true });
    await s.invoke("close_current_project");
  }
  const filesIn = (root) =>
    filesBelow(join(root, "originals"));
  const openStream = async (p) => {
    await s.invoke("open_project", { path: p, force: true });
    const moved = await s.invoke("check_project_relocation");
    if (moved) await s.invoke("relocate_project_paths", { oldRoot: moved.oldRoot });
  };
  const archive = async () => {
    const r = await s.invoke("check_archive", { deep: true, operationId: "archiv" });
    return { items: r.itemsChecked, missing: r.missingFilesCount, thumbs: r.missingThumbnailsCount, stray: r.strayFilesCount, changed: r.changedFilesCount };
  };
  const clean = (r) => r.items > 0 && r.missing + r.thumbs + r.stray + r.changed === 0;
  const waitFor = async (test, ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const value = test();
      if (value) return value;
      await sleep(300);
    }
    return null;
  };

  await openStream(path);
  const start = await archive();
  check("Ausgangsstand vollständig, Fingerabdrücke angelegt", clean(start), JSON.stringify(start));
  const count = filesIn(path).length;

  // A backup from before the tidy.
  const backups = join(work, "backups");
  mkdirSync(backups);
  await s.invoke("start_backup", { destinationParent: backups });
  const backupName = await waitFor(() => readdirSync(backups).find((n) => n.includes("-Backup-") && !n.endsWith(".partial")));
  const backup = join(backups, backupName ?? "fehlt");
  await sleep(1000);

  // The tidy itself, by hand in the app.
  await s.invoke("set_default_project", { path, enabled: true });
  await s.invoke("close_current_project");
  await s.exec(`localStorage.setItem("cronostream.welcome.hidden", "1");
                localStorage.setItem("cronostream.desktopSetup.offered", "1");
                localStorage.setItem("cronostream.language", "de");
                localStorage.setItem("cronostream.onboarding.zoomHintShown", "1");
                location.reload();`);
  const tiles = `return document.querySelectorAll(".timeline-tile").length;`;
  check("Zeitleiste geladen", (await s.waitFor(tiles, 45000)) > 0);
  await s.exec(`document.querySelector("button[aria-label='Verwalten']").click();`);
  await s.waitFor(`return document.querySelector(".file-browser__tab")`);
  await s.exec(`[...document.querySelectorAll(".file-browser__tab")].find((b) => b.innerText.includes("Ordner aufräumen")).click();`);
  // Only with the stream's own scheme marked is the page there for good.
  await s.waitFor(args.includes("--stream") ? `return document.querySelector('input[name="folder-scheme"]')` : `return document.querySelector(".folders-tab__current")`);
  if (!args.includes("--stream")) await s.exec(`document.querySelectorAll('input[name="folder-scheme"]')[0].click(); const d = document.querySelector(".folders-tab input[type=checkbox]"); if (d && !d.checked) d.click();`);
  await s.waitFor(`return document.querySelector(".folders-tab .btn--primary:not(:disabled)")`);
  const shown = await s.waitFor(`return document.querySelector(".folders-tab__preview")?.innerText;`);
  check("Vorschau erscheint", shown?.includes("Dateien werden"), shown?.replace(/\n/g, " | "));
  await shot("01-vorschau");
  await s.exec(`document.querySelector(".folders-tab .btn--primary").click();`);
  const done = await s.waitFor(`return document.querySelector(".folders-tab .archive-tab__report")?.innerText;`, 30000);
  await sleep(1000);
  await shot("02-bericht");
  const after = filesIn(path);
  const logFile = join(path, "cronostream-folders-log.txt");
  const inView = await s.exec(`const box = document.querySelector(".folders-tab");
    const visible = (e) => { const r = e.getBoundingClientRect(), b = box.getBoundingClientRect(); return r.top >= b.top - 1 && r.bottom <= b.bottom + 1; };
    const report = visible(document.querySelector(".folders-tab .archive-tab__report"));
    box.scrollTop = box.scrollHeight;
    return { report, end: visible(box.lastElementChild) || box.lastElementChild.getBoundingClientRect().bottom <= box.getBoundingClientRect().bottom, scrolls: box.scrollHeight > box.clientHeight };`);
  check("Bericht kommt ins Bild, bis zum Ende scrollbar", inView.report && inView.end && inView.scrolls, JSON.stringify(inView));
  await shot("02b-unten");
  await s.exec(`[...document.querySelectorAll(".folders-tab .btn")].find((b) => b.innerText === "Log öffnen").click();`);
  if (windows) {
    const editor = await openedWindow("cronostream-folders-log");
    check("Log öffnen startet das Programm für Textdateien", editor, editor ?? "kein Fenster");
  }
  const handed = windows ? "" : await waitFor(() => existsSync(opened) && readFileSync(opened, "utf8"), 5000);
  const [openedFile, ...openedEnv] = (handed || "").split("\n");
  // PWD is written by the stand-in's own shell.
  const leaked = openedEnv.filter((l) => !l.startsWith("PWD=")).filter((l) => l.includes("/.mount_") || l.includes(appDir) || /^(LD_LIBRARY_PATH|PYTHONHOME)=/.test(l));
  if (!windows) check("Log öffnen reicht die Datei ans System weiter, ohne Reste der App-Umgebung", openedFile === join(path, "cronostream-folders-log.txt") && openedEnv.length > 5 && leaked.length === 0, leaked.join(" | ") || openedFile || "nichts angekommen");
  const logged = existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter((l) => l.includes("  →  ")).length : 0;
  const logShown = await s.exec(`return document.querySelectorAll(".folders-tab__log > div").length;`);
  check("Log vollständig, im Reiter sichtbar und zu öffnen", logged === count && logShown === Math.min(count, 200) && done?.includes("Log öffnen"), `${logged} Zeilen in der Datei, ${logShown} im Reiter`);
  check("Aufgeräumt, keine Datei zu viel oder zu wenig", done?.includes("verschoben") && after.length === count, `${done} | ${count} → ${after.length}`);
  console.log(after.map((f) => `        ${f}`).join("\n"));
  check("Alle Namen nach Schema", after.every((f) => /^[^/]+\/\d{4}\/\d{2}\/\d{4}-\d{2}-\d{2}_/.test(f)));
  const tidied = await archive();
  check("Inhalte unverändert (Fingerabdruck)", clean(tidied) && tidied.items === start.items, JSON.stringify(tidied));

  await s.exec(`document.querySelector(".file-browser .btn--primary").click();`);
  await sleep(3000);
  await shot("03-zeitleiste");
  const broken = await s.exec(`return [...document.images].filter((i) => i.complete && i.naturalWidth === 0).length;`);
  check("Zeitleiste danach ohne kaputte Bilder", (await s.exec(tiles)) > 0 && broken === 0, `${broken} kaputt`);

  // New files follow the scheme; the same name twice stays two files.
  for (const [dir, color] of [["a", "teal"], ["b", "red"]]) {
    mkdirSync(join(work, dir));
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=${color}:size=160x120`, "-frames:v", "1", join(work, dir, "nachtrag.jpg")]);
  }
  await s.invoke("add_items", { paths: [join(work, "a", "nachtrag.jpg"), join(work, "b", "nachtrag.jpg")] });
  const added = filesIn(path).filter((f) => f.includes("nachtrag"));
  check("Neue Dateien im Schema, gleicher Name doppelt möglich", added.length === 2 && added.every((f) => f.startsWith("Fotos/")), added.join(", "));

  // The old backup follows instead of holding everything twice.
  await s.invoke("start_backup_update", { backupPath: backup });
  await waitFor(() => existsSync(join(backup, "cronostream.db.vor-aktualisierung")) && !existsSync(join(backup, ".cronostream-update.partial")));
  await sleep(1500);
  check("Sicherung zieht mit, nichts doppelt", JSON.stringify(filesIn(backup)) === JSON.stringify(filesIn(path)), `${filesIn(backup).length} Dateien`);

  for (const [scheme, dateInName] of [["year_month_day", false], ["type_year", true], ["year_month", true]]) {
    const r = await s.invoke("tidy_folders", { scheme, dateInName, operationId: scheme });
    const state = await archive();
    check(`Wechsel auf ${scheme}`, r.failedCount === 0 && clean(state) && filesIn(path).length === count + 2, `${r.moved} verschoben, z. B. ${filesIn(path)[0]}`);
  }

  // The emergency brake: a file sits where the photo folder should go, so
  // photo after photo fails. It must stop by itself and lose nothing.
  const openTab = async () => {
    await s.exec(`document.querySelector("button[aria-label='Verwalten']").click();`);
    await s.waitFor(`return document.querySelector(".file-browser__tab")`);
    await s.exec(`[...document.querySelectorAll(".file-browser__tab")].find((b) => b.innerText.includes("Ordner aufräumen")).click();`);
    await s.waitFor(`return document.querySelector(".folders-tab__preview")`);
    await s.exec(`document.querySelectorAll('input[name="folder-scheme"]')[1].click();`);
    await s.waitFor(`return document.querySelector(".folders-tab .btn--primary:not(:disabled)")`);
  };
  const runTab = async () => {
    await s.exec(`document.querySelector(".folders-tab .btn--primary").click();`);
    await sleep(300);
    return s.waitFor(`return document.querySelector(".folders-tab .archive-tab__report")?.innerText;`, 30000);
  };
  await openTab();
  const blocker = join(path, "originals", "Fotos");
  writeFileSync(blocker, "x");
  const braked = await runTab();
  await sleep(500);
  await shot("04-notbremse");
  rmSync(blocker);
  const afterBrake = await archive();
  check("Notbremse hält an und verliert nichts", braked?.includes("Angehalten: 10 Dateien hintereinander") && clean(afterBrake), braked?.split("\n").slice(0, 3).join(" | "));
  await s.waitFor(`return document.querySelector(".folders-tab .btn--primary:not(:disabled)")`);
  const resumed = await runTab();
  const atEnd = await archive();
  check("Danach erledigt erneutes Aufräumen den Rest", !resumed?.includes("Angehalten") && clean(atEnd) && filesIn(path).every((f) => /^[^/]+\/\d{4}\/\d{4}-/.test(f)), resumed?.split("\n")[0]);
  await s.invoke("close_current_project");
  await openStream(backup);
  const inBackup = await archive();
  check("Sicherung für sich vollständig", clean(inBackup) && inBackup.items === start.items + 2, JSON.stringify(inBackup));
} catch (e) {
  check("Ablauf", false, e.message);
  try {
    writeFileSync(join(work, "fehler.png"), await s.screenshot());
  } catch {
    // no session left to take one
  }
} finally {
  await s?.close().catch(() => {});
  stop();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} bestanden. Screenshots: ${work}`);
if (failed.length === 0 && !keep) rmSync(work, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
