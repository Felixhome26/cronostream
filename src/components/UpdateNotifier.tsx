import { useEffect, useState } from "react";
import { openExternal } from "../utils/urlEntry";
import { t } from "../i18n";
import { useToast } from "../ToastContext";
import { markAnnounced, runAutoUpdateCheck, wasAnnounced } from "../utils/updateCheck";
import { websiteUrl, type WebsitePage } from "../utils/websiteLinks";
import { useWelcomeOpen } from "../utils/welcome";

/// How long after the start the background check begins: the start itself
/// (opening a stream, thumbnails) comes first.
const START_DELAY_MS = 15_000;
const HINT_DURATION_MS = 15_000;

/// Renders nothing; asks once a day (at most) whether a newer version exists
/// and, if so, shows a toast with buttons to the "what's new" page and the
/// download section, once per version. A failed check (offline, server down) is silent by design.
export default function UpdateNotifier() {
  const showToast = useToast();
  const welcomeOpen = useWelcomeOpen();
  const [found, setFound] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void runAutoUpdateCheck().then((version) => {
        if (!cancelled && version && !wasAnnounced(version)) setFound(version);
      });
    }, START_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  // Toasts sit above dialogs, so the hint waits for the welcome dialog to close.
  useEffect(() => {
    if (!found || welcomeOpen) return;
    markAnnounced(found);
    setFound(null);
    const open = (page: WebsitePage) => {
      void openExternal(websiteUrl(page)).then((ok) => ok || showToast(t("update.openError")));
    };
    showToast(t("update.available").replace("{version}", found), {
      durationMs: HINT_DURATION_MS,
      secondaryAction: { label: t("update.whatsNew"), onClick: () => open("whatsNew") },
      action: { label: t("update.download"), onClick: () => open("download") },
    });
  }, [found, welcomeOpen, showToast]);

  return null;
}
