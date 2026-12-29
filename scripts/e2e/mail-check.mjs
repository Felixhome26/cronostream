// End-to-end check of mails and their attachments: shown with their pictures,
// nothing fetched from the internet, attachments unpacked under safe names,
// marked as coming from the internet (Windows), and a question before one that
// can run commands is opened. The question is the system's own; on Linux the
// check stops short of it, there is nothing there to operate it with. Same
// build and setup as csp-check.mjs:
//   xvfb-run -a node scripts/e2e/mail-check.mjs [--binary <path>] [--port <n>] [--keep]
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";
import { KEY, photo, runCheck, sleep } from "./harness.mjs";
import { answerDialog, appFolders, closeWindow, openedWindow, windows, zoneOf } from "./system.mjs";

await runCheck("mail", async (app) => {
  const { s, check, work } = app;
  const src = join(work, "post");
  mkdirSync(src, { recursive: true });
  const picture = readFileSync(photo(join(work, "bild.jpg"), "red", null, "40x40")).toString("base64");

  // Stands in for a sender who wants to know when the mail is read.
  const asked = [];
  const tracker = createServer((request, response) => (asked.push(request.url), response.end())).listen(0, "127.0.0.1");
  await new Promise((done) => tracker.on("listening", done));
  const spy = `http://127.0.0.1:${tracker.address().port}`;

  const attached = [
    ["Rechnung März.txt", "Summe: 12,50 Euro"],
    ["Rechnung.pdf.bat", "@echo lief > \"%TEMP%\\e2e-lief.txt\"\r\n"],
    ["Tabelle.xlsm", "PK"],
    ["..\\..\\..\\ausbruch.txt", "darf nicht heraus"],
    ["../../../ausbruch2.txt", "darf nicht heraus"],
    ["CON.txt", "ein Gerätename unter Windows"],
    ["foto\u202Egpj.exe", "MZ"],
    ["a:b?.txt", "Zeichen, die Windows nicht erlaubt"],
  ];
  const word = (text) => `=?utf-8?B?${Buffer.from(text).toString("base64")}?=`;
  const mail = [
    `From: ${word("Jörg Müller")} <joerg@example.com>`, "To: ich@example.com", "Cc: zweite@example.com", `Subject: ${word("Grüße aus Köln")}`,
    "Date: Tue, 01 Mar 2016 10:00:00 +0100", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="aussen"', "",
    "--aussen", 'Content-Type: multipart/related; boundary="innen"', "",
    "--innen", "Content-Type: text/html; charset=utf-8", "",
    `<html><head><link rel="stylesheet" href="${spy}/stil.css"></head><body><h1>Schöne Grüße</h1><img src="cid:rot"><img src="${spy}/gelesen.gif"><iframe src="${spy}/rahmen"></iframe><script>document.title = "Skript lief"; fetch("${spy}/skript")</script><a href="https://example.com/">Verweis</a></body></html>`,
    "--innen", "Content-Type: image/jpeg", "Content-ID: <rot>", "Content-Disposition: inline", "Content-Transfer-Encoding: base64", "", picture, "--innen--",
    ...attached.flatMap(([name, content]) => ["--aussen", `Content-Type: application/octet-stream; name="${word(name)}"`, `Content-Disposition: attachment; filename="${word(name)}"`, "Content-Transfer-Encoding: base64", "", Buffer.from(content).toString("base64")]),
    "--aussen--", "",
  ].join("\r\n");
  const file = join(src, "Grüße.eml");
  writeFileSync(file, mail);
  utimesSync(file, new Date(2020, 1, 1), new Date(2020, 1, 1));

  const { path, added } = await app.stream("Post", [file]);
  const item = app.rows(path, "SELECT * FROM items")[0];
  check("Mail aufgenommen, Datum aus der Mail", added.added.length === 1 && new Date(item.resolved_timestamp).getTime() === Date.UTC(2016, 2, 1, 9), item?.resolved_timestamp);
  check("Suche findet Wörter mit Umlaut im Text", JSON.stringify(await s.invoke("search_items", { query: "schöne grüße", from: null, to: null })).includes(item.id));

  // ---- the view --------------------------------------------------------------------
  await app.click(".timeline-tile");
  await app.see(".viewer-card__email-attachments");
  await sleep(1500);
  await app.shot("mail");
  const card = (await app.text(".viewer-overlay")) ?? "";
  check("Betreff und Absender lesbar", card.includes("Grüße aus Köln") && card.includes("Jörg Müller"), card.replace(/\n/g, " ").slice(0, 160));
  const html = await s.exec(`return document.querySelector("iframe[srcdoc]")?.getAttribute("srcdoc") ?? "";`);
  check("Eingebettetes Bild ist in der Ansicht", html.includes("data:image/jpeg;base64,") && !html.includes("cid:rot"), `${html.length} Zeichen`);
  check("Beim Ansehen nichts aus dem Internet geladen, kein Skript gelaufen", asked.length === 0 && !(await s.exec(`return document.title;`)).includes("Skript"), asked.join(", "));
  // The picture shown in the text is listed too, in front of the others.
  check("Alle Anhänge aufgelistet", (await app.count(".viewer-card__email-attachment")) === attached.length + 1, `${await app.count(".viewer-card__email-attachment")} von ${attached.length + 1}`);

  // ---- unpacking -----------------------------------------------------------------------
  const home = join(appFolders(app.env).cache, "attachments");
  const unpacked = [];
  for (const index of attached.keys()) unpacked.push(await s.invoke("extract_item_email_attachment", { id: item.id, index: index + 1 }).catch((e) => `Fehler: ${e.message}`));
  const strays = unpacked.filter((p) => dirname(dirname(p)) !== home || !existsSync(p));
  check("Jeder Anhang liegt in seinem Ordner im Zwischenspeicher, keiner bricht aus", strays.length === 0, strays.join(" | "));
  const wrong = unpacked.filter((p, i) => !existsSync(p) || readFileSync(p, "utf8") !== attached[i][1]);
  check("Inhalt der Anhänge unverändert", wrong.length === 0, wrong.map((p) => basename(p)).join(", "));
  check("Kein Name täuscht mit umgekehrter Schreibrichtung", unpacked.every((p) => !/[\u202A-\u202E\u2066-\u2069]/.test(p)), unpacked.map((p) => basename(p)).join(" | "));
  if (windows) {
    const unmarked = unpacked.filter((p) => !/ZoneId=3/.test(zoneOf(p) ?? ""));
    check("Windows weiß bei jedem Anhang, dass er aus dem Internet kommt", unmarked.length === 0, unmarked.map((p) => basename(p)).join(", "));
  }

  // ---- opening ---------------------------------------------------------------------------
  if (windows) {
    const open = (name) => app.click(".viewer-card__email-attachment", name);
    const proof = join(process.env.TEMP, "e2e-lief.txt");
    await open("Rechnung.pdf.bat");
    const program = answerDialog("{ESC}", join(work, "rueckfrage-programm.png"));
    await sleep(2500);
    check("Skript im Anhang: Rückfrage, und Abbrechen startet nichts", /kann beim Öffnen Befehle ausführen/.test(program ?? "") && !existsSync(proof), program ?? "keine Rückfrage");
    await open("Tabelle.xlsm");
    const macros = answerDialog("{ESC}", join(work, "rueckfrage-makros.png"));
    check("Dokument mit Makros: Rückfrage", /Makros/.test(macros ?? ""), macros ?? "keine Rückfrage");
    await sleep(500);
    await open("Rechnung März.txt");
    const editor = await openedWindow("Rechnung März");
    check("Harmloser Anhang öffnet sich ohne Rückfrage", editor, editor ?? answerDialog("{ESC}", join(work, "unerwartet.png"), 1) ?? "kein Fenster");
  }
  await app.keys(KEY.escape);

  // Taken away again when the app is closed.
  // WebDriver would kill the app on Linux.
  if (windows) await s.close();
  else closeWindow(app);
  check("Beim Beenden sind die ausgepackten Anhänge weg", await app.until(() => !existsSync(home), 6000), existsSync(home) ? "noch da" : "");
  tracker.close();
});
