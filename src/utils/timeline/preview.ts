import type { ItemInfo } from "../../types";
import { isUnshownPhoto } from "../mediaServer";

/// Per item, the version of a preview made anew in this session. Appended to
/// its thumbnail URL, so neither WebKit's cache nor ThumbImg's retry memory
/// answers with the old, empty one. Module-wide: it outlives the timeline.
export const previewVersions = new Map<string, number>();

/// Whether a file has a preview image that can be made anew from it.
export function canRegeneratePreview(item: ItemInfo): boolean {
  if (item.file_type === "image") return !isUnshownPhoto(item.stored_path);
  if (item.file_type === "video") return true;
  return item.file_type === "document" && (!!item.thumbnail_path || /\.(pdf|doc)$/i.test(item.stored_path));
}
