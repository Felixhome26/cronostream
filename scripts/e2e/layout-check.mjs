// Layout check: opens every view of the real app, shrinks and widens the
// window in each, and looks for what makes a screen look broken: text under
// buttons, controls or text cut off with no way to scroll there, button
// labels broken onto two lines, sideways scrolling. Same build and setup as
// csp-check.mjs, then:
//   xvfb-run -a -s "-screen 0 1920x1200x24" node scripts/e2e/layout-check.mjs --stream <folder>
//     [--part start|zeitleiste|detail|hinzufuegen|dateien|verwalten|einstellungen|fortschritt] [--port 4444]
//     [--binary <path>] [--lang de] [--theme dark] [--css <file>] [--out <dir>] [--x11]
// One part takes about a minute; parts are independent and can run side by
// side, each with its own --port.
// The stream given is only read; everything happens on a copy. `--css` lays a
// stylesheet over the app's own, to try a fix without a new build. `--x11`
// photographs the whole X display instead of asking WebDriver for a picture.
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultBinary } from "../anleitung/sitzung.mjs";
import { Session, sleep, startDriver } from "./webdriver.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const binary = opt("--binary", defaultBinary());
const langs = opt("--lang", "de").split(",");
const only = opt("--part", "");
const part = (name) => !only || only === name;
const started = Date.now();
const theme = opt("--theme", "dark");
const css = opt("--css", "") && readFileSync(opt("--css", ""), "utf8");
const stream = opt("--stream", "");
if (!existsSync(binary) || !existsSync(stream)) {
  console.error("layout-check: build or --stream folder missing (see the comment at the top)");
  process.exit(1);
}
// The smallest is the window's minimum on a screen scaled by 1.2.
const SIZES = [[1600, 1000], [1000, 700], [650, 483]];

const work = mkdtempSync(join(tmpdir(), "cronostream-e2e-layout-"));
const out = opt("--out", join(work, "bilder"));
mkdirSync(out, { recursive: true });
// HOME too: the file manager starts there, and the drives' search with it.
const env = { HOME: join(work, "home"), APPIMAGE: binary };
for (const [name, dir] of [["XDG_CONFIG_HOME", ".config"], ["XDG_DATA_HOME", ".local/share"], ["XDG_CACHE_HOME", ".cache"]]) {
  env[name] = join(env.HOME, dir);
  mkdirSync(env[name], { recursive: true });
}
// Long names, as real folders have them.
const deep = join(env.HOME, "Bilder", "Sicherung alter Rechner 2009 bis 2014", "Familienurlaube und Ausflüge", "Costa Brava mit Großeltern");
mkdirSync(deep, { recursive: true });
const picture = join(work, "bild.jpg");
execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=640x480", "-frames:v", "1", picture]);
const longNames = ["a.jpg", "IMG_20140812_183355_Sonnenuntergang_am_Strand_von_Calella_de_Palafrugell_bearbeitet_final_v2.jpg", "Kurz.jpg"];
longNames.forEach((name, i) => {
  cpSync(picture, join(deep, name));
  // Different content, or the second import is a duplicate.
  writeFileSync(join(deep, name), Buffer.concat([readFileSync(picture), Buffer.from(String(i))]));
});

