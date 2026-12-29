import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "../../busy";
import { t, tf, tn } from "../../i18n";
import { useProgress } from "../../ProgressContext";
import { useToast } from "../../ToastContext";
import { formatEta } from "../../utils/eta";
import ProgressStatus from "../ProgressStatus";

type Scheme = "type_year_month" | "type_year" | "year_month" | "year_month_day";

const SCHEMES: Scheme[] = ["type_year_month", "type_year", "year_month", "year_month_day"];

interface FolderLayout {
  scheme: Scheme | null;
  dateInName: boolean;
}

interface TidyPreview {
  total: number;
  moves: number;
  folders: number;
  exampleFrom: string | null;
  exampleTo: string | null;
}

interface TidyReport {
  moved: number;
  unchanged: number;
  missing: number;
  failed: { name: string; reason: string }[];
  failedCount: number;
  cancelled: boolean;
  /// Set when the emergency brake ended it early: why, as a sentence.
  stopped: string | null;
  logPath: string | null;
}

interface LogLine {
  from: string;
  to: string;
  error: string | null;
}

interface TidyProgress {
  id: string;
  done: number;
  total: number;
  lines: LogLine[];
}

/// Only the end of the log is kept on screen, the file has all of it.
const LOG_LINES_SHOWN = 200;

