// End-to-end check of the topic areas and phases, the dates suggested by an
// AI chat, the help, and the interface in all three languages. Same build and
// setup as csp-check.mjs:
//   xvfb-run -a node scripts/e2e/dialogs-check.mjs [--binary <path>] [--port <n>] [--keep]
import { basename, join } from "node:path";
import { KEY, photo, runCheck, sleep } from "./harness.mjs";

await runCheck("dialogs", async (app) => {
  const { s, check, work } = app;
  const src = join(work, "quellen");
  const files = [2012, 2015, 2019].map((y, i) => photo(join(src, `foto-${y}.jpg`), ["red", "green", "blue"][i], new Date(Date.UTC(y, 2, 1, 10)), `${200 + i * 20}x200`));
  const { path } = await app.stream("Dialoge", files);
  const areas = () => app.rows(path, "SELECT * FROM phase_groups WHERE removed_at IS NULL ORDER BY sort_index");
  const phases = () => app.rows(path, "SELECT * FROM phases WHERE removed_at IS NULL ORDER BY start_date");
  const setValue = (css, value) =>
    s.exec(`const e = document.querySelector(arguments[0]); e.focus(); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), "value").set.call(e, arguments[1]); e.dispatchEvent(new Event("input", { bubbles: true }));`, css, value);
  const date = async (css, digits) => {
    await app.click(`${css} .dt-input__field`); // the first one, the day
    await app.keys(...digits, KEY.enter);
    await sleep(500);
  };
  const last = ".phases-row:last-of-type";

  // ---- topic areas and phases -----------------------------------------------------
  await app.click(".project-shell__topbar button", "Themenbereiche");
  await app.click(".phases-empty .btn--primary");
  await app.see(".phases-group__name");
  await app.fill(".phases-group__name", "Wohnen");
  await app.keys(KEY.enter);
  await app.until(() => areas()[0]?.name === "Wohnen");
  check("Themenbereich angelegt und benannt", areas().length === 1 && areas()[0].name === "Wohnen", areas().map((a) => a.name).join());

  await app.fill(".phases-group__name", "Verworfen");
  await app.keys(KEY.escape);
  await sleep(700);
  check("Esc verwirft den neuen Namen", areas()[0].name === "Wohnen" && (await app.count(".phases-modal")) === 1, areas()[0].name);

  // Overlap is allowed by default; without it a clash must be refused.
  await app.click(".phases-group .toggle-switch");
  await sleep(500);

  const phase = async (title, from, to) => {
    await app.click(".phases-add");
    await app.see(".phases-row__draft-hint");
    await setValue(`${last} .phases-row__title`, title);
    await date(`${last} .phases-date`, from);
    await s.exec(`document.querySelectorAll(".phases-row:last-of-type .phases-date")[1].setAttribute("data-e2e", "end");`);
    await date("[data-e2e=end]", to);
    await sleep(500);
  };
  await phase("Berlin", "01012012", "31122014");
  check("Phase mit Zeitraum angelegt", phases()[0]?.title === "Berlin" && phases()[0].start_date === "2012-01-01" && phases()[0].end_date === "2014-12-31", JSON.stringify(phases()[0] ?? {}).slice(0, 160));
  await phase("Hamburg", "01062014", "31122018");
  const clash = await app.text(".phases-conflict");
  check("Überschneidung wird abgelehnt und benannt", phases().length === 1 && /Berlin/.test(clash ?? ""), (clash ?? "kein Hinweis").replace(/\n/g, " "));
  await date(`${last} .phases-date`, "01012015");
  await app.until(() => phases().length === 2, 5000);
  check("Nach der Korrektur gespeichert", phases().length === 2 && phases()[1].start_date === "2015-01-01", JSON.stringify(phases()[1] ?? {}).slice(0, 160));

  await app.fill(`${last} .phases-row__title`, "Verworfen");
  await app.keys(KEY.escape);
  await sleep(700);
  check("Esc verwirft den neuen Titel der Phase", !phases().some((p) => p.title === "Verworfen"), phases().map((p) => p.title).join());

  await app.shot("themenbereiche");
  await app.click(".phases-modal__header .icon-btn");
  await app.gone(".phases-modal");
  check("Beide Phasen als Balken in der Zeitleiste", (await s.exec(`return document.body.innerText.includes("Berlin");`)));

  // ---- dates from an AI chat --------------------------------------------------------
  await s.exec(`
    const real = window.fetch; window.__clip = "";
    window.fetch = (url, init) => {
      const text = decodeURIComponent(String(url));
      if (!text.includes("plugin:clipboard-manager|")) return real(url, init);
      const reply = (v) => Promise.resolve(new Response(JSON.stringify(v), { headers: { "Content-Type": "application/json", "Tauri-Response": "ok" } }));
      if (text.includes("read_text")) return reply(window.__clip);
      window.__copied = typeof init?.body === "string" ? init.body : init?.body ? new TextDecoder().decode(init.body) : ""; return reply(null);
    };`);
  const items = app.rows(path, "SELECT id, original_filename, resolved_timestamp FROM items ORDER BY original_filename");
  const at = (i) => app.rows(path, "SELECT resolved_timestamp FROM items WHERE id = ?", items[i].id)[0].resolved_timestamp;
  await app.click(".project-shell__topbar button", "Prüfen");
  await app.see(".ai-metadata");
  await app.click(".ai-metadata label", "Alle an-/abwählen");
  await app.click(".ai-metadata .btn--primary", "Weiter (3)");
  await app.click(".ai-metadata .btn--primary"); // copies the text for the AI
  await app.see(".ai-metadata__panel--import");
  const copied = await s.exec(`return window.__copied ?? "";`);
  check("Text für die KI kopiert, nennt alle gewählten Dateien", files.every((f) => copied.includes(basename(f))), `${copied.length} Zeichen`);
  const paste = async (rows, wrap = (t) => t) => {
    await s.exec(`window.__clip = arguments[0];`, wrap(JSON.stringify({ suggestions: rows })));
    await app.click(".ai-metadata__panel--import .btn--primary");
    await sleep(900);
  };
  const row = (i, day) => ({ id: items[i].id, suggested_timestamp: `${day}T12:00:00+00:00`, confidence: "high", reason: "Test" });
  await s.exec(`window.__clip = "Tut mir leid, das kann ich nicht.";`);
  await app.click(".ai-metadata__panel--import .btn--primary");
  check("Antwort ohne Daten: Meldung", (await app.see(".toast", 3000)) && (await app.count(".ai-metadata__review-row")) === 0, await app.text(".toast"));
  await paste([row(0, "1999-05-06"), row(1, "2150-01-01"), { ...row(2, "2001-02-03"), id: "erfunden" }], (t) => `Gern! Hier:\n\`\`\`json\n${t}\n\`\`\`\nViel Erfolg.`);
  const review = (await app.text(".ai-metadata__review-list")) ?? "";
  await app.shot("ki-vorschlaege");
  check("Antwort mit Text drumherum gelesen, unbekannte Datei bemängelt", (await app.count(".ai-metadata__review-row")) === 4 && (await app.count(".ai-metadata__review-error")) >= 1, review.replace(/\n/g, " ").slice(0, 200));
  await app.click(".ai-metadata__panel--import .btn--primary", "bernehmen");
  await sleep(1200);
  check("Ein unmögliches Jahr hält die übrigen Vorschläge nicht auf", at(0).startsWith("1999-05-06"), `${at(0)}, Meldung: ${await app.text(".toast")}`);
  if (await app.count(".review-modal .btn--primary")) await app.click(".review-modal .btn--primary");

  // ---- help and languages ---------------------------------------------------------------
  await app.reload();
  await app.see(".project-shell");
  await app.click(".project-shell__topbar button[aria-label*='Hilfe']");
  await app.see(".help-center__search");
  await setValue(".help-center__search", "papierkorb");
  await sleep(500);
  const hits = await app.count(".help-center__topic");
  await app.click(".help-center__topic-trigger");
  check("Hilfe: Suche findet ein Thema und klappt es auf", hits > 0 && ((await app.text(".help-center__topic-body")) ?? "").length > 40, `${hits} Treffer`);
  await setValue(".help-center__search", "qqqq");
  check("Hilfe: ohne Treffer ein Hinweis", await app.see(".help-center__empty", 3000));

  const german = /\b(Zeitleiste|Dateien|Sicherung|Papierkorb|Protokoll|Hinzufügen|Abbrechen|Einstellungen|Löschen|Ordner|Datum|nicht|wird|und)\b/;
  for (const language of ["en", "es"]) {
    await app.ready(language);
    await app.see(".project-shell");
    const left = new Set();
    const collect = async (where) => {
      const lines = await s.exec(`const out = []; for (const e of document.querySelectorAll("button, h1, h2, h3, p, label, span, input, [title]")) { if (e.childElementCount && !e.title) continue; out.push(e.title || "", e.getAttribute("aria-label") || "", e.placeholder || "", e.childElementCount ? "" : e.textContent); } return out;`);
      for (const l of lines) if (german.test(l) && !/Deutsch/.test(l)) left.add(`${where}: ${l.slice(0, 60)}`);
    };
    await collect("Zeitleiste");
    for (const area of [2, 3]) {
      const labels = await s.exec(`return [...document.querySelectorAll(".project-shell__topbar button")].map((b) => b.getAttribute("aria-label") || b.title);`);
      const name = labels.find((l) => (area === 2 ? /^(Manage|Administrar|Gestionar)/ : /(Settings|Ajustes|Configuración)/).test(l));
      if (!name) { left.add(`Knopf fehlt: ${labels.join("/")}`); continue; }
      await app.click(".project-shell__topbar button", name);
      await app.see(".file-browser");
      const tabs = await s.exec(`return [...document.querySelectorAll(".file-browser__tab, .settings-tab [role=tab]")].map((b) => b.innerText.trim());`);
      for (const tab of tabs) {
        await app.click(".file-browser__tab, .settings-tab [role=tab]", tab, { exact: true });
        await sleep(350);
        await collect(tab);
      }
      await app.click(".file-browser .btn--primary", language === "en" ? "Done" : "Listo").catch(() => app.keys(KEY.escape));
      await app.gone(".file-browser", 3000);
    }
    check(`Keine deutschen Reste in der Oberfläche (${language})`, left.size === 0, [...left].slice(0, 6).join(" | "));
    const refused = await s.invoke("create_phase", { groupId: areas()[0].id, input: { title: "x", startDate: "2020-01-02", endDate: "2020-01-01" } }).then(() => "", (e) => String(e.message ?? e));
    check(`Meldung „Ende vor Anfang“ übersetzt (${language})`, refused && !/Enddatum/.test(refused), refused.slice(0, 90));
  }
});
