// End-to-end check of taking back an import with everything done to its files
// since: many small writes in a row. Several times over, alone and with a
// second program looking into the database all the while, as a backup or
// synchronising program does. Same build and setup as csp-check.mjs:
//   xvfb-run -a node scripts/e2e/undo-check.mjs [--binary <path>] [--port <n>] [--keep]
import { join } from "node:path";
import { photo, runCheck, sleep } from "./harness.mjs";

await runCheck("undo", async (app) => {
  const { s, check, work } = app;
  const files = ["red", "green", "blue", "yellow", "purple", "orange"].map((color, i) => photo(join(work, "quellen", `${color}.jpg`), color, new Date(2015 + i, 1, 1)));
  const round = async (name, reading) => {
    const { path } = await app.stream(name, files, { open: false });
    const ids = app.rows(path, "SELECT id FROM items").map((r) => r.id);
    for (let n = 0; n < 3; n++) {
      for (const id of ids) await s.invoke("update_display_name", { id, displayName: `Name ${n}` });
      await s.invoke("add_note_to_items", { itemIds: ids, term: `Notiz ${n}` });
    }
    const steps = app.rows(path, "SELECT count(*) AS n FROM action_log_entry")[0].n;
    const actionId = app.rows(path, "SELECT id FROM action_log WHERE action_type = 'import'")[0].id;
    const from = Date.now();
    await s.exec(`window.__undo = null; window.__TAURI_INTERNALS__.invoke("undo_action", arguments[0]).then((r) => (window.__undo = r.status), (e) => (window.__undo = String(e)));`, { actionId, deleteCopy: false, cascade: true });
    let answer = null;
    let blocked = 0;
    while (!(answer = await s.exec(`return window.__undo;`)) && Date.now() - from < 40000) {
      if (reading) {
        try {
          app.rows(path, "SELECT count(*) AS n FROM items WHERE removed_at IS NULL");
        } catch {
          blocked += 1;
        }
      }
      await sleep(reading ? 200 : 50);
    }
    const seconds = (Date.now() - from) / 1000;
    const left = answer ? app.rows(path, "SELECT count(*) AS n FROM items WHERE removed_at IS NULL")[0].n : "?";
    await s.invoke("close_current_project");
    return { seconds, answer, left, blocked, steps };
  };
  await app.ready();
  for (const [label, reading] of [["allein", false], ["während ein anderes Programm mitliest", true]]) {
    const all = [];
    for (let i = 0; i < 6; i++) all.push(await round(`${reading ? "Mit" : "Ohne"} Leser ${i}`, reading));
    check(`Import mit allen Änderungen zurückgenommen, ${label}`, all.every((r) => r.answer === "done" && r.left === 0 && r.seconds < 10), all.map((r) => `${r.seconds.toFixed(1)} s ${r.answer} (${r.steps} Schritte, ${r.left} übrig, ${r.blocked}× gesperrt)`).join(" | "));
  }
});
