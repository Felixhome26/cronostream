/// A path or file name that never breaks the line: the folder part gives way
/// first, so the file name stays readable; all of it is in the tooltip.
export function PathText({ path, className }: { path: string; className?: string }) {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return (
    <span className={"path-text" + (className ? ` ${className}` : "")} title={path || undefined}>
      {cut > 0 && <span className="path-text__folder">{path.slice(0, cut)}</span>}
      {/* A space keeps the line's height while there is nothing to name. */}
      <span className="path-text__name">{(cut > 0 ? path.slice(cut) : path) || "\u00a0"}</span>
    </span>
  );
}

interface ProgressStatusProps {
  /// What is going on, with its count.
  text: React.ReactNode;
  /// Remaining time, at the right edge.
  eta?: string | null;
  /// The file at hand, on a line of its own; "" keeps the line free.
  current?: string;
}

/// The words under every progress bar. Always the same height, and nothing in
/// it moves when names, counts or the remaining time change in length.
export default function ProgressStatus({ text, eta, current }: ProgressStatusProps) {
  return (
    <div className="progress-status">
      <div className="progress-status__line">
        <span className="progress-status__text">{text}</span>
        {eta && <span className="progress-status__eta">{eta}</span>}
      </div>
      {current !== undefined && <PathText path={current} className="progress-status__current" />}
    </div>
  );
}

/// A button's words when they change while it is on screen (a countdown,
/// "checking…"): as wide as the longest of them from the start, so neither
/// the button nor its neighbours move.
export function SteadyLabel({ children, widest }: { children: string; widest: string }) {
  return (
    <span className="steady-label" data-widest={widest}>
      {children}
    </span>
  );
}