const AUDIT = `
const vw = innerWidth, vh = innerHeight, out = [];
const clips = (cs, axis) => /hidden|clip|auto|scroll/.test(axis === "x" ? cs.overflowX : cs.overflowY);
const canScroll = (e, cs, axis) => /auto|scroll/.test(axis === "x" ? cs.overflowX : cs.overflowY);
const styles = new Map();
const style = (e) => { let s = styles.get(e); if (!s) styles.set(e, (s = getComputedStyle(e))); return s; };
const shown = (el) => {
  for (let e = el; e; e = e.parentElement) {
    const cs = style(e);
    if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) < 0.05) return false;
  }
  return true;
};
/// What is left of a rect inside its clipping ancestors, and how much each
/// side lost to one that does not scroll.
const clip = (r, el) => {
  const c = { l: r.left, t: r.top, r: r.right, b: r.bottom, lost: 0, by: null };
  let fixed = style(el).position === "fixed", scrollX = false, scrollY = false;
  for (let e = el.parentElement; e && !fixed; e = e.parentElement) {
    const cs = style(e), b = e.getBoundingClientRect();
    if (e !== document.body && e !== document.documentElement) {
      if (canScroll(e, cs, "x") && e.scrollWidth > e.clientWidth + 1) scrollX = true;
      if (canScroll(e, cs, "y") && e.scrollHeight > e.clientHeight + 1) scrollY = true;
      if (clips(cs, "x")) {
        const lost = Math.max(b.left - c.l, c.r - b.right);
        if (lost > 2 && !scrollX && lost > c.lost) { c.lost = lost; c.by = e; }
        c.l = Math.max(c.l, b.left); c.r = Math.min(c.r, b.right);
      }
      if (clips(cs, "y")) {
        const lost = Math.max(b.top - c.t, c.b - b.bottom);
        if (lost > 2 && !scrollY && lost > c.lost) { c.lost = lost; c.by = e; }
        c.t = Math.max(c.t, b.top); c.b = Math.min(c.b, b.bottom);
      }
    }
    if (cs.position === "fixed") fixed = true;
  }
  const lost = Math.max(-c.l, c.r - vw, -c.t, c.b - vh);
  if (lost > 2 && !scrollX && !scrollY && lost > c.lost) { c.lost = lost; c.by = document.body; }
  c.l = Math.max(c.l, 0); c.t = Math.max(c.t, 0); c.r = Math.min(c.r, vw); c.b = Math.min(c.b, vh);
  return c;
};
const name = (e) => (e.tagName.toLowerCase() + "." + [...e.classList].join(".")).slice(0, 70);
const say = (e) => (e.innerText || e.getAttribute("aria-label") || e.value || "").trim().replace(/\\s+/g, " ").slice(0, 60);
/// The part on top of the page's layers; everything under a dialog is left out.
const onTop = (el, x, y) => { const hit = document.elementFromPoint(x, y); return hit && (hit === el || el.contains(hit) || hit.contains(el)); };
const DECOR = ".timeline__scroll, .timeline-tile, .file-tile__thumb, .toast, iframe";
const items = [];
for (const el of document.querySelectorAll("button, input, select, textarea, [role=button], a[href], .switch, .start-screen__logo")) {
  if (!shown(el) || el.closest(DECOR)) continue;
  const r = el.getBoundingClientRect();
  if (r.width < 3 || r.height < 3) continue;
  items.push({ el, r, kind: "control", c: clip(r, el) });
}
const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
while (walker.nextNode()) {
  const n = walker.currentNode, el = n.parentElement;
  if (!n.nodeValue.trim() || !el || el.closest("script,style,textarea,option," + DECOR) || !shown(el)) continue;
  const range = document.createRange(); range.selectNodeContents(n);
  const r = range.getBoundingClientRect();
  if (r.width < 3 || r.height < 3) continue;
  let ellipsis = false;
  for (let e = el, i = 0; e && i < 3; e = e.parentElement, i++) if (style(e).textOverflow === "ellipsis") ellipsis = true;
  const lines = new Set([...range.getClientRects()].map((x) => Math.round(x.top / 4))).size;
  // Its own box hides overflow as well as its ancestors do.
  const holder = { l: r.left, r: r.right }; const cs = style(el), b = el.getBoundingClientRect();
  const c = clip(r, el);
  if (clips(cs, "x")) { if (!ellipsis && !canScroll(el, cs, "x") && r.right - b.right > 2) { c.lost = r.right - b.right; c.by = el; } c.l = Math.max(c.l, b.left); c.r = Math.min(c.r, b.right); }
  if (clips(cs, "y")) { if (!canScroll(el, cs, "y") && r.bottom - b.bottom > 4 && !(cs.webkitLineClamp > 0)) { c.lost = r.bottom - b.bottom; c.by = el; } c.b = Math.min(c.b, b.bottom); }
  items.push({ el, r, kind: "text", c, ellipsis, lines, v: n.nodeValue.trim().replace(/\\s+/g, " ").slice(0, 60) });
}
const live = items.filter((i) => i.c.r - i.c.l > 2 && i.c.b - i.c.t > 2 && onTop(i.el, (i.c.l + i.c.r) / 2, (i.c.t + i.c.b) / 2) || (i.c.lost > 2));
for (const i of live) {
  const label = i.v || say(i.el);
  if (i.c.lost > 2 && !(i.ellipsis && i.c.by !== document.body)) {
    // Gone entirely behind a dialog or folded away is no fault.
    const whole = i.c.r - i.c.l <= 2 || i.c.b - i.c.t <= 2;
    out.push([whole ? "unerreichbar" : "abgeschnitten", name(i.el) + " „" + label + "“ um " + Math.round(i.c.lost) + "px durch " + name(i.c.by)]);
  }
  if (i.kind === "text" && i.lines > 1 && i.el.closest("button, .btn, .file-browser__tab") && !i.el.closest("li, .project-tile, .help-center__topic, .file-tile"))
    out.push(["Umbruch im Knopf", name(i.el.closest("button, .btn")) + " „" + label + "“ auf " + i.lines + " Zeilen"]);
}
const branchPositioned = (el, stop) => { for (let e = el; e && e !== stop; e = e.parentElement) if (/absolute|fixed|sticky/.test(style(e).position)) return true; return false; };
for (let a = 0; a < live.length; a++) for (let b = a + 1; b < live.length; b++) {
  const A = live[a], B = live[b];
  const w = Math.min(A.c.r, B.c.r) - Math.max(A.c.l, B.c.l), h = Math.min(A.c.b, B.c.b) - Math.max(A.c.t, B.c.t);
  if (w <= 3 || h <= 3 || A.el === B.el || A.el.contains(B.el) || B.el.contains(A.el)) continue;
  const label = A.el.closest("label"); if (label && label === B.el.closest("label") && (A.kind === "control") !== (B.kind === "control") && (style(A.el).opacity === "0" || style(B.el).opacity === "0")) continue;
  let common = A.el; while (common && !common.contains(B.el)) common = common.parentElement;
  const layered = branchPositioned(A.el, common) || branchPositioned(B.el, common);
  out.push([layered ? "Überdeckung (schwebend)" : "Überlappung", name(A.el) + " „" + (A.v || say(A.el)) + "“ × " + name(B.el) + " „" + (B.v || say(B.el)) + "“ " + Math.round(w) + "×" + Math.round(h)]);
}
for (const e of document.querySelectorAll("body *")) {
  if (e.closest("iframe,.timeline__scroll,.timeline-tile")) continue;
  const cs = style(e);
  if (canScroll(e, cs, "x") && e.scrollWidth > e.clientWidth + 2 && e.clientWidth > 0 && !/^(INPUT|TEXTAREA)$/.test(e.tagName) && shown(e)) out.push(["waagerechtes Scrollen", name(e) + " " + e.scrollWidth + " in " + e.clientWidth]);
}
if (document.documentElement.scrollWidth > vw + 1 || document.documentElement.scrollHeight > vh + 1) out.push(["Seite größer als das Fenster", document.documentElement.scrollWidth + "×" + document.documentElement.scrollHeight + " in " + vw + "×" + vh]);
return out;`;

