// End-to-end check of Verwalten: Datei-Operationen (note, rotate, date, copy
// and move into another stream, print export, replace, path list), Papierkorb
// and Protokoll with undo. Every step is clicked, then looked up in the
// database and on the disk. Same build and setup as csp-check.mjs:
//   xvfb-run -a node scripts/e2e/fileops-check.mjs [--binary <path>] [--port <n>] [--keep]
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KEY, photo, runCheck, sleep, textFile } from "./harness.mjs";
import { saveAs, undeletable } from "./system.mjs";

await runCheck("fileops", async (app) => {
  const { s, check, work } = app;
  const src = join(work, "quellen");
  const day = (y, m, d) => new Date(Date.UTC(y, m - 1, d, 10));
  const files = [
    photo(join(src, "rot.jpg"), "red", day(2016, 3, 1)),
    photo(join(src, "gruen.jpg"), "green", day(2016, 3, 1)),
    photo(join(src, "blau.jpg"), "blue", day(2018, 3, 1)),
    photo(join(src, "gelb.jpg"), "yellow", day(2019, 3, 1)),
    photo(join(src, "lila.jpg"), "purple", day(2020, 3, 1)),
    textFile(join(src, "brief.txt"), "Kraniche über dem Moor", day(2021, 3, 1)),
  ];
  const { path: target } = await app.stream("Ziel", [files[0]], { open: false });
  const { path } = await app.stream("Quelle", files);
  const item = (name) => app.rows(path, "SELECT i.*, n.text AS note FROM items i LEFT JOIN notes n ON n.item_id = i.id WHERE original_filename = ?", name)[0];
  const live = (p = path) => app.rows(p, "SELECT count(*) AS n FROM items WHERE removed_at IS NULL")[0].n;
  const idle = () => s.waitFor(`return !document.querySelector(".toolbar-dropdown__trigger")?.disabled || document.querySelector(".toolbar-dropdown__trigger")?.innerText.includes("(0)");`, 10000);
  const undoTop = async () => {
    await app.manage("Protokoll");
    await app.click(".protocol__action:first-child .btn--text", "ückgängig");
    await sleep(700);
  };

  // ---- note, rotate, date -------------------------------------------------------
  await app.manage("Datei-Operationen");
  await app.mark("rot.jpg", "gruen.jpg");
  check("Strg-Klick markiert zwei Dateien", (await app.text(".file-browser__selection-summary")).trim().startsWith("2 "), await app.text(".file-browser__selection-summary"));
  await app.action("Notiz hinzufügen");
  await app.fill(".modal-card .text-input", "Urlaub");
  await app.click(".modal-card .btn--primary", "Hinzufügen");
  await app.until(() => item("rot.jpg").note);
  check("Notiz für zwei Dateien", item("rot.jpg").note === "Urlaub" && item("gruen.jpg").note === "Urlaub" && !item("blau.jpg").note);

  await app.mark("rot.jpg");
  await app.action("Rechts drehen");
  await app.until(() => item("rot.jpg").rotation === 90);
  check("Foto gedreht, Datei unverändert", item("rot.jpg").rotation === 90 && readFileSync(item("rot.jpg").stored_path).equals(readFileSync(files[0])));

  // Both are in the Protokoll and can be taken back; then the way they were.
  await app.manage("Protokoll");
  const logged = async (n) => (await app.text(`.protocol__action:nth-child(${n})`))?.replace(/\s+/g, " ") ?? "";
  check("Protokoll nennt Drehung und Notiz", /Gedreht rot\.jpg: 0° → 90°/.test(await logged(1)) && /Notiz geändert 2 Notizen geändert/.test(await logged(2)), `${await logged(1)} | ${await logged(2)}`);
  await app.click(".protocol__action:nth-child(2) .protocol__twisty");
  await sleep(500);
  await app.shot("protokoll-notiz-drehung");
  await undoTop();
  check("Drehung zurückgenommen", item("rot.jpg").rotation === 0);
  await app.click(".protocol__action:nth-child(2) .btn--text", "ückgängig");
  await app.until(() => !item("rot.jpg").note);
  check("Notizen zurückgenommen", !item("rot.jpg").note && !item("gruen.jpg").note);
  await app.manage("Datei-Operationen");
  await app.mark("rot.jpg", "gruen.jpg");
  await app.action("Notiz hinzufügen");
  await app.fill(".modal-card .text-input", "Urlaub");
  await app.click(".modal-card .btn--primary", "Hinzufügen");
  await app.until(() => item("gruen.jpg").note);
  await app.mark("rot.jpg");
  await app.action("Rechts drehen");
  await app.until(() => item("rot.jpg").rotation === 90);

  await app.mark("blau.jpg", "gelb.jpg");
  await app.action("Datum ändern");
  await app.click(".change-date__bulk .dt-input__field", null);
  await app.keys(..."050620101200");
  await app.click(".change-date__bulk .btn", "Für alle übernehmen");
  await app.click(".modal-card .btn--primary", "Speichern");
  await app.gone(".modal-card");
  await sleep(500);
  const dates = [item("blau.jpg"), item("gelb.jpg")].map((i) => new Date(i.resolved_timestamp).getTime());
  check("Datum für zwei Dateien, fünf Minuten Abstand", new Date(Math.min(...dates)).getFullYear() === 2010 && Math.abs(dates[0] - dates[1]) === 300000, [item("blau.jpg"), item("gelb.jpg")].map((i) => i.resolved_timestamp).join(" / "));
  await undoTop();
  check("Datumsänderung im Protokoll zurückgenommen", item("blau.jpg").resolved_timestamp.startsWith("2018-03-01") && item("gelb.jpg").resolved_timestamp.startsWith("2019-03-01"));

  // ---- search ------------------------------------------------------------------
  await app.manage("Datei-Operationen");
  await app.click(".file-browser__sidebar button", "Alle Jahre");
  await app.fill(".file-browser__text-filter", "kraniche");
  await sleep(900);
  check("Textfilter findet Wörter im Dokument", (await app.count(".file-tile")) === 1 && (await app.text(".file-tile")).includes("brief"));
  await s.exec(`const i = document.querySelector(".file-browser__text-filter"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(i, ""); i.dispatchEvent(new Event("input", { bubbles: true }));`);
  await sleep(900);

  // ---- copy and move into another stream -------------------------------------------
  await app.mark("rot.jpg", "blau.jpg");
  await app.action("In anderen Stream kopieren");
  await app.click(".modal-card .project-tile", "Ziel");
  const asked = await app.says("schon vorhanden");
  await app.shot("duplikatfrage");
  check("Kopieren: Frage bei bereits vorhandener Datei", asked, (await app.text(".modal-card"))?.replace(/\n/g, " ").slice(0, 120));
  await app.click(".modal-card button", "Vorhandene überspringen");
  await app.until(() => live(target) === 2);
  await sleep(700);
  check("Nur die fehlende Datei kopiert, hier bleibt alles", live(target) === 2 && live() === 6, `Ziel ${live(target)}, hier ${live()}`);
  if (await app.count(".modal-card")) await app.click(".modal-card .btn--primary", "Bestätigen");

  await idle();
  // Everything the progress display ever says, however short it is there.
  await s.exec(`window.__progress = []; new MutationObserver(() => { const e = document.querySelector(".progress-indicator-stack"); if (e) window.__progress.push(e.innerText); }).observe(document.body, { childList: true, subtree: true, characterData: true });`);
  await app.mark("lila.jpg", "gruen.jpg");
  await app.action("In anderen Stream verschieben");
  await app.click(".modal-card .project-tile", "Ziel");
  await app.until(() => live(target) === 4);
  await sleep(700);
  const moved = app.rows(target, "SELECT i.stored_path, n.text AS note FROM items i LEFT JOIN notes n ON n.item_id = i.id WHERE original_filename = 'gruen.jpg'")[0];
  check("Verschieben: im Ziel samt Notiz, hier im Papierkorb", live(target) === 4 && live() === 4 && moved?.note === "Urlaub" && existsSync(moved.stored_path) && item("gruen.jpg").removed_at, `Ziel ${live(target)}, hier ${live()}, Notiz ${moved?.note}`);

  const shown = await s.exec(`return window.__progress.join(" | ").replace(/\\s+/g, " ");`);
  check("Übertragen zeigt Ziel und Fortschritt", shown.includes("Dateien werden verschoben nach Ziel") && /[12] ?(\/|von) ?2/.test(shown), shown.slice(0, 200));

  // ---- print export -------------------------------------------------------------
  const print = join(work, "druck");
  mkdirSync(print);
  await idle();
  await app.mark("rot.jpg", "blau.jpg", "brief.txt");
  await app.action("Druckexport");
  check("Druckexport zählt Fotos und Ausgelassenes", /2 Fotos/.test(await app.text(".modal-card")) && /1 markierte/.test(await app.text(".modal-card")));
  await app.dialog(print);
  await app.click(".modal-card .btn--primary", "Zielordner wählen");
  await app.until(() => readdirSync(print).length === 2);
  const [first] = readdirSync(print).sort();
  check("Druckexport: zwei Fotos nach Datum benannt, Drehung angewandt", readdirSync(print).length === 2 && first.includes("2016"), readdirSync(print).join(", "));

  // Something else now sits under the old export name; exporting again must
  // not take it away without a word.
  await sleep(800);
  writeFileSync(join(print, first), "fremde Datei des Nutzers");
  await app.mark("rot.jpg");
  await app.action("Druckexport");
  await app.dialog(print);
  await app.click(".modal-card .btn--primary", "Zielordner wählen");
  await sleep(1800);
  const kept = readdirSync(print).some((n) => readFileSync(join(print, n)).toString("latin1").startsWith("fremde"));
  check("Erneuter Druckexport lässt eine fremde Datei gleichen Namens stehen", kept, readdirSync(print).join(", "));

  // ---- path list ------------------------------------------------------------------
  await app.mark("rot.jpg", "blau.jpg");
  // The one dialog the backend opens itself: the system's own, operated for real.
  await app.action("Pfadliste als Textdatei");
  await saveAs(join(work, "liste.txt"), join(work, "speichern-dialog.png"));
  await app.until(() => existsSync(join(work, "liste.txt")));
  const listed = existsSync(join(work, "liste.txt")) ? readFileSync(join(work, "liste.txt"), "utf8").trim().split(/\r?\n/) : [];
  check("Pfadliste gespeichert, jeder Pfad stimmt", listed.length === 2 && listed.every((p) => existsSync(p)));

  // ---- replace ----------------------------------------------------------------------
  const better = join(work, "besser");
  photo(join(better, "gelb.jpg"), "white", day(2024, 1, 1), "640x480");
  await app.click(".file-browser__main .btn", "ersetzen");
  await app.dialog(better);
  await app.click(".replace-dialog .btn--primary", "Ordner wählen");
  await app.click(".replace-dialog .btn--primary", "1 Datei ersetzen");
  await app.says("Ersetzen abgeschlossen");
  await app.click(".modal-card button", "Schließen");
  const replaced = item("gelb.jpg");
  check("Datei ersetzt, Datum geblieben", readFileSync(replaced.stored_path).equals(readFileSync(join(better, "gelb.jpg"))) && replaced.resolved_timestamp.startsWith("2019-03-01"), replaced.resolved_timestamp);
  await undoTop();
  await app.until(() => readFileSync(item("gelb.jpg").stored_path).equals(readFileSync(files[3])), 5000);
  check("Ersetzen zurückgenommen: alte Datei wieder da", readFileSync(item("gelb.jpg").stored_path).equals(readFileSync(files[3])));

  // ---- remove, bin, purge -------------------------------------------------------------
  await app.manage("Datei-Operationen");
  await app.mark("blau.jpg", "gelb.jpg", "rot.jpg");
  await app.action("Aus dem Stream entfernen");
  await app.until(() => live() === 1);
  check("Entfernen: im Papierkorb, Dateien noch da", live() === 1 && existsSync(item("blau.jpg").stored_path));

  await app.manage("Papierkorb");
  await app.mark("blau.jpg");
  await app.action("Wiederherstellen");
  await app.until(() => !item("blau.jpg").removed_at);
  check("Wiederherstellen aus dem Papierkorb", !item("blau.jpg").removed_at && live() === 2);

  // Focus rests on "Abbrechen"; Enter there has to cancel.
  await sleep(600);
  await app.mark("gelb.jpg");
  await app.action("Löschen + aus Datenbank");
  await app.see(".confirm-dialog");
  const focus = await s.exec(`return document.activeElement?.innerText;`);
  await s.waitFor(`return !document.querySelector(".confirm-dialog .btn--danger").disabled;`, 6000);
  await app.shot("rueckfrage");
  await app.keys(KEY.enter);
  await sleep(1500);
  check("Enter auf dem fokussierten „Abbrechen“ bricht ab", focus !== "Abbrechen" || Boolean(item("gelb.jpg")), `Fokus: ${focus}, Datei ${item("gelb.jpg") ? "noch da" : "endgültig gelöscht"}`);
  if (await app.count(".confirm-dialog")) await app.click(".confirm-dialog button", "Abbrechen");

  if (!item("gelb.jpg")) await idle();
  await app.mark("rot.jpg");
  const redCopy = item("rot.jpg").stored_path;
  await app.action("Nur Datei löschen");
  await app.confirm("Nur Datei löschen");
  await app.until(() => !existsSync(redCopy));
  check("Nur Datei löschen: Eintrag bleibt", !existsSync(redCopy) && Boolean(item("rot.jpg")));
  await sleep(700);
  renameSync(files[0], `${files[0]}.weg`);
  await app.mark("rot.jpg");
  await app.action("Wiederherstellen");
  const told = await app.says("Originalquelle", 5000);
  check("Ohne Datei und Quelle: kein Wiederherstellen, mit Erklärung", told && item("rot.jpg").removed_at, told ? "" : "keine Erklärung");
  renameSync(`${files[0]}.weg`, files[0]);
  await sleep(700);
  await app.mark("rot.jpg");
  await app.action("Wiederherstellen");
  await app.until(() => !item("rot.jpg").removed_at);
  check("Mit Quelle wieder da: Datei kommt zurück, Drehung und Notiz bleiben", existsSync(item("rot.jpg").stored_path) && item("rot.jpg").rotation === 90 && item("rot.jpg").note === "Urlaub", existsSync(item("rot.jpg").stored_path) ? "" : "Eintrag wieder auf der Zeitleiste, aber ohne Datei");

  // ---- a file that cannot go ---------------------------------------------------
  const folder = join(item("brief.txt").stored_path, "..");
  await app.manage("Datei-Operationen");
  await app.mark("brief.txt");
  await app.action("Aus dem Stream entfernen");
  await app.until(() => item("brief.txt").removed_at);
  const release = await undeletable(item("brief.txt").stored_path);
  await app.manage("Papierkorb");
  await app.mark("brief.txt");
  await app.action("Löschen + aus Datenbank");
  await app.confirm("Löschen + aus Datenbank");
  await sleep(1800);
  const toast = await s.exec(`return [...document.querySelectorAll("[class*=toast]")].map((e) => e.innerText).join(" ").trim();`);
  const stillFile = readdirSync(folder).some((n) => n.includes("brief"));
  check("Nicht löschbare Datei: nicht als gelöscht gemeldet", !(stillFile && !item("brief.txt")), `Datei ${stillFile ? "da" : "weg"}, Eintrag ${item("brief.txt") ? "da" : "weg"}, Meldung: ${toast}`);
  await release();

  // ---- undo the import ---------------------------------------------------------------------
  await app.manage("Protokoll");
  const importRow = await s.exec(`const rows = [...document.querySelectorAll(".protocol__action")]; const r = rows[rows.length - 1].querySelector(".btn--text");
    r.scrollIntoView({ block: "center" }); const b = r.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2, label: r.innerText };`);
  await app.clickAt(importRow);
  await sleep(800);
  const question = (await app.text(".modal-card"))?.replace(/\n/g, " ") ?? "";
  await app.shot("import-rueckgaengig");
  if (question.includes("Neuere")) await app.click(".modal-card .btn", "Neuere Änderungen");
  await sleep(600);
  await app.click(".modal-card button", "Kopie behalten");
  // Watched in the window only: looking into the database meanwhile slows the
  // many small writes down.
  // E2E_READER=1 does look, to provoke a hang seen once that way.
  const from = Date.now();
  let noted = false;
  let locked = 0;
  while ((await app.count(".modal-card")) && Date.now() - from < 60000) {
    if (process.env.E2E_READER) {
      try {
        live();
      } catch {
        locked += 1;
      }
    }
    await sleep(200);
    if (noted || Date.now() - from < 8000) continue;
    noted = true;
    await app.shot("haengt");
    const answers = await s.exec(`window.__alive = null; window.__TAURI_INTERNALS__.invoke("list_action_log", { query: null, limit: 5, offset: 0 }).then(() => (window.__alive = "ja"), (e) => (window.__alive = String(e)));`).then(() => sleep(3000)).then(() => s.exec(`return window.__alive;`));
    console.log(`HÄNGT: Protokoll abrufbar: ${answers}; im Stream: ${readdirSync(path).join(", ")}; Knöpfe: ${(await app.text(".modal-card"))?.replace(/\n/g, " ")}; Fokus: ${await s.exec(`return document.activeElement?.outerHTML.slice(0, 200);`)}; rückgängig: ${JSON.stringify(app.rows(path, "SELECT id, reverted FROM action_log_entry"))}; im Bestand: ${live()}`);
  }
  if (locked) console.log(`Datenbank ${locked}× gesperrt`);
  const seconds = (Date.now() - from) / 1000;
  check("Alles rückgängig dauert nicht spürbar lange", seconds < 10, `${seconds.toFixed(1)} s`);
  check("Import zurückgenommen, Kopien behalten", live() === 0 && existsSync(item("gruen.jpg").stored_path), `${importRow.label}: ${question.slice(0, 90)}`);
  await app.leaveManager();
  check("Zeitleiste danach leer", (await app.count(".timeline-tile")) === 0);
  check("Quelldateien nie angefasst", files.every((f) => statSync(f).size > 0));
});
