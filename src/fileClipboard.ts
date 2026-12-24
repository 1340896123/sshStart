import { parentPath } from "./lib";
import type { FilePaste } from "./types";

export function isSameOrChild(path: string, directory: string) {
  return path === directory || path.startsWith(directory + "/");
}

// A tab viewing a moved directory (or one of its children) follows the move.
// Other tabs only need a reload if their own directory entries changed.
export function directoryAfterPaste(path: string, { movedFrom, destination }: FilePaste) {
  const current = path.replace(/\/+$/, "") || "/";
  if (movedFrom && isSameOrChild(current, movedFrom)) {
    return destination + current.slice(movedFrom.length);
  }
  if (current === parentPath(destination) || (movedFrom && current === parentPath(movedFrom))) {
    return current;
  }
}