/// "Ordner aufräumen" under "Verwalten": picks the stream's folder scheme
/// and brings the files already there in line with it (`folder_tidy.rs`).
/// Until the button is pressed nothing changes, the preview only counts.
export default function FoldersTab({ onDataChanged }: { onDataChanged?: () => void }) {
  const { startOperation, finishOperation } = useProgress();
  const showToast = useToast();
  const [current, setCurrent] = useState<FolderLayout | null>(null);
  const [scheme, setScheme] = useState<Scheme>("type_year_month");
  const [dateInName, setDateInName] = useState(true);
  const [preview, setPreview] = useState<TidyPreview | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [report, setReport] = useState<TidyReport | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number; eta: number | null } | null>(null);
  const [log, setLog] = useState<LogLine[]>([]);
  const logRef = useRef<HTMLDivElement>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const reportRef = useRef<HTMLDivElement>(null);

  function failed(e: unknown) {
    showToast(typeof e === "string" ? e : t("folders.error"));
  }

  useEffect(() => {
    invoke<FolderLayout>("get_folder_layout")
      .then((layout) => {
        if (layout.scheme) setScheme(layout.scheme);
        setDateInName(layout.dateInName);
        setCurrent(layout);
      })
      .catch(failed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!current || runningId) return;
    let alive = true;
    setPreview(null);
    invoke<TidyPreview>("preview_folder_tidy", { scheme, dateInName })
      .then((result) => alive && setPreview(result))
      .catch((e) => alive && failed(e));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, scheme, dateInName, runningId]);

  useEffect(() => {
    const box = logRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [log]);

  // Both sit below the choices, out of sight in a small window.
  useEffect(() => {
    if (runningId) progressRef.current?.scrollIntoView({ block: "nearest" });
  }, [runningId]);
  useEffect(() => {
    if (report) reportRef.current?.scrollIntoView({ block: "start" });
  }, [report]);

  async function run() {
    const operationId = crypto.randomUUID();
    setRunningId(operationId);
    setReport(null);
    setLog([]);
    setProgress({ done: 0, total: preview?.total ?? 0, eta: null });
    const started = Date.now();
    const unlisten = await listen<TidyProgress>("folder-tidy-progress", ({ payload }) => {
      if (payload.id !== operationId) return;
      const { done, total, lines } = payload;
      const elapsed = (Date.now() - started) / 1000;
      // The first moments say little about the rest.
      setProgress({ done, total, eta: elapsed > 2 && done > 0 ? (elapsed / done) * (total - done) : null });
      if (lines.length > 0) setLog((prev) => [...prev, ...lines].slice(-LOG_LINES_SHOWN));
    }).catch(() => null);
    startOperation({ id: operationId, label: t("folders.progressLabel"), total: preview?.total ?? 0 });
    try {
      const result = await invoke<TidyReport>("tidy_folders", { scheme, dateInName, operationId });
      setReport(result);
      // Also as a toast, in case the tab was left meanwhile.
      if (result.stopped) showToast(result.stopped);
      setCurrent({ scheme, dateInName });
    } catch (e) {
      failed(e);
    } finally {
      unlisten?.();
      finishOperation(operationId);
      setRunningId(null);
      // Also after an error: some files may have moved before it, and the
      // timeline still holds their old paths.
      onDataChanged?.();
    }
  }

  const running = runningId !== null;
  const isCurrent = current?.scheme === scheme && current.dateInName === dateInName;

  return (
    <div className="archive-tab folders-tab">
      <p className="duplicates-tab__hint">{t("folders.hint")}</p>
      {SCHEMES.map((option) => (
        <label className="archive-tab__deep" key={option}>
          <input
            type="radio"
            name="folder-scheme"
            checked={scheme === option}
            onChange={() => setScheme(option)}
            disabled={running}
          />
          <span>
            {t(`folders.scheme.${option}`)}
            {current?.scheme === option && <em className="folders-tab__current"> {t("folders.current")}</em>}
            <small>{t(`folders.scheme.${option}Hint`)}</small>
          </span>
        </label>
      ))}
      <label className="archive-tab__deep">
        <input type="checkbox" checked={dateInName} onChange={(ev) => setDateInName(ev.target.checked)} disabled={running} />
        <span>
          {t("folders.dateInName")}
          <small>{t("folders.dateInNameHint")}</small>
        </span>
      </label>

      {preview && !running && (
        <div className="archive-tab__section folders-tab__preview">
          {preview.exampleTo && (
            <p className="folders-tab__example">
              <span>{t("folders.example")}</span>
              {preview.exampleFrom !== preview.exampleTo && <code>{preview.exampleFrom}</code>}
              <code>→ {preview.exampleTo}</code>
            </p>
          )}
          <p className="archive-tab__summary">
            {preview.moves === 0
              ? t("folders.nothingToDo")
              : tf("folders.previewMoves", { moves: preview.moves, total: preview.total })}{" "}
            {preview.total > 0 && tn(preview.folders, "folders.previewFolders")}
          </p>
        </div>
      )}

      {running && progress && (
        <div className="archive-tab__section folders-tab__preview folders-tab__progress" ref={progressRef}>
          <progress value={progress.done} max={Math.max(progress.total, 1)} />
          <ProgressStatus
            text={tf("folders.progress", {
              percent: progress.total > 0 ? Math.floor((progress.done / progress.total) * 100) : 0,
              done: progress.done,
              total: progress.total,
            })}
            eta={progress.eta !== null ? tf("folders.eta", { time: formatEta(progress.eta) ?? "" }) : null}
            current={log[log.length - 1]?.to ?? ""}
          />
        </div>
      )}

      {running ? (
        <button className="btn" onClick={() => void invoke("cancel_copy_task", { taskId: runningId }).catch(() => {})}>
          {t("start.cancel")}
        </button>
      ) : (
        <button className="btn btn--primary" onClick={() => void run()} disabled={!preview || (isCurrent && preview.moves === 0)}>
          {t("folders.button")}
        </button>
      )}

      {report && (
        <div className="archive-tab__report" ref={reportRef}>
          {report.stopped && (
            <section className="archive-tab__section archive-tab__section--warn">
              <h3>⚠ {report.stopped}</h3>
              <div className="archive-tab__section-hint">{t("folders.stoppedHint")}</div>
            </section>
          )}
          <p className="archive-tab__summary">
            {report.cancelled && <>{t("folders.cancelled")} </>}
            {tn(report.moved, "folders.moved")}
            {report.unchanged > 0 && <> · {tn(report.unchanged, "folders.unchanged")}</>}
            {report.missing > 0 && <> · {tn(report.missing, "folders.missing")}</>}
          </p>
          {report.failedCount > 0 && (
            <section className="archive-tab__section archive-tab__section--warn">
              <h3>⚠ {tn(report.failedCount, "folders.failed")}</h3>
              <div className="archive-tab__section-hint">{t("folders.failedHint")}</div>
              <ul className="archive-tab__list">
                {report.failed.map((item, index) => (
                  <li key={index}>
                    <strong>{item.name}</strong> <span>{item.reason}</span>
                  </li>
                ))}
                {report.failedCount > report.failed.length && (
                  <li>{tf("archive.more", { count: report.failedCount - report.failed.length })}</li>
                )}
              </ul>
            </section>
          )}
          {report.logPath && (
            <button
              className="btn"
              onClick={() =>
                void invoke<boolean>("open_path_checked", { path: report.logPath }).catch((e) => failed(e))
              }
            >
              {t("folders.openLog")}
            </button>
          )}
        </div>
      )}

      {log.length > 0 && (
        <section className="folders-tab__log-section">
          <h3>{t("folders.log")}</h3>
          <div className="archive-tab__section-hint">{tf("folders.logHint", { count: LOG_LINES_SHOWN })}</div>
          <div className="folders-tab__log" ref={logRef}>
            {log.map((line, index) => (
              <div key={index} className={line.error ? "folders-tab__log-error" : undefined}>
                {line.error && "⚠ "}
                {line.from} → {line.to}
                {line.error && <small>{line.error}</small>}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
