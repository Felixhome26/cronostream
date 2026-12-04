import { useEffect, useRef, useState } from "react";
import { invoke } from "../../busy";
import { t } from "../../i18n";

/// Page sizes in PDF points, `[width, height]` per page.
export type PdfPageSizes = [number, number][];

/// Renders one page of a PDF entry `width` pixels wide via PDFium (see
/// `document_view_commands.rs`) and hands back an object URL for it. The
/// caller owns the URL and revokes it.
export async function renderPdfPage(itemId: string, page: number, width: number): Promise<string> {
  const bytes = await invoke<ArrayBuffer>("render_pdf_page", { id: itemId, page, width: Math.round(width) });
  return URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
}

interface Props {
  itemId: string;
  /// Shown in place of the first page while it is still being drawn.
  placeholderUrl?: string;
  /// Double-click on a page or the page's zoom button: open that page in
  /// the freed full-screen layer.
  onFree: (page: number, sizes: PdfPageSizes) => void;
  /// PDFium could not open the file (damaged, password-protected): the
  /// caller falls back to its thumbnail and "In Standard-App öffnen".
  onUnavailable: () => void;
}

/// A PDF read in the detail viewer itself: every page stacked in a
/// scrolling column, each one drawn only once it comes near the visible
/// part — a long document costs nothing for the pages nobody scrolls to.
/// Remounted per entry (keyed by the caller), so nothing of one PDF's
/// pages survives into the next.
export default function PdfPages({ itemId, placeholderUrl, onFree, onUnavailable }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState<PdfPageSizes | null>(null);
  const [urls, setUrls] = useState<Record<number, string>>({});
  const requested = useRef(new Set<number>());
  const created = useRef<string[]>([]);
  const unmounted = useRef(false);
  const onUnavailableRef = useRef(onUnavailable);
  onUnavailableRef.current = onUnavailable;

  useEffect(() => {
    unmounted.current = false;
    invoke<PdfPageSizes>("get_pdf_page_sizes", { id: itemId })
      .then((loaded) => {
        if (unmounted.current) return;
        if (loaded.length === 0) onUnavailableRef.current();
        else setSizes(loaded);
      })
      .catch(() => {
        if (!unmounted.current) onUnavailableRef.current();
      });
    return () => {
      unmounted.current = true;
      for (const url of created.current) URL.revokeObjectURL(url);
      created.current = [];
    };
  }, [itemId]);

  // Draws each page as it comes within a screen's height of the visible
  // part. The width is the page's own on screen, in device pixels, rounded
  // up to 100 so neighbouring sizes share one rendition size.
  useEffect(() => {
    const root = scrollRef.current;
    if (!sizes || !root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const page = Number((entry.target as HTMLElement).dataset.page);
          if (requested.current.has(page)) continue;
          requested.current.add(page);
          const pageWidth = (entry.target as HTMLElement).clientWidth || root.clientWidth;
          const width = Math.ceil((pageWidth * window.devicePixelRatio) / 100) * 100;
          renderPdfPage(itemId, page, width)
            .then((url) => {
              if (unmounted.current) {
                URL.revokeObjectURL(url);
                return;
              }
              created.current.push(url);
              setUrls((prev) => ({ ...prev, [page]: url }));
            })
            .catch(() => {
              // Allowed to try again when the page next comes into view.
              requested.current.delete(page);
            });
        }
      },
      { root, rootMargin: `${root.clientHeight}px 0px` },
    );
    for (const el of root.querySelectorAll<HTMLElement>("[data-page]")) observer.observe(el);
    return () => observer.disconnect();
  }, [sizes, itemId]);

  if (!sizes) {
    return placeholderUrl ? (
      <div className="viewer-pdf">
        <div className="viewer-pdf__page">
          <img src={placeholderUrl} alt="" />
        </div>
      </div>
    ) : (
      <span className="timeline-tile__icon timeline-tile__icon--large">📄</span>
    );
  }

  return (
    <div
      className="viewer-pdf"
      ref={scrollRef}
      onClick={(ev) => ev.stopPropagation()}
      onMouseDown={(ev) => {
        // On the column itself (its scrollbar, the gaps between pages): a
        // scroll, never the start of dragging the file out of the viewer.
        if (ev.target === ev.currentTarget) ev.stopPropagation();
      }}
    >
      {sizes.map(([w, h], page) => {
        const url = urls[page] ?? (page === 0 ? placeholderUrl : undefined);
        return (
          <div
            key={page}
            data-page={page}
            className="viewer-pdf__page"
            style={{ aspectRatio: `${w} / ${h}` }}
            onDoubleClick={(ev) => {
              ev.stopPropagation();
              onFree(page, sizes);
            }}
            title={t("timeline.pdfPageZoomHint")}
          >
            {url && <img src={url} alt="" draggable={false} />}
            <span className="viewer-pdf__page-number">
              {page + 1} / {sizes.length}
            </span>
          </div>
        );
      })}
    </div>
  );
}
