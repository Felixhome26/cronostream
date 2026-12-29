// End-to-end check of starting with damaged helper files, as a power cut or a
// failing disk leaves them behind. The app has to start and keep the streams.
// Same build and setup as csp-check.mjs:
//   xvfb-run -a node scripts/e2e/robust-check.mjs [--binary <path>] [--port <n>] [--keep]
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { photo, runCheck, sleep } from "./harness.mjs";
import { appFolders, windows } from "./system.mjs";
import { Session } from "./webdriver.mjs";

function find(dir, name) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      const hit = find(path, name);
      if (hit) return hit;
    } else if (e.name === name) return path;
  }
  return null;
}

await runCheck("robust", async (app) => {
  const { check, work } = app;
  await app.ready();
  const { path } = await app.stream("Bestand", [photo(join(work, "quellen", "a.jpg"), "red", new Date(2015, 1, 1))], { open: false });
  await app.s.invoke("add_pending_drops", { paths: [photo(join(work, "quellen", "b.jpg"), "blue", new Date(2016, 1, 1))] });
  await app.s.invoke("close_current_project");
  await sleep(500);

  const helpers = ["pending_drops.sqlite", "preview_cache.sqlite", "disk_search_index.sqlite"].map((n) => (windows ? Object.values(appFolders()).map((dir) => find(dir, n)).find(Boolean) : find(work, n)));
  check("Hilfsdateien gefunden", helpers.every(Boolean), helpers.map((h) => h && h.replace(work, "…")).join(", "));
  const texts = readdirSync(dirname(helpers[0])).filter((n) => /\.(json|txt)$/.test(n)).map((n) => join(dirname(helpers[0]), n));
  await app.s.close();
  await sleep(1200);

  // One try to start; what the window shows, or why there is none.
  const start = async () => {
    try {
      app.s = await Session.create(app.base, app.binary);
      await app.s.setTimeouts(20000);
      const up = await app.s.waitFor(`return !!document.querySelector(".start-screen, .project-shell, .welcome");`, 12000);
      const streams = up ? (await app.s.invoke("list_recent_projects")).map((p) => p.path) : [];
      return { up: Boolean(up), streams };
    } catch (e) {
      return { up: false, why: String(e.message ?? e).slice(0, 100) };
    }
  };
  const stopApp = async () => {
    await app.s?.close().catch(() => {});
    app.s = null;
    await sleep(1200);
  };

  // Without WebDriver, which waits for ever for an app that died on the way
  // up. In a session bus of its own, so it never meets the user's own app, and
  // one without services, or the start waits 25 seconds for the desktop portal.
  // Up means: the window is there.
  const bus = join(work, "bus.conf");
  writeFileSync(bus, `<busconfig><type>session</type><listen>unix:tmpdir=/tmp</listen><policy context="default">
    <allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`);
  const windowThere = () => {
    try {
      return execFileSync("xwininfo", ["-root", "-tree"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).includes('"CronoStream"');
    } catch {
      return false;
    }
  };
  const survives = async () => {
    // On Windows nothing waits for ever, an app that dies is noticed.
    if (windows) {
      const { up, why } = await start();
      await stopApp();
      return { up, why: why ?? "Fenster offen" };
    }
    let said = "";
    const child = spawn("dbus-run-session", [`--config-file=${bus}`, "--", app.binary], { env: { ...process.env, ...app.env }, detached: true, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (chunk) => (said += chunk));
    let ended = false;
    child.on("exit", () => (ended = true));
    const crash = () => /Failed to setup app: (.*)/.exec(said)?.[1];
    for (let i = 0; i < 60 && !ended && !crash() && !windowThere(); i++) await sleep(250);
    const up = !ended && !crash() && windowThere();
    const why = up ? "Fenster offen" : crash() ?? "kein Fenster";
    if (!ended) process.kill(-child.pid, "SIGTERM");
    await sleep(500);
    return { up, why };
  };

  const broken = (file, body) => {
    copyFileSync(file, `${file}.gut`);
    for (const side of ["-wal", "-shm"]) if (existsSync(file + side)) rmSync(file + side);
    writeFileSync(file, "kaputt \u0000\u0001 ".repeat(400));
    return body().finally(() => {
      copyFileSync(`${file}.gut`, file);
      rmSync(`${file}.gut`);
    });
  };
  const healthy = await survives();
  check("Gegenprobe: derselbe Start mit heilen Dateien", healthy.up, healthy.why);
  for (const file of helpers) {
    const { up, why } = await broken(file, survives);
    check(`Start mit beschädigter ${basename(file)}`, up, why);
  }
  for (const file of texts) {
    // The app writes the list of streams anew, so it is looked at before the
    // sound file is put back.
    const result = await broken(file, start);
    if (basename(file).startsWith("recent_projects")) check("Beschädigte Liste der Streams: der Stream steht trotzdem auf dem Startbildschirm", result.streams?.includes(path), result.why ?? `${result.streams.length} Streams`);
    check(`Start mit beschädigter ${basename(file)}`, result.up, result.why ?? `${result.streams.length} Streams in der Liste`);
    await stopApp();
  }

  // The waiting list: started afresh, and the user is told.
  await broken(helpers[0], async () => {
    const result = await start();
    const told = result.up && (await app.says("Warteliste der Ablage war beschädigt", 5000));
    if (result.up) await app.shot("warteliste-neu");
    check("Beschädigte Warteliste: Hinweis, die Streams sind da", told && result.streams.includes(path), result.why ?? `${result.streams.length} Streams`);
    await stopApp();
  });

  // Mail attachments a crash left behind.
  const left = join(appFolders(app.env).cache, "attachments", "alt-0");
  mkdirSync(left, { recursive: true });
  writeFileSync(join(left, "alt.txt"), "alt");
  const again = await start();
  check("Übrig gebliebene E-Mail-Anhänge werden beim Start gelöscht", await app.until(() => !existsSync(dirname(left)), 5000));
  check("Mit heilen Dateien startet alles wieder, der Stream ist da", again.up && again.streams.includes(path), again.why ?? `${again.streams?.length} Streams`);
});
