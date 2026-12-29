import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "./busy";
import { useConfirm } from "./ConfirmContext";
import { t } from "./i18n";

let open = 0;

function report() {
  void invoke("set_unsaved_work", { unsaved: open > 0 }).catch(() => {});
}

/// While `active`, closing the main window asks first: there is text or a
/// recording on screen that exists nowhere else yet.
export function useUnsavedWork(active: boolean) {
  useEffect(() => {
    if (!active) return;
    open++;
    report();
    return () => {
      open--;
      report();
    };
  }, [active]);
}

/// Asks the question when the backend holds a close back (`lib.rs`).
export function UnsavedWorkGuard() {
  const confirm = useConfirm();
  useEffect(() => {
    // A reloaded page starts with nothing open.
    report();
    const unlisten = listen("close-with-unsaved-work", () => {
      void confirm({
        title: t("unsaved.title"),
        body: t("unsaved.body"),
        confirmLabel: t("unsaved.confirm"),
        countdownSeconds: 0,
      }).then((yes) => {
        if (yes) void invoke("close_despite_unsaved_work");
      });
    });
    return () => {
      void unlisten.then((un) => un());
    };
  }, [confirm]);
  return null;
}
