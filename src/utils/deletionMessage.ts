import { t } from "../i18n";

/// What a permanent deletion came to. Files another program holds open, or
/// in a write-protected folder, stay in the trash and are named as such.
export function deletionMessage(done: string, deleted: number, asked: number): string {
  const kept = asked - deleted;
  const parts = [];
  if (deleted > 0 || kept <= 0) parts.push(`${t(done)} (${deleted})`);
  if (kept > 0) parts.push(`${t("trash.notDeletable")} (${kept})`);
  return parts.join(" – ");
}
