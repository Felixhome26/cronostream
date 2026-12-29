// Shared frame for the newer end-to-end checks: an app of its own (fresh
// settings, HOME inside the work folder), real pointer clicks that fail when
// something else covers the button, answers for the system's file dialogs, and
// a look into the stream's database from outside the app.
//
// The file dialogs are the one thing not operated for real: they belong to
// GTK, outside the page. `dialog(...)` lines up what the next one returns; the
// app's own code runs unchanged up to and after that point.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Session, sleep, startDriver } from "./webdriver.mjs";

export { sleep };

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);

// WebDriver's codes for keys without a character. Always as escapes: the raw
// characters are invisible and get lost when a file is rewritten.
export const KEY = { escape: "\uE00C", enter: "\uE007", tab: "\uE004", control: "\uE009", shift: "\uE008", delete: "\uE017", backspace: "\uE003", left: "\uE012", right: "\uE014", home: "\uE011" };

function defaultBinary() {
  let targetDir = process.env.CARGO_TARGET_DIR;
  if (!targetDir) {
    const config = join(repo, "src-tauri", ".cargo", "config.toml");
    const match = existsSync(config) && readFileSync(config, "utf8").match(/^target-dir\s*=\s*"(.+)"/m);
    targetDir = match ? match[1] : join(repo, "src-tauri", "target");
  }
  return join(targetDir, "x86_64-unknown-linux-gnu", "debug", "cronostream");
}