const { stop, base } = await startDriver({ port: Number(opt("--port", "4444")), env, log: join(work, "driver.log") });
const wm = spawn("metacity", ["--replace"], { stdio: "ignore", detached: true });
await sleep(800);
let s;
const found = new Map();
let lang = "de", shots = 0;
const js = (script, ...a) => s.exec(script, ...a);
const click = (selector, n = 0) => js(`const e = [...document.querySelectorAll(arguments[0])].filter((x) => x.getClientRects().length)[arguments[1]]; if (!e) return false; e.click(); return true;`, selector, n);
const there = (selector, ms = 8000) => s.waitFor(`return !!document.querySelector(arguments[0]);`, ms, selector);
const key = (value) => s.cmd("POST", "/actions", { actions: [{ type: "key", id: "k", actions: [{ type: "keyDown", value }, { type: "keyUp", value }] }] });
const x11 = process.argv.includes("--x11");
const photo = async (file) => {
  if (x11) execFileSync("import", ["-window", "root", file]);
  else writeFileSync(file, await s.screenshot());
};
const size = async (w, h) => {
  await s.cmd("POST", "/window/rect", { x: 0, y: 0, width: w, height: h });
  for (let i = 0; i < 20 && (await js(`return Math.abs(innerWidth - arguments[0]) > 30;`, w)); i++) await sleep(50);
  if (css) await js(`if (!document.getElementById("probe-css")) { const st = document.createElement("style"); st.id = "probe-css"; st.textContent = arguments[0]; document.head.append(st); }`, css);
  await sleep(120);
};
async function look(view, { keepSize = false } = {}) {
  for (const [w, h] of keepSize ? [SIZES[1]] : SIZES) {
    await size(w, h);
    for (const [kind, text] of await js(AUDIT)) {
      const id = `${kind}|${text.replace(/\d+px|\d+×\d+|\d+ in \d+/g, "")}`;
      if (!found.has(id)) found.set(id, { kind, text, at: [] });
      const at = found.get(id).at;
      if (at.length < 6) at.push(`${view} ${lang} ${w}`);
    }
    await photo(join(out, `${lang}-${String(++shots).padStart(3, "0")}-${view}-${w}.png`));
  }
  await size(...SIZES[0]);
}
async function view(title, fn) {
  const from = Date.now();
  try {
    await fn();
  } catch (e) {
    console.log(`!! ${lang} ${title}: ${e.message}`);
    writeFileSync(join(out, `${lang}-FEHLER-${title}.png`), await s.screenshot().catch(() => Buffer.alloc(0)));
  }
  // Back to the bare timeline or start screen.
  for (let i = 0; i < 6; i++) {
    if (!(await js(`return !!document.querySelector(".browser-overlay, .viewer-overlay, .cluster-overlay, .pile-overlay, .timeline-search, .context-menu, .tile-menu, .modal-overlay, .diary-modal, .phases-modal, .record-modal, .help-center, .review-modal, .pending-modal");`))) break;
    await js(`document.activeElement?.blur();`);
    await key("\uE00C");
    await sleep(300);
    if (i > 0) await js(`const b = [...document.querySelectorAll("button")].filter((x) => x.getClientRects().length).find((x) => /^(Schließen|Abbrechen|Fertig|✓ Fertig|Close|Cancel|✓ Done|Done|Cerrar|Cancelar|✓ Listo|Listo|×|✕|Verwerfen|Discard|Descartar)$/.test(x.textContent.trim()) || /^(Schließen|Close|Cerrar)/.test(x.getAttribute("aria-label") || "")); b && b.click();`);
    await sleep(200);
  }
  console.log(`${lang} ${title}: ${((Date.now() - from) / 1000).toFixed(1)} s`);
}
/// Plays progress reports with short and long names, small and large numbers
/// into the running display and compares where everything sits: a jump is any
/// element that moves. The command itself is held back, nothing is searched.
async function progressSteady() {
  const hold = (command) => js(`window.__held = null; const real = window.__realFetch ??= window.fetch;
    window.fetch = (url, init) => { if (!String(url).includes(arguments[0])) return real(url, init);
      window.__held = JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body)); return new Promise(() => {}); };`.replace("arguments[0]", JSON.stringify(command)));
  const held = (field) => s.waitFor(`return window.__held && window.__held[arguments[0]];`, 5000, field);
  const names = ["a.jpg", longNames[1], "Brief.pdf", "Sicherung alter Rechner 2009 bis 2014/Familienurlaube und Ausflüge/Costa Brava mit Großeltern/" + longNames[1], "x"];
  const steps = Array.from({ length: 15 }, (_, i) => ({ done: [3, 47, 981, 4210, 11873][i % 5], total: 12000, name: names[(i * 2) % 5], eta: [4, 38, 61, 340, 5400][(i * 3) % 5] }));
  const measure = async (what, send, selectors) => {
    for (const [w, h] of SIZES) {
      await size(w, h);
      const seen = {};
      for (const step of steps) {
        await send(step);
        await sleep(40);
        for (const [css, side, value] of await js(`return arguments[0].flatMap(([css, sides]) => [...document.querySelectorAll(css)].filter((e) => e.getClientRects().length).flatMap((e, n) => { const r = e.getBoundingClientRect(); return sides.map((x) => [css + "#" + n, x, Math.round(r[x])]); }));`, selectors))
          (seen[`${css} ${side}`] ??= new Set()).add(value);
      }
      const moved = Object.entries(seen).filter(([, v]) => Math.max(...v) - Math.min(...v) > 1);
      console.log(`${moved.length || !Object.keys(seen).length ? "FAIL" : "ok  "} ruhig: ${what} ${lang} ${w} (${Object.keys(seen).length} Maße)${moved.map(([k, v]) => ` ${k}: ${[...v].join("/")}`).join(";")}`);
      writeFileSync(join(out, `${lang}-ruhig-${what}-${w}.png`), await s.screenshot());
    }
    await size(...SIZES[0]);
  };
  const box = ["left", "right", "top", "bottom"];
  await header(0); await there(".file-browser"); await sleep(800);
  await click(".file-browser__tab", 2); await there(".disk-search");
  await hold("search_disk");
  await click(".disk-search .btn--primary");
  const taskId = await held("taskId");
  const search = ({ done, total, name, eta }) => s.invoke("plugin:event|emit", { event: "disk-search-progress", payload: { task_id: taskId, done, total, hits: done % 1000, current_action: name, estimated_seconds_remaining: eta } });
  const parts = [[".progress-status__line", box], [".progress-status__text", ["left", "top", "bottom"]], [".progress-status__eta", ["right", "top"]], [".progress-status__current", box], [".btn--danger", box], [".disk-search .btn--text, .disk-search__collapsed-actions .btn--text", box], [".disk-search__collapsed-bar", box]];
  await measure("festplattensuche", search, parts);
  await click(".disk-search__collapsed-actions .btn--text"); await there(".disk-search__progress");
  await js(`document.querySelector(".disk-search").scrollTop = 1e6;`);
  await measure("festplattensuche-offen", search, parts);
  await click(".file-browser__view-header .btn--primary"); await sleep(500);
  await header(3); await there(".file-browser"); await sleep(600);
  await js(`[...document.querySelectorAll(".file-browser__tab")][3].click();`);
  await s.waitFor(`return document.querySelector(".folders-tab .btn--primary:not(:disabled)")`, 8000);
  await hold("tidy_folders");
  await click(".folders-tab .btn--primary");
  const id = await held("operationId");
  await measure("ordner-aufraeumen", async ({ done, total, name }) => {
    await s.invoke("plugin:event|emit", { event: "folder-tidy-progress", payload: { id, done, total, lines: [{ from: "2009/IMG.jpg", to: name, error: null }] } });
    await s.invoke("plugin:event|emit", { event: "cronostream-progress", payload: { id, done, total, current: name } });
  }, [[".progress-status__line", box], [".progress-status__current", box], [".progress-indicator", box], [".folders-tab__progress", ["left", "right"]]]);
  // The held-back commands never answer; a fresh page forgets them.
  await js(`window.fetch = window.__realFetch;`);
}
const header = (n) => click(".project-shell__topbar-trailing .icon-btn, .project-shell__topbar-trailing .support-link", n);

