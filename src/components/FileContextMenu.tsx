import { useLayoutEffect, useRef } from "react";
import {
  ArchiveRestore, ArrowUpToLine, Clipboard, ClipboardPaste, Copy, CopyPlus, Download, FileArchive, FilePenLine,
  FilePlus2, FolderOpen, FolderPlus, Pencil, RefreshCw, Scissors, SquarePlus, Trash2, type LucideIcon,
} from "lucide-react";
import type { RemoteFile } from "../types";

export type FileMenuState = { x: number; y: number; file?: RemoteFile };
export type FileMenuAction = "open" | "newTab" | "download" | "rename" | "copyName" | "copyPath"
  | "copy" | "cut" | "paste"
  | "compress" | "extract" | "createFile" | "createFolder" | "delete" | "upload" | "refresh";

interface Props {
  menu: FileMenuState;
  editable: boolean;
  canChange: boolean;
  canPaste: boolean;
  extractFolder?: string;
  onAction: (action: FileMenuAction) => void;
}

const archiveSuffix = /\.(?:zip|tar(?:\.gz|\.bz2|\.xz)?|tgz|tbz2?|txz|gz|bz2|xz)$/i;

export function extractionFolder(file: RemoteFile | undefined, files: RemoteFile[]) {
  if (!file || file.isDir || !archiveSuffix.test(file.name)) return;
  const stem = file.name.replace(archiveSuffix, "");
  const base = !stem || stem === "." || stem === ".." ? "解压文件" : stem;
  const names = new Set(files.map(item => item.name));
  let folder = base;
  for (let i = 2; names.has(folder); i++) folder = base + " (" + i + ")";
  return folder;
}

export function FileContextMenu({ menu, editable, canChange, canPaste, extractFolder, onAction }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const { file } = menu;
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const position = () => {
      node.style.left = Math.max(6, Math.min(menu.x, window.innerWidth - node.offsetWidth - 6)) + "px";
      node.style.top = Math.max(6, Math.min(menu.y, window.innerHeight - node.offsetHeight - 6)) + "px";
    };
    position();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, [menu, extractFolder]);

  const item = (action: FileMenuAction, Icon: LucideIcon, label: string, disabled = false, shortcut?: string) => (
    <button role="menuitem" type="button" disabled={disabled} className={action === "delete" ? "danger" : undefined}
      onClick={() => onAction(action)} title={label}>
      <Icon size={14} /><span>{label}</span>{shortcut && <kbd>{shortcut}</kbd>}
    </button>
  );

  return (
    <div ref={ref} className="file-context-menu" role="menu" onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}>
      {file ? (
        <>
          {file.isDir ? (
            <>
              {item("open", FolderOpen, "打开")}
              {item("newTab", SquarePlus, "在新标签页打开")}
            </>
          ) : (
            <>
              {editable && item("open", FilePenLine, "编辑")}
              {item("download", Download, "下载")}
            </>
          )}
          <span className="context-separator" />
          {item("cut", Scissors, "剪切", !canChange, "Ctrl+X")}
          {item("copy", CopyPlus, "复制", !canChange, "Ctrl+C")}
          {file.isDir
            ? item("paste", ClipboardPaste, "粘贴到此文件夹", !canPaste)
            : item("paste", ClipboardPaste, "粘贴", !canPaste, "Ctrl+V")}
          <span className="context-separator" />
          {item("rename", Pencil, "重命名", !canChange)}
          {item("copyName", Copy, "复制名称")}
          {item("copyPath", Clipboard, "复制路径")}
          <span className="context-separator" />
          {extractFolder && item("extract", ArchiveRestore, "解压到 " + extractFolder + "/", !canChange)}
          {item("compress", FileArchive, "压缩为 .tar.gz", !canChange)}
          {item("createFile", FilePlus2, "新建文件", !canChange)}
          {item("createFolder", FolderPlus, "新建文件夹", !canChange)}
          <span className="context-separator" />
          {item("delete", Trash2, "删除", !canChange)}
        </>
      ) : (
        <>
          {item("paste", ClipboardPaste, "粘贴", !canPaste, "Ctrl+V")}
          <span className="context-separator" />
          {item("upload", ArrowUpToLine, "上传文件")}
          {item("createFile", FilePlus2, "新建文件", !canChange)}
          {item("createFolder", FolderPlus, "新建文件夹", !canChange)}
          <span className="context-separator" />
          {item("copyPath", Clipboard, "复制当前路径")}
          {item("refresh", RefreshCw, "刷新")}
        </>
      )}
    </div>
  );
}