export function photo(path, color, date, size = "320x240") {
  mkdirSync(dirname(path), { recursive: true });
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=${color}:size=${size}`, "-frames:v", "1", "-f", "image2", "-c:v", "mjpeg", path]);
  if (date) utimesSync(path, date, date);
  return path;
}

export function textFile(path, content, date) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (date) utimesSync(path, date, date);
  return path;
}

/// Runs `body(app)` against a freshly started app and exits with 1 if a check
/// failed. `known` in a check's options marks a bug that is written down but
/// not fixed yet: it is reported as such and does not fail the run, but says
/// so when it no longer happens.
export async function runCheck(name, body) {
  const binary = option("--binary") ?? defaultBinary();
  if (!existsSync(binary)) {
    console.error(`${name}: no build at ${binary} (see the comment at the top of csp-check.mjs)`);
    process.exit(1);
  }
  const port = Number(option("--port") ?? 4444);
  const work = mkdtempSync(join(tmpdir(), `cronostream-e2e-${name}-`));
  const env = { HOME: join(work, "home") };
  for (const [key, dir] of [["XDG_CONFIG_HOME", "config"], ["XDG_DATA_HOME", "data"], ["XDG_CACHE_HOME", "cache"]]) env[key] = join(work, dir);
  for (const dir of Object.values(env)) mkdirSync(dir, { recursive: true });

  const results = [];
  const check = (label, ok, detail = "", { known = null } = {}) => {
    const state = ok ? (known ? "FIXED" : "ok") : known ? "KNOWN" : "FAIL";
    results.push(state);
    console.log(`${state.padEnd(5)} ${label}${detail !== "" ? `  (${detail})` : ""}${known ? `  [${known}]` : ""}`);
    return Boolean(ok);
  };

  const { stop, base } = await startDriver({ env, port, log: join(work, "driver.log") });
  let app;
  try {
    app = await App.start({ base, binary, work, check, env });
    await body(app);
  } catch (e) {
    check("Durchlauf ohne Abbruch", false, e.stack ?? String(e));
  } finally {
    if (results.includes("FAIL") && app) await app.shot("letzter-stand").catch(() => {});
    await app?.s.close().catch(() => {});
    stop();
  }
  const count = (state) => results.filter((r) => r === state).length;
  console.log(`\n${name}: ${count("ok") + count("FIXED")} ok, ${count("FAIL")} fehlgeschlagen, ${count("KNOWN")} bekannte Fehler, ${count("FIXED")} davon inzwischen behoben`);
  const failed = count("FAIL") > 0;
  if (failed || args.includes("--keep")) console.log(`Arbeitsordner: ${work}`);
  else rmSync(work, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}

export class App {
  static async start({ base, binary, work, check, env }) {
    const app = new App();
    Object.assign(app, { base, binary, work, check, env, shots: 0 });
    await app.launch();
    return app;
  }

  async launch() {
    this.s = await Session.create(this.base, this.binary);
    await this.s.setTimeouts(60000);
    await this.s.waitFor(`return document.body && document.body.innerText.includes("Stream")`, 20000);
    this.dpr = await this.s.exec(`return window.devicePixelRatio;`);
  }

  /// Quits the app and starts it again with the same settings.
  async restart() {
    await this.s.close();
    await sleep(1500);
    await this.launch();
    await this.hookDialogs();
  }

  /// Skips the first-start dialogs, sets the language and reloads.
  async ready(language = "de") {
    await this.s.exec(
      `for (const [k, v] of Object.entries({
         "cronostream.welcome.hidden": "1", "cronostream.desktopSetup.offered": "1", "cronostream.language": arguments[0],
         "cronostream.onboarding.zoomHintShown": "1", "cronostream.onboarding.copyProtectionHintShown": "1",
         "cronostream.onboarding.safetyNetHintShown": "1" })) localStorage.setItem(k, v);`,
      language,
    );
    await this.reload();
  }

  async reload() {
    await this.s.exec(`location.reload();`);
    await sleep(800);
    await this.s.waitFor(`return document.readyState === "complete" && document.getElementById("root")?.childElementCount > 0`, 20000);
    await this.hookDialogs();
  }

  /// Creates a stream through the backend, fills it and opens it in the window.
  async stream(name, files = [], { open = true } = {}) {
    const parent = join(this.work, "streams");
    mkdirSync(parent, { recursive: true });
    const project = await this.s.invoke("create_project", { name, parentPath: parent });
    let added = null;
    if (files.length > 0) added = await this.s.invoke("add_items", { paths: files });
    if (open) await this.open(project.path);
    return { path: project.path, added };
  }

  async open(path) {
    await this.s.invoke("set_default_project", { path, enabled: true });
    await this.s.invoke("close_current_project");
    await this.ready();
    await this.see(".project-shell", 30000);
    await sleep(700);
  }

  // ---- system dialogs --------------------------------------------------------

  async hookDialogs() {
    await this.s.exec(`
      if (window.__dialogs) return;
      window.__dialogs = []; window.__asked = [];
      const real = window.fetch;
      window.fetch = (url, init) => {
        if (!/plugin(%3A|:)dialog(%7C|\\|)(open|save)/i.test(String(url))) return real(url, init);
        window.__asked.push(String(url));
        const answer = window.__dialogs.length ? window.__dialogs.shift() : null;
        return Promise.resolve(new Response(JSON.stringify(answer), { headers: { "Content-Type": "application/json", "Tauri-Response": "ok" } }));
      };`);
  }

  /// What the next file dialogs return, in order (null = cancelled).
  dialog(...answers) {
    return this.s.exec(`window.__dialogs.push(...arguments[0]);`, answers);
  }

  // ---- looking ---------------------------------------------------------------

  see(css, ms = 8000) {
    return this.s.waitFor(`return !!document.querySelector(arguments[0]);`, ms, css);
  }
  gone(css, ms = 8000) {
    return this.s.waitFor(`return !document.querySelector(arguments[0]);`, ms, css);
  }
  text(css) {
    return this.s.exec(`const el = document.querySelector(arguments[0]); return el ? el.innerText : null;`, css);
  }
  count(css) {
    return this.s.exec(`return document.querySelectorAll(arguments[0]).length;`, css);
  }
  /// Waits until the window shows `needle` somewhere.
  says(needle, ms = 8000) {
    return this.s.waitFor(`return document.body.innerText.includes(arguments[0]);`, ms, needle);
  }
  async shot(name) {
    writeFileSync(join(this.work, `${String(++this.shots).padStart(2, "0")}-${name}.png`), await this.s.screenshot());
  }

  // ---- operating ---------------------------------------------------------------

  at({ x, y }) {
    return { x: Math.round(x * this.dpr), y: Math.round(y * this.dpr) };
  }
  pointer(actions) {
    return this.s.cmd("POST", "/actions", { actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions }] });
  }
  async clickAt(point, button = 0, modifier = null) {
    const steps = [
      { type: "pointerMove", ...this.at(point), duration: 0 },
      { type: "pointerDown", button },
      { type: "pointerUp", button },
    ];
    if (modifier) {
      const pause = { type: "pause" };
      await this.s.cmd("POST", "/actions", {
        actions: [
          { type: "key", id: "kb", actions: [{ type: "keyDown", value: modifier }, pause, pause, pause, { type: "keyUp", value: modifier }] },
          { type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: [pause, ...steps, pause] },
        ],
      });
      return;
    }
    await this.pointer([
      { type: "pointerMove", ...this.at(point), duration: 0 },
      { type: "pause", duration: 60 },
      { type: "pointerDown", button },
      { type: "pause", duration: 50 },
      { type: "pointerUp", button },
    ]);
  }

  /// A real click on the visible element matching `css` whose text (or label)
  /// contains `label`. Waits for it to appear and be enabled, scrolls it into
  /// view, and refuses if another element lies on top of it.
  async click(css, label = null, { button = 0, ms = 8000, exact = false, modifier = null } = {}) {
    const find = `
      const [css, label, exact] = arguments;
      const el = [...document.querySelectorAll(css)].find((e) => {
        if (!e.getClientRects().length) return false;
        if (label === null) return true;
        const texts = [e.innerText, e.getAttribute("aria-label"), e.getAttribute("title")].filter(Boolean).map((t) => t.trim());
        return texts.some((t) => (exact ? t === label : t.includes(label)));
      });`;
    const usable = await this.s.waitFor(`${find} return el && !el.disabled;`, ms, css, label, exact);
    if (!usable) throw new Error(`Nicht bedienbar: ${css} „${label ?? ""}“ (${(await this.s.exec(`${find} return el ? "gesperrt" : "nicht da";`, css, label, exact))})`);
    const spot = await this.s.exec(
      `${find}
       el.scrollIntoView({ block: "nearest", inline: "nearest" });
       const r = el.getBoundingClientRect();
       const p = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
       const top = document.elementFromPoint(p.x, p.y);
       const free = top && (el === top || el.contains(top) || top.contains(el));
       return { ...p, cover: free ? null : top ? top.outerHTML.slice(0, 160) : "außerhalb des Fensters" };`,
      css,
      label,
      exact,
    );
    if (spot.cover) throw new Error(`Verdeckt: ${css} „${label ?? ""}“ durch ${spot.cover}`);
    await this.clickAt(spot, button, modifier);
    await sleep(250);
  }

  async keys(...values) {
    const actions = values.flatMap((value) => [{ type: "keyDown", value }, { type: "keyUp", value }]);
    await this.s.cmd("POST", "/actions", { actions: [{ type: "key", id: "kb", actions }] });
    await sleep(150);
  }
  async chord(...values) {
    await this.s.cmd("POST", "/actions", {
      actions: [{ type: "key", id: "kb", actions: [...values.map((value) => ({ type: "keyDown", value })), ...values.toReversed().map((value) => ({ type: "keyUp", value }))] }],
    });
    await sleep(200);
  }
  /// Clicks into a field and types; what was in it is replaced.
  async fill(css, value) {
    await this.click(css);
    await this.s.exec(`const e = document.querySelector(arguments[0]); e.focus(); if (e.select) e.select();`, css);
    await this.keys(...value);
  }

  /// Waits out the countdown of the red button in a question and clicks it.
  async confirm(label) {
    await this.see(".confirm-dialog");
    await this.s.waitFor(`return !document.querySelector(".confirm-dialog .btn--danger")?.disabled;`, 8000);
    await this.click(".confirm-dialog .btn--danger", label);
  }

  /// Opens the file manager on a tab ("Datei-Operationen", "Papierkorb", …).
  async manage(tab, area = "Verwalten") {
    if (!(await this.count(".file-browser"))) await this.click(`.project-shell__topbar button`, area);
    await this.see(".file-browser");
    if (tab) await this.click(".file-browser__tab", tab, { exact: true });
    await sleep(700);
  }
  async leaveManager() {
    await this.click(".file-browser .btn--primary", "Fertig");
    await this.gone(".file-browser");
    await sleep(500);
  }
  /// In Datei-Operationen or Papierkorb: all years, then everything whose
  /// name contains one of `names` marked (or everything).
  async mark(...names) {
    await this.click(".file-browser__sidebar button", "Alle Jahre");
    await sleep(500);
    await this.s.exec(`const box = document.querySelector(".file-browser__selection-summary input"); if (box.checked || box.indeterminate) box.click();`);
    if (names.length === 0) {
      await this.click(".file-browser__selection-summary input");
      return;
    }
    for (const name of names) {
      await this.click(".file-tile", name, { modifier: KEY.control });
      await sleep(150);
    }
  }
  async action(label) {
    await this.click(".toolbar-dropdown__trigger", "Aktionen");
    await this.click(".toolbar-dropdown__item", label);
  }

  // ---- outside the window --------------------------------------------------------

  /// Rows of the stream's database, read by a second program.
  rows(path, sql, ...params) {
    // Waits like any second program would while the app is writing.
    const db = new DatabaseSync(join(path, "cronostream.db"), { readOnly: true, timeout: 5000 });
    try {
      return db.prepare(sql).all(...params);
    } finally {
      db.close();
    }
  }

  /// The timeline as the app gets it (`list_items` answers with raw bytes).
  items() {
    return this.s.execAsync(`const done = arguments[arguments.length - 1];
      window.__TAURI_INTERNALS__.invoke("list_items").then((b) => done(JSON.parse(new TextDecoder().decode(b))), () => done([]));`);
  }

  async until(test, ms = 15000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const value = await test();
      if (value) return value;
      await sleep(200);
    }
    return null;
  }
}
