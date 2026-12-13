import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { t } from "../i18n";
import { type DroppedUrl, isWebAddress, urlFromDroppedPath } from "./urlEntry";

/// Files dragged onto a window from outside, for every drop target of the
/// app (main window, drop box, diary attachments).
///
/// Two sources: Tauri's own drag-and-drop events (Linux, macOS), and on
/// Windows the app's own drop target (`src-tauri/src/win_drop.rs`), which
/// also takes the virtual files classic Outlook drags mails as. Before a
/// drop is handed on, `adopt_dropped_paths` makes the paths last: e-mails a
/// mail program left in a temporary folder are copied into the app's store,
/// and an mbox file with several messages (Evolution) is split into one
/// file per message (`src-tauri/src/dropped_files.rs`).
export type FileDropEvent =
  | { type: "enter" | "over" | "leave" }
  | { type: "drop"; paths: string[]; failed: string[]; urls: DroppedUrl[] };

type NativeDrop = {
  label: string;
  type: "enter" | "over" | "leave" | "drop";
  paths: string[];
  failed: string[];
  urls?: DroppedUrl[];
};

/// Web addresses dragged in from a browser (address bar or link) arrive
/// with the page title the browser hands along, offline. Four ways in, all
/// ending in `urls` of the drop event:
/// - Windows: the app's drop target reads them (`win_drop.rs`).
/// - Linux, Chromium-based browsers: `linux_url_drop.rs` takes the drop
///   below WebKit and sends `native-file-drop` with `urls`.
/// - Linux, Firefox: wry takes the drop as a "path" `https:/…`; the exact
///   address and title come from `take_dropped_urls`.
/// - Anything that still reaches the page as an HTML5 drop (other systems,
///   or a drag the native side didn't see).

/// Address and title from an HTML5 drop. The title is the text of the link
/// the browser puts into `text/html` for it, if it does.
function urlsFromTransfer(dt: DataTransfer | null): DroppedUrl[] {
  if (!dt) return [];
  const lines = (type: string) =>
    dt
      .getData(type)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && isWebAddress(l));
  let found = lines("text/uri-list");
  if (found.length === 0) {
    const plain = dt.getData("text/plain").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    found = plain.length > 0 && plain.every(isWebAddress) ? plain : [];
  }
  const titles = new Map<string, string>();
  const html = dt.getData("text/html");
  if (html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    for (const a of Array.from(doc.querySelectorAll("a[href]"))) {
      const href = a.getAttribute("href") ?? "";
      const text = (a.textContent ?? "").replace(/\s+/g, " ").trim();
      if (text && text !== href && !titles.has(href)) titles.set(href, text.slice(0, 200));
    }
  }
  return Array.from(new Set(found)).map((url) => ({ url, title: titles.get(url) ?? null }));
}

function carriesUrl(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  const types = Array.from(dt.types);
  return !types.includes("Files") && (types.includes("text/uri-list") || types.includes("text/plain"));
}

function logUrlDrop(via: string, count: number) {
  void invoke("debug_log", { message: `url-drop via ${via}: ${count} address(es)` }).catch(() => {});
}

