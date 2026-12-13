import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { t } from "../i18n";
import { listItems } from "../types";
import { formatDateTime } from "./datetime";

/// Web addresses dragged in from a browser become diary entries whose text
/// is "title\nURL" plus an optional note (see `saveUrlEntries`). No extra
/// column: an entry counts as a link entry exactly when its text has that shape, which also makes
/// hand-written entries of that shape show up as links.

const URL_RE = /^https?:\/\/\S+$/i;

/// A web address dragged in, with the page or link title the browser handed
/// along (none when it gave none). See `src/utils/fileDrop.ts`.
export type DroppedUrl = { url: string; title: string | null };

/// An http(s) address that is not one of the app's own pages (a picture
/// dragged inside the window carries its local address). Same rule as
/// `web_address` in `src-tauri/src/dropped_urls.rs`.
export function isWebAddress(url: string): boolean {
  if (!URL_RE.test(url.trim())) return false;
  try {
    const host = new URL(url.trim()).hostname.toLowerCase();
    return !(
      host === "" ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "[::1]" ||
      host === "0.0.0.0" ||
      host.startsWith("127.")
    );
  } catch {
    return false;
  }
}

/// "Title\nURL", optionally followed by a note (any further lines).
export function parseUrlEntry(text: string | null | undefined): { title: string; url: string; note: string } | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  const first = lines.map((l, i) => [l.trim(), i] as const).filter(([l]) => l);
  if (first.length < 2) return null;
  const [[title], [url, urlIndex]] = [first[0], first[1]];
  if (!URL_RE.test(url) || URL_RE.test(title)) return null;
  return { title, url, note: lines.slice(urlIndex + 1).join("\n").trim() };
}

/// On Linux the drop reaches us as a "path": wry strips `file://` and
/// percent-decodes whatever it gets, an http(s) address included, and
/// collapses nothing else. Re-encoding gives back a valid address (only
/// characters that were encoded delimiters, like %26, can't be recovered).
export function urlFromDroppedPath(path: string): string | null {
  const m = /^(https?):\/{1,2}(.+)$/i.exec(path.trim());
  if (!m) return null;
  try {
    return encodeURI(`${m[1].toLowerCase()}://${m[2]}`);
  } catch {
    return null;
  }
}

/// Offline stand-in for the page title: the page itself is not fetched.
/// Domain without "www.", plus the last readable path segment if any.
export function titleFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./i, "");
    const seg = u.pathname.split("/").filter(Boolean).pop();
    let readable = "";
    if (seg) {
      readable = decodeURIComponent(seg).replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[-_+]+/g, " ").trim();
    }
    return readable && readable.length <= 60 && /[a-zA-ZÀ-ÿ]{3}/.test(readable) ? `${host} – ${readable}` : host;
  } catch {
    return url;
  }
}

export function urlEntryText(url: string, title?: string): string {
  const t = (title ?? titleFromUrl(url)).replace(/\s+/g, " ").trim() || url;
  return `${t}\n${url}`;
}

/// Date of the existing entry for each address already filed as a link
/// entry (oldest wins). Empty when the items can't be read.
export async function knownUrls(): Promise<Map<string, string>> {
  const known = new Map<string, string>();
  try {
    for (const item of await listItems()) {
      const link = item.file_type === "diary" ? parseUrlEntry(item.diary_text) : null;
      if (link && !known.has(link.url)) known.set(link.url, item.resolved_timestamp);
    }
  } catch {
    // saving beats not asking
  }
  return known;
}

/// When the address was filed before (ISO), or null.
export async function earlierEntryDate(url: string): Promise<string | null> {
  return (await knownUrls()).get(url) ?? null;
}

/// Entry text: title, address, and the note below if there is one.
export function composeUrlEntry(title: string, url: string, note: string): string {
  const tt = title.replace(/\s+/g, " ").trim() || titleFromUrl(url);
  const n = note.trim();
  return n ? `${tt}\n${url}\n\n${n}` : `${tt}\n${url}`;
}

/// Several addresses at once (or the drop box, which has no room for a
/// dialog): one diary entry per address, dated now, titled as the browser
/// gave it, no note. An address that already has an entry is asked about
/// first. Returns how many were saved; a failed save rejects with the
/// backend's message (no stream open, for one).
export async function saveUrlEntries(urls: DroppedUrl[]): Promise<number> {
  const known = await knownUrls();
  let saved = 0;
  const done = new Set<string>();
  for (const { url, title } of urls) {
    if (done.has(url)) continue;
    done.add(url);
    const earlier = known.get(url);
    if (earlier) {
      const again = await ask(t("url.duplicateQuestion").replace("{date}", formatDateTime(earlier) ?? ""), {
        kind: "warning",
        okLabel: t("url.duplicateAdd"),
        cancelLabel: t("url.duplicateSkip"),
      });
      if (!again) continue;
    }
    await invoke("save_diary_entry", {
      id: null,
      text: urlEntryText(url, title ?? undefined),
      timestamp: new Date().toISOString(),
      removeAttachmentIds: [],
      addAttachments: [],
    });
    saved += 1;
  }
  return saved;
}

/// Opens an address in the system browser through the backend (own command,
/// see `open_external_url`). Resolves to false when it did not work.
export async function openExternal(url: string): Promise<boolean> {
  try {
    await invoke("open_external_url", { url });
    return true;
  } catch {
    return false;
  }
}