try {
  s = await Session.create(base, binary);
  await s.setTimeouts(60000);
  const lap = (what) => console.log(`${what}: ${((Date.now() - started) / 1000).toFixed(1)} s`);
  lap("App gestartet");
  await s.waitFor(`return document.body.innerText.length > 20`, 20000);
  const project = join(work, "projects", "Familie Heckenschütz-Montserrat – Erinnerungen 1965 bis heute");
  cpSync(stream, project, { recursive: true });
  await s.invoke("open_project", { path: project, force: true });
  const moved = await s.invoke("check_project_relocation");
  if (moved) await s.invoke("relocate_project_paths", { oldRoot: moved.oldRoot });
  await s.invoke("add_items", { paths: longNames.map((n) => join(deep, n)) });
  // The other parts start right in the stream.
  if (!part("start")) await s.invoke("set_default_project", { path: project, enabled: true });
  await s.invoke("close_current_project");
  for (let i = 1; i < 10 && part("start"); i++) {
    await s.invoke("create_project", { name: i % 3 ? `Stream ${i}` : `Ein Stream mit einem recht langen Namen Nummer ${i}`, parentPath: join(work, "projects") });
    await s.invoke("close_current_project");
  }
  lap("Stream vorbereitet");
  for (lang of langs) {
    await s.invoke("close_current_project").catch(() => {});
    await js(`localStorage.setItem("cronostream.welcome.hidden", arguments[2]); localStorage.setItem("cronostream.language", arguments[0]); localStorage.setItem("cronostream.theme", arguments[1]); localStorage.setItem("cronostream.onboarding.zoomHintShown", "1"); location.reload();`, lang, theme, part("start") ? "0" : "1");
    if (part("start")) {
      await sleep(1500);
      await there(".start-screen", 20000);
      await view("willkommen", async () => { if (await there(".welcome", 3000)) await look("willkommen"); });
      await js(`localStorage.setItem("cronostream.welcome.hidden", "1"); location.reload();`);
      await sleep(1000);
      await there(".project-tile", 20000);
      await view("start", async () => {
        await look("start");
        await click(".project-tile__menu-btn");
        await sleep(300);
        await look("start-menue", { keepSize: true });
      });
      await view("stream-anlegen", async () => { await click(".start-screen__toolbar .btn--primary"); await there(".modal-card"); await look("stream-anlegen"); });
      await view("wiederherstellen", async () => {
        await click(".start-screen__restore-link"); await there(".restore-menu"); await look("wiederherstellen", { keepSize: true });
        await click(".restore-menu .btn"); await sleep(600); await look("geloeschte-streams");
      });
      await view("stream-loeschen", async () => {
        await click(".project-tile__menu-btn"); await sleep(200); await click(".tile-menu__danger"); await sleep(1200); await look("stream-loeschen");
      });
      continue;
    }
    if (!(await there(".timeline-tile", 30000))) throw new Error("timeline not there");
    lap("Zeitleiste da");
    await sleep(500);
    if (part("zeitleiste")) {
    await view("zeitleiste", async () => { await look("zeitleiste"); });
    await view("suche", async () => { await header(4); await there(".timeline-search"); await click(".timeline-search__date-toggle"); await sleep(400); await look("suche"); });
    }
    if (part("detail")) await view("detail", async () => {
      for (const kind of ["image", "video", "audio", "document", "email", "diary"]) {
        const all = await s.find(`.timeline-tile`);
        const n = await js(`return [...document.querySelectorAll(".timeline-tile")].findIndex((e) => e.className.includes(arguments[0]) || e.closest("[class*='" + arguments[0] + "']"));`, kind);
        const i = n >= 0 ? n : ["image", "video", "audio", "document", "email", "diary"].indexOf(kind) * 3;
        if (!all[i]) continue;
        await js(`document.querySelectorAll(".timeline-tile")[arguments[0]].scrollIntoView({ block: "center", inline: "center" });`, i);
        await s.click(all[i]).catch(() => {});
        await sleep(700);
        if (await js(`return !!document.querySelector(".viewer-overlay, .diary-modal, .pile-overlay, .cluster-overlay");`)) await look(`detail-${kind}`);
        await key("\uE00C"); await sleep(250); await key("\uE00C"); await sleep(250);
      }
    });
    if (part("zeitleiste")) {
    await view("cluster", async () => { await click(".timeline__marker-label--clickable"); await there(".cluster-overlay", 3000); await sleep(500); await look("cluster"); });
    for (const [n, title, css] of [[5, "video-aufnahme", ".record-modal"], [6, "audio-aufnahme", ".record-modal"], [7, "tagebuch", ".diary-modal"], [8, "phasen", ".phases-modal"], [10, "hilfe", ".help-center"]])
      await view(title, async () => {
        await header(n); await there(css, 4000); await sleep(900);
        await look(title);
        if (title === "hilfe") { await click(".help-center button", 2); await sleep(400); await look("hilfe-2"); }
        if (title === "phasen" && (await click(".phases-modal .btn--primary, .phases-modal .btn"))) { await sleep(500); await look("phasen-2"); }
      });
    }
    for (const [n, group] of [[0, "hinzufuegen"], [2, "ki"], [3, "verwalten"]].filter(([, g]) => g === "verwalten" ? part("verwalten") || part("dateien") : part("hinzufuegen")))
      await view(group, async () => {
        await header(n); await there(".file-browser"); await sleep(1500);
        const tabs = await js(`return document.querySelectorAll(".file-browser__tab").length;`);
        for (let i = 0; i < Math.max(tabs, 1); i++) {
          if (group === "verwalten" && !part(i === 0 ? "dateien" : "verwalten")) continue;
          if (tabs) await click(".file-browser__tab", i);
          await sleep(900);
          await look(`${group}-${i + 1}`);
          if (group === "hinzufuegen" && (await js(`return !!document.querySelector(".disk-search");`))) {
            await click(".disk-search .btn--primary"); await sleep(2500); await look("festplatte-ergebnis");
          }
          if (group === "verwalten" && i === 0) {
            await js(`const l = document.querySelector(".year-nav__label"); l && l.parentElement.click();`); await sleep(700);
            const tile = (await s.find(".file-tile"))[0];
            if (tile) await js(`const e = document.querySelector(".file-tile"); e.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));`);
            await sleep(400); await look("dateiop-auswahl");
            await click(".toolbar-dropdown button, .toolbar-dropdown__trigger"); await sleep(300); await look("dateiop-aktionen");
            const items = await js(`return [...document.querySelectorAll(".toolbar-dropdown__item")].map((e) => e.innerText);`);
            if (lang === langs[0]) console.log("  Aktionen:", items.join(" | "));
            for (let k = 0; k < items.length; k++) {
              if (!(await js(`return !!document.querySelector(".toolbar-dropdown__item");`))) await click(".toolbar-dropdown button, .toolbar-dropdown__trigger");
              await sleep(200);
              // Only entries that open a dialog of their own ("…" or known ones); nothing that acts at once.
              const text = items[k];
              if (!/Datum|date|fecha|Druck|Print|Impr|kopieren|Copy|Copiar/i.test(text)) continue;
              await click(".toolbar-dropdown__item", k); await sleep(900);
              if (await js(`return !!document.querySelector(".modal-overlay, .print-export");`)) await look(`dateiop-dialog-${k + 1}`);
              await js(`const b = [...document.querySelectorAll(".modal-overlay button, .print-export button")].find((x) => /^(Abbrechen|Cancel|Cancelar|Schließen|Close|Cerrar)$/.test(x.textContent.trim())); b && b.click();`);
              await sleep(300);
              if (!(await js(`return !!document.querySelector(".file-tile");`))) { await click(".file-browser__tab", 0); await sleep(700); }
            }
          }
          if (await js(`return !!document.querySelector(".duplicates-tab, .archive-tab:not(.folders-tab)");`)) {
            await click(".duplicates-tab .btn--primary, .duplicates-tab .btn, .archive-tab .btn--primary"); await sleep(3000); await look(`${group}-${i + 1}-ergebnis`);
          }
        }
      });
    if (part("fortschritt")) await view("fortschritt", progressSteady);
    if (!part("einstellungen")) continue;
    await view("einstellungen", async () => {
      await header(9); await there(".settings-tab"); await sleep(700);
      const n = await js(`return document.querySelectorAll(".settings-nav__item").length;`);
      for (let i = 0; i < n; i++) {
        await click(".settings-nav__item", i); await sleep(400); await look(`einstellungen-${i + 1}`);
        if (await js(`const c = document.querySelector(".settings-tab__content"); if (!c || c.scrollHeight < c.clientHeight + 10) return false; c.scrollTop = c.scrollHeight; return true;`)) await look(`einstellungen-${i + 1}-ende`, { keepSize: true });
      }
    });
    await view("ablage", async () => {
      await header(1); await sleep(1500);
      const main = await s.cmd("GET", "/window");
      for (const h of (await s.cmd("GET", "/window/handles")).filter((x) => x !== main)) {
        await s.cmd("POST", "/window", { handle: h });
        for (const [kind, text] of await js(AUDIT)) console.log(`  Ablage ${lang}: ${kind} ${text}`);
        writeFileSync(join(out, `${lang}-ablage.png`), await s.screenshot());
      }
      await s.cmd("POST", "/window", { handle: main });
      await s.invoke("hide_dropzone_window").catch(() => {});
    });
  }
} catch (e) {
  console.log("ABBRUCH", e.stack);
  if (s) writeFileSync(join(out, "abbruch.png"), await s.screenshot().catch(() => Buffer.alloc(0)));
} finally {
  await s?.close().catch(() => {});
  stop();
  try { process.kill(-wm.pid, "SIGTERM"); } catch { /* already gone */ }
}
const byKind = {};
for (const f of found.values()) (byKind[f.kind] ??= []).push(f);
let report = "";
for (const [kind, list] of Object.entries(byKind)) report += `\n## ${kind} (${list.length})\n` + list.map((f) => `- ${f.text}  [${f.at.join("; ")}]`).join("\n") + "\n";
writeFileSync(join(out, "bericht.md"), report);
console.log(`${only || "alles"} in ${Math.round((Date.now() - started) / 1000)} s: ${found.size} Auffälligkeiten, ${shots} Bilder. Bericht: ${join(out, "bericht.md")}`);
for (const dir of ["home", "projects"]) rmSync(join(work, dir), { recursive: true, force: true });
