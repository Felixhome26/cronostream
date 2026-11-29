import { useEffect, useRef, useState } from "react";
import { invoke } from "../../busy";
import { useDateInfo } from "../../utils/dateChoices";
import { KIND_ICON, PREVIEWABLE_KINDS } from "./FileTileGrid";

// Same limit as the grid's thumbnail queue: decoding is CPU-heavy.
const CONCURRENCY = 2;
const waiting: (() => Promise<unknown>)[] = [];
let active = 0;

function drain() {
  while (active < CONCURRENCY && waiting.length > 0) {
    active++;
    void waiting.shift()!().finally(() => {
      active--;
      drain();
    });
  }
}

/// Small preview of a collected file, read once the row is scrolled into
/// view. Kinds without a preview show their icon.
export default function CollectThumb({ path }: { path: string }) {
  const kind = useDateInfo(path)?.kind;
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver((entries) => setVisible(entries.some((e) => e.isIntersecting)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const wanted = visible && url === null && kind !== undefined && PREVIEWABLE_KINDS.has(kind);

  useEffect(() => {
    if (!wanted) return;
    // A row scrolled away again (or a closed dialog) drops its queued request.
    let cancelled = false;
    const request = () =>
      cancelled
        ? Promise.resolve()
        : invoke<string>("get_file_preview", { path })
            .then(setUrl)
            .catch(() => {
              // the icon stays
            });
    waiting.push(request);
    drain();
    return () => {
      cancelled = true;
    };
  }, [wanted, path]);

  return (
    <span className="collect-thumb" ref={ref}>
      {url ? <img src={url} alt="" /> : <span aria-hidden="true">{KIND_ICON[kind ?? "other"]}</span>}
    </span>
  );
}
