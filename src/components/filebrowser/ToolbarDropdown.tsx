import { useEffect, useLayoutEffect, useRef, useState } from "react";

interface Props {
  label: string;
  disabled?: boolean;
  danger?: boolean;
  children: React.ReactNode;
}

/// A single pull-down button for the file-browser toolbars ("Aktionen ▾"):
/// bundles several batch actions that would otherwise each need their own
/// toolbar slot, so the row no longer wraps once the selection count makes
/// the labels longer.
///
/// Closes on an outside click, on Escape, and after any item inside is
/// clicked — callers don't need to manage that themselves.
export default function ToolbarDropdown({ label, disabled, danger, children }: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Placed by hand against the window: the pane around it cuts off what
  // sticks out, and in a small window that was the lower half of the menu.
  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      const menu = menuRef.current;
      const trigger = rootRef.current?.getBoundingClientRect();
      if (!menu || !trigger) return;
      const edge = 8;
      const below = window.innerHeight - trigger.bottom - 2 * edge;
      const above = trigger.top - 2 * edge;
      menu.style.maxHeight = "";
      const up = menu.offsetHeight > below && above > below;
      menu.style.maxHeight = `${Math.max(up ? above : below, 80)}px`;
      menu.style.top = `${up ? trigger.top - menu.offsetHeight - edge / 2 : trigger.bottom + edge / 2}px`;
      menu.style.left = `${Math.max(edge, Math.min(trigger.left, window.innerWidth - menu.offsetWidth - edge))}px`;
    }
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(ev: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) setOpen(false);
    }
    function onKeyDown(ev: KeyboardEvent) {
      if (ev.key === "Escape") setOpen(false);
    }
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  return (
    <div className="toolbar-dropdown" ref={rootRef}>
      <button
        type="button"
        className={"btn toolbar-dropdown__trigger" + (danger ? " btn--danger" : "")}
        disabled={disabled}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {label}
        <span className="toolbar-dropdown__caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div className="toolbar-dropdown__menu" ref={menuRef} role="menu" onClick={() => setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  );
}