/// `accept` is asked at the moment of the drop (not after the paths were
/// made lasting): a drop it turns down reaches the handler as "leave".
export function onFileDrop(
  handler: (event: FileDropEvent) => void,
  accept: () => boolean = () => true,
): Promise<UnlistenFn> {
  const webview = getCurrentWebview();
  // The same address may arrive two ways; the second sighting is dropped.
  const seen = new Map<string, number>();
  const firstSighting = (url: string) => {
    const now = Date.now();
    const before = seen.get(url);
    seen.set(url, now);
    return before === undefined || now - before > 1500;
  };
  // A drag that starts inside the page (a lane, a picture) is no import.
  let insideDrag = false;
  const dragStart = () => {
    insideDrag = true;
  };
  const dragEnd = () => {
    insideDrag = false;
  };
  const htmlOver = (ev: DragEvent) => {
    if (insideDrag || !carriesUrl(ev.dataTransfer)) return;
    ev.preventDefault(); // without this the page would try to load the address
    handler({ type: ev.type === "dragenter" ? "enter" : "over" });
  };
  const htmlLeave = (ev: DragEvent) => {
    if (!insideDrag && ev.relatedTarget === null) handler({ type: "leave" });
  };
  const htmlDrop = (ev: DragEvent) => {
    if (insideDrag || !carriesUrl(ev.dataTransfer)) return;
    const urls = urlsFromTransfer(ev.dataTransfer);
    if (urls.length === 0) return;
    ev.preventDefault();
    logUrlDrop("html5", urls.length);
    if (!accept()) {
      handler({ type: "leave" });
      return;
    }
    const fresh = urls.filter((u) => firstSighting(u.url));
    if (fresh.length === 0) handler({ type: "leave" });
    else handler({ type: "drop", paths: [], failed: [], urls: fresh });
  };
  // Capture phase: a component that stops a drag event must not hide it.
  window.addEventListener("dragstart", dragStart, true);
  window.addEventListener("dragend", dragEnd, true);
  window.addEventListener("dragenter", htmlOver, true);
  window.addEventListener("dragover", htmlOver, true);
  window.addEventListener("dragleave", htmlLeave, true);
  window.addEventListener("drop", htmlDrop, true);

  /// `given`: the addresses a native drop target read itself; null for a
  /// drop that came through wry (Tauri's own events), which only has paths.
  const drop = async (allPaths: string[], failed: string[], given: DroppedUrl[] | null) => {
    const urlPaths: string[] = [];
    const paths: string[] = [];
    for (const p of allPaths) {
      if (urlFromDroppedPath(p)) urlPaths.push(p);
      else paths.push(p);
    }
    let urls = given ?? [];
    let via = "native";
    if (given === null && (urlPaths.length > 0 || allPaths.length === 0)) {
      // wry took a drop that carried addresses (Linux): it only passes them
      // on decoded and without title, the backend kept them as they came.
      const kept = await invoke<DroppedUrl[]>("take_dropped_urls").catch(() => [] as DroppedUrl[]);
      urls =
        kept.length > 0
          ? kept
          : urlPaths.flatMap((p) => {
              const url = urlFromDroppedPath(p);
              return url ? [{ url, title: null }] : [];
            });
      via = kept.length > 0 ? "wry+kept" : "wry";
    }
    urls = urls.filter((u) => isWebAddress(u.url));
    if (urls.length > 0 || urlPaths.length > 0) logUrlDrop(via, urls.length);
    urls = urls.filter((u) => firstSighting(u.url));
    const onlyAddresses = urlPaths.length > 0 || (given !== null && given.length > 0);
    if (!accept() || (paths.length === 0 && urls.length === 0 && onlyAddresses)) {
      // Turned down, or only addresses that were the app's own (a picture
      // dragged inside the window) or already taken the other way.
      handler({ type: "leave" });
      return;
    }
    if (paths.length === 0) {
      handler({ type: "drop", paths, failed, urls });
      return;
    }
    // Web addresses are no files and skip `adopt_dropped_paths`.
    invoke<{ paths: string[]; failed: string[] }>("adopt_dropped_paths", { paths })
      .then((r) => handler({ type: "drop", paths: r.paths, failed: [...failed, ...r.failed], urls }))
      // Taken as they came: still better than losing the drop.
      .catch(() => handler({ type: "drop", paths, failed, urls }));
  };
  const tauriDrop = webview.onDragDropEvent((event) => {
    const p = event.payload;
    if (p.type === "drop") void drop(p.paths, [], null);
    else handler({ type: p.type });
  });
  const nativeDrop = listen<NativeDrop>("native-file-drop", (event) => {
    const p = event.payload;
    if (p.label !== webview.label) return;
    if (p.type === "drop") void drop(p.paths, p.failed, p.urls ?? []);
    else handler({ type: p.type });
  });
  return Promise.all([tauriDrop, nativeDrop]).then(([a, b]) => () => {
    a();
    b();
    window.removeEventListener("dragstart", dragStart, true);
    window.removeEventListener("dragend", dragEnd, true);
    window.removeEventListener("dragenter", htmlOver, true);
    window.removeEventListener("dragover", htmlOver, true);
    window.removeEventListener("dragleave", htmlLeave, true);
    window.removeEventListener("drop", htmlDrop, true);
  });
}

/// What to tell the user about a drop's leftovers, or null when everything
/// arrived: names that couldn't be taken over, or that nothing usable came
/// at all (a mail program that hands over neither a file nor a message).
export function dropProblem(event: { paths: string[]; failed: string[]; urls?: DroppedUrl[] }): string | null {
  if (event.failed.length > 0) {
    return t("drop.failed").replace("{names}", event.failed.join(", "));
  }
  if (event.paths.length === 0 && !(event.urls && event.urls.length > 0)) return t("drop.nothingUsable");
  return null;
}
