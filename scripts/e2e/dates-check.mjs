// End-to-end check of dates typed by hand, in the detail view and in
// "Datum ändern", and of the year filter around midnight. Same build and
// setup as csp-check.mjs:
//   xvfb-run -a node scripts/e2e/dates-check.mjs [--binary <path>] [--port <n>] [--keep]
import { join } from "node:path";
import { KEY, photo, runCheck, sleep } from "./harness.mjs";

await runCheck("dates", async (app) => {
  const { s, check, work } = app;
  const src = join(work, "quellen");
  const files = [
    photo(join(src, "februar.jpg"), "red", new Date(2015, 1, 10, 9, 30, 42)),
    photo(join(src, "silvester.jpg"), "blue", new Date(2018, 0, 1, 0, 20)),
    photo(join(src, "mai.jpg"), "green", new Date(2019, 4, 5, 12)),
  ];
  const { path } = await app.stream("Daten", files);
  const item = (name) => app.rows(path, "SELECT * FROM items WHERE original_filename = ?", name)[0];
  const local = (name) => { const d = new Date(item(name).resolved_timestamp); return `${d.getDate()}.${d.getMonth() + 1}.${d.getFullYear()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`; };
  const log = () => app.rows(path, "SELECT count(*) AS n FROM action_log")[0].n;
  const chip = ".viewer-card__timestamp, .viewer-card__name-date";
  const openTile = async (name) => {
    await app.keys(KEY.escape);
    await sleep(400);
    // Picture tiles carry no name; they stand in order of time.
    const at = app.rows(path, "SELECT original_filename AS n FROM items ORDER BY resolved_timestamp").findIndex((r) => r.n === `${name}.jpg`);
    await s.exec(`[...document.querySelectorAll(".timeline-tile")].sort((a, b) => a.dataset.x - b.dataset.x).forEach((t, i) => t.setAttribute("data-e2e", i));`);
    await app.click(`.timeline-tile[data-e2e="${at}"]`);
    await app.see(".viewer-card");
    await sleep(500);
  };
  const type = async (digits) => {
    await app.click(chip);
    await app.see(".dt-input__field");
    await app.keys(...digits, KEY.enter);
    await sleep(700);
  };

  await openTile("februar");
  const before = [item("februar.jpg"), log()];
  await app.click(chip);
  await app.see(".dt-input__field");
  await app.shot("datumsfeld");
  await app.click(".viewer-card__note, .viewer-card__name-date, .viewer-card textarea").catch(() => {});
  await s.exec(`document.activeElement?.blur();`);
  await sleep(700);
  const after = item("februar.jpg");
  check("Datum nur angeklickt, nichts geändert: bleibt unberührt", after.timestamp_source === before[0].timestamp_source && after.resolved_timestamp === before[0].resolved_timestamp && log() === before[1], `${before[0].timestamp_source} → ${after.timestamp_source}, ${before[0].resolved_timestamp} → ${after.resolved_timestamp}, ${log() - before[1]} Protokolleinträge`);

  if (await app.count(".dt-input__field")) await app.keys(KEY.escape);
  await openTile("februar");
  await type("310320121530");
  check("„31.03.2012 15:30“ über ein Februar-Datum getippt", local("februar.jpg") === "31.3.2012 15:30", local("februar.jpg"));
  await openTile("mai");
  await type("290220201200");
  check("„29.02.2020“ über ein Datum aus 2019 getippt", local("mai.jpg") === "29.2.2020 12:00", local("mai.jpg"));
  await openTile("mai");
  await type("050520191200");
  check("Gewöhnliches Datum getippt", local("mai.jpg") === "5.5.2019 12:00", local("mai.jpg"));
  await openTile("mai");
  await type("310220151200");
  const wrong = await app.text(".dt-input__wrong");
  await app.shot("unmoegliches-datum");
  check("„31.02.2015“: rot mit Hinweis, nichts gespeichert", /gibt es nicht/.test(wrong ?? "") && local("mai.jpg") === "5.5.2019 12:00", `${wrong}, ${local("mai.jpg")}`);
  await s.exec(`document.activeElement?.blur();`);
  await sleep(500);
  check("… bleibt auch beim Verlassen des Feldes stehen", (await app.count(".dt-input__wrong")) === 1 && local("mai.jpg") === "5.5.2019 12:00", local("mai.jpg"));
  await app.click(".dt-input__field");
  await app.keys(..."280220151200", KEY.enter);
  await sleep(700);
  check("… und lässt sich berichtigen", local("mai.jpg") === "28.2.2015 12:00", local("mai.jpg"));
  await openTile("mai");
  await type("010120990000");
  check("Datum in der Zukunft wird nicht angenommen", new Date(item("mai.jpg").resolved_timestamp) <= new Date(), local("mai.jpg"));
  await app.keys(KEY.escape);
  await sleep(300);

  // "Datum ändern" must not save around a field that holds no date.
  await app.manage("Datei-Operationen");
  await app.mark("februar.jpg");
  await app.action("Datum ändern");
  await app.see(".change-date__row .dt-input__field");
  await app.click(".change-date__row .dt-input__field");
  await app.keys(..."310220151200");
  await sleep(300);
  const save = () => s.exec(`return document.querySelector(".modal-card__actions .btn--primary").disabled;`);
  const blocked = await save();
  await app.click(".change-date__row .dt-input__field");
  await app.keys(..."300420151200");
  await sleep(300);
  check("Datum ändern: „Speichern“ gesperrt, solange es den Tag nicht gibt", blocked && !(await save()), `gesperrt: ${blocked}, danach: ${await save()}`);
  await app.click(".modal-card__actions .btn--primary");
  await sleep(1200);
  check("… danach gespeichert wie getippt", local("februar.jpg") === "30.4.2015 12:00", local("februar.jpg"));

  // New Year's night, local time: the year list and the range filter agree.
  await app.manage("Datei-Operationen");
  await app.mark();
  const years = await s.exec(`return [...document.querySelectorAll(".year-nav__row")].map((r) => r.innerText.replace(/\\s+/g, " ").trim());`);
  check("Foto aus der Neujahrsnacht (0:20 Uhr) steht unter 2018", years.some((y) => /^▸? ?2018/.test(y)) && !years.some((y) => y.includes("2017")), years.join(" | "));
  await app.click(".year-nav__row", "2018");
  await sleep(600);
  check("Jahr 2018 zeigt genau dieses Foto", (await app.count(".file-tile")) === 1 && (await app.text(".file-tile")).includes("silvester"), `${await app.count(".file-tile")} Kacheln`);
  await app.shot("jahr-2018");
});
