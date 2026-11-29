import { useEffect, useState } from "react";
import { invoke } from "../../busy";
import { t } from "../../i18n";
import { formatDateTime } from "../../utils/datetime";

/// Context-menu line for a file that is already in the stream: the date
/// under which it lies there. Draws nothing if none is reported.
export default function StreamDateItem({ path }: { path: string }) {
  const [dates, setDates] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    setDates([]);
    invoke<string[]>("get_stream_dates", { path })
      .then((list) => !cancelled && setDates(list))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [path]);

  return (
    <>
      {dates.map((date, i) => (
        <div key={i} className="context-menu__label">
          {t("browser.inStreamDate")} {formatDateTime(date)}
        </div>
      ))}
    </>
  );
}
