import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open, save } from "@tauri-apps/plugin-dialog";
import { FileActionDialog, type FileActionPrompt } from "./FileActionDialog";
import { FileContextMenu, extractionFolder, type FileMenuAction, type FileMenuState } from "./FileContextMenu";
import { FileEditor } from "./FileEditor";
import {
  ArrowDownToLine,
  ArrowLeft,
  ArrowUpDown,
  ArrowUpToLine,
  ChevronDown,
  ChevronUp,
  Clipboard,
  ClipboardPaste,
  Copy,
  Scissors,
  FilePenLine,
  Folder,
  FolderOpen,
  FolderPlus,
  Home,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { directoryAfterPaste, isSameOrChild } from "../fileClipboard";
import { formatBytes, isTauri, joinRemotePath, parentPath, uid } from "../lib";
import type { FileClipboard, RemoteFile, ServerProfile, SessionState, TransferRequest } from "../types";

interface Props {
  session: SessionState;
  server: ServerProfile;
  onUpdate: (patch: Partial<SessionState>) => void;
  uploadStatus?: string;
  onTransfer: (request: TransferRequest, operation: (transferId: string) => Promise<void>) => Promise<"completed" | "cancelled">;
}

type SortKey = "name" | "size" | "modified" | "permissions";
type SortDirection = "asc" | "desc";
type ColumnWidths = Record<SortKey, number>;
type EditorTab = { key: string; file: RemoteFile; dirty: boolean };
type FileListState = {
  id: string;
  path: string;
  pathDraft: string;
  files: RemoteFile[];
  loading: boolean;
  loadingDirectory?: string;
  error: string;
  filter: string;
  selected?: string;
  sort: { key: SortKey; direction: SortDirection };
  columnWidths: ColumnWidths;
};
type FileIconName = "archive" | "code" | "config" | "file" | "folder" | "image" | "json" | "markdown" | "shell" | "text";
type SystemFileIconRequest = { key: string; fileName: string; isDir: boolean };
type SystemFileIcon = { key: string; dataUrl: string };
type LocalUploadManifest = {
  files: Array<{ localPath: string; relativePath: string }>;
  directories: string[];
  skippedEntries: number;
};
type FileDropTarget = { path: string };
type RemotePathLocation = { directory: string; files: RemoteFile[]; selectedFile?: string | null };

const COMMON_TEXT_EXTENSIONS = new Set([
  "astro", "bash", "bat", "c", "cc", "cfg", "cjs", "cmake", "cmd", "conf", "cpp", "css", "csv",
  "dockerignore", "editorconfig", "env", "fish", "gitattributes", "gitignore", "go", "gql", "graphql", "h",
  "hpp", "htm", "html", "ini", "java", "js", "json", "jsonc", "jsx", "kt", "kts", "less", "log", "lua",
  "markdown", "md", "mjs", "path", "php", "properties", "ps1", "py", "rb", "rs", "sass", "scss", "service",
  "sh", "socket", "sql", "svelte", "swift", "target", "timer", "toml", "ts", "tsx", "txt", "vue", "xml",
  "yaml", "yml", "zsh",
]);
const COMMON_TEXT_NAMES = new Set([
  ".babelrc", ".bashrc", ".browserslistrc", ".dockerignore", ".editorconfig", ".gitattributes", ".gitignore", ".npmignore",
  ".npmrc", ".prettierrc", ".profile", ".stylelintrc", ".vimrc", ".wgetrc", ".zshrc", "cmakelists.txt", "dockerfile",
  "fstab", "gemfile", "hosts", "justfile", "license", "makefile", "procfile", "rakefile", "readme",
]);

const DEMO_FILES: RemoteFile[] = [
  { name: "apps", path: "/apps", isDir: true, size: 0, permissions: "drwxr-xr-x", modified: 1785313920 },
  { name: "backups", path: "/backups", isDir: true, size: 0, permissions: "drwxr-x---", modified: 1785309600 },
  { name: "etc", path: "/etc", isDir: true, size: 0, permissions: "drwxr-xr-x", modified: 1785266400 },
  { name: "home", path: "/home", isDir: true, size: 0, permissions: "drwxr-xr-x", modified: 1785223200 },
  { name: "opt", path: "/opt", isDir: true, size: 0, permissions: "drwxr-xr-x", modified: 1785136800 },
  { name: "var", path: "/var", isDir: true, size: 0, permissions: "drwxr-xr-x", modified: 1785050400 },
  { name: "deploy.sh", path: "/deploy.sh", isDir: false, size: 2387, permissions: "-rwxr-xr-x", modified: 1785314460 },
  { name: "healthcheck.log", path: "/healthcheck.log", isDir: false, size: 19424, permissions: "-rw-r--r--", modified: 1785313980 },
  { name: "release.tar.gz", path: "/release.tar.gz", isDir: false, size: 8249230, permissions: "-rw-r--r--", modified: 1785306000 },
];

const minimumColumnWidths: ColumnWidths = { name: 180, size: 82, modified: 138, permissions: 112 };
const defaultColumnWidths: ColumnWidths = { name: 340, size: 100, modified: 168, permissions: 126 };
const systemFileIconCache = new Map<string, string>();
const UPLOAD_CONCURRENCY = 3;

async function readFileLocation(server: ServerProfile, path: string, reveal: boolean): Promise<RemotePathLocation> {
  if (isTauri()) {
    if (reveal) return invoke<RemotePathLocation>("locate_remote_path", { server, path });
    return { directory: path, files: await invoke<RemoteFile[]>("list_directory", { server, path }) };
  }

  const name = path.split("/").pop();
  const selectedFile = reveal && DEMO_FILES.some((file) => file.name === name && !file.isDir) ? path : undefined;
  const directory = selectedFile ? parentPath(path) : path;
  return {
    directory,
    selectedFile,
    files: DEMO_FILES.map((file) => ({ ...file, path: joinRemotePath(directory, file.name) })),
  };
}

function createFileListState(id: string, path: string): FileListState {
  return {
    id,
    path,
    pathDraft: path,
    files: [],
    loading: false,
    error: "",
    filter: "",
    sort: { key: "name", direction: "asc" },
    columnWidths: { ...defaultColumnWidths },
  };
}

function fileListLabel(path: string) {
  if (path === "/") return "/";
  const normalized = path.replace(/\/+$/, "");
  return normalized.slice(normalized.lastIndexOf("/") + 1) || normalized;
}

function fileExtension(name: string) {
  const index = name.lastIndexOf(".");
  return index > -1 ? name.slice(index + 1).toLowerCase() : "";
}

function isCommonTextFile(file: RemoteFile) {
  if (file.isDir) return false;
  const name = file.name.toLowerCase();
  return COMMON_TEXT_NAMES.has(name)
    || name === ".env"
    || name.startsWith(".env.")
    || COMMON_TEXT_EXTENSIONS.has(fileExtension(name));
}

function fileIconName(file: RemoteFile): FileIconName {
  if (file.isDir) return "folder";
  const extension = fileExtension(file.name);
  if (/^(7z|bz2|gz|rar|tar|tbz2?|tgz|txz|xz|zip)$/.test(extension)) return "archive";
  if (/^(avif|bmp|gif|ico|jpe?g|png|svg|webp)$/.test(extension)) return "image";
  if (/^(md|markdown)$/.test(extension)) return "markdown";
  if (/^(json|jsonc)$/.test(extension)) return "json";
  if (/^(cfg|conf|env|ini|properties|toml|ya?ml)$/.test(extension) || file.name.startsWith(".")) return "config";
  if (/^(bash|bat|cmd|fish|ps1|sh|zsh)$/.test(extension)) return "shell";
  if (/^(astro|c|cc|cjs|cmake|cpp|css|go|graphql|gql|h|hpp|html?|java|js|jsx|kt|kts|less|lua|mjs|php|py|rb|rs|sass|scss|sql|svelte|swift|ts|tsx|vue|xml)$/.test(extension)) return "code";
  if (isCommonTextFile(file)) return "text";
  return "file";
}

function fileIconKey(file: RemoteFile) {
  if (file.isDir) return "folder";
  const name = file.name.toLowerCase();
  if (name.startsWith(".")) return `name:${name}`;
  const extension = fileExtension(name);
  return extension ? `extension:.${extension}` : `name:${name}`;
}

function FileGlyph({ file, systemIconUrl }: { file: RemoteFile; systemIconUrl?: string }) {
  const icon = fileIconName(file);
  const fallback = `/file-icons/${icon}.svg`;
  return (
    <img
      className="local-file-icon"
      src={systemIconUrl ?? fallback}
      alt=""
      aria-hidden="true"
      onError={({ currentTarget }) => {
        currentTarget.onerror = null;
        currentTarget.src = fallback;
      }}
    />
  );
}

function modifiedLabel(timestamp?: number) {
  if (!timestamp) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(timestamp * 1000));
}

function SortGlyph({ active, direction }: { active: boolean; direction: SortDirection }) {
  if (!active) return <ArrowUpDown size={10} />;
  return direction === "asc" ? <ChevronUp size={11} /> : <ChevronDown size={11} />;
}

export function FilePane({ session, server, onUpdate, uploadStatus, onTransfer }: Props) {
  const paneRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const pasteInFlight = useRef(false);
  const lastPaste = useRef(session.filePaste);
  const clipboard = session.fileClipboard;
  const selectedRowRef = useRef<HTMLTableRowElement>(null);
  const loadGenerations = useRef(new Map<string, symbol>());
  const serverRef = useRef(server);
  serverRef.current = server;
  const initialListIdRef = useRef(uid("file-list"));
  const [fileLists, setFileLists] = useState<FileListState[]>(() => [
    createFileListState(initialListIdRef.current, session.cwd),
  ]);
  const [activeListId, setActiveListId] = useState(initialListIdRef.current);
  const activeListIdRef = useRef(activeListId);
  const [menu, setMenu] = useState<FileMenuState>();
  const [prompt, setPrompt] = useState<FileActionPrompt>();
  const [operation, setOperation] = useState<string>();
  const [editorTabs, setEditorTabs] = useState<EditorTab[]>([]);
  const [activeEditorKey, setActiveEditorKey] = useState<string>();
  const [contentView, setContentView] = useState<"files" | "editor">("files");
  const [systemFileIcons, setSystemFileIcons] = useState<Record<string, string>>({});
  const [dropTarget, setDropTarget] = useState<FileDropTarget>();
  const [dropUploadStatus, setDropUploadStatus] = useState<string>();
  const currentDrop = useRef(0);
  const uploadMessage = uploadStatus ?? dropUploadStatus;
  const uploadDroppedPathsRef = useRef<(localPaths: string[], target: FileDropTarget) => Promise<void>>(async () => undefined);
  activeListIdRef.current = activeListId;

  const activeList = fileLists.find((list) => list.id === activeListId) ?? fileLists[0]!;
  const activeListRef = useRef(activeList);
  activeListRef.current = activeList;
  const { files, loading, error, filter, selected, pathDraft, sort, columnWidths } = activeList;

  const patchFileList = useCallback((
    listId: string,
    patch: Partial<FileListState> | ((current: FileListState) => Partial<FileListState>),
  ) => {
    setFileLists((current) => current.map((list) => {
      if (list.id !== listId) return list;
      return { ...list, ...(typeof patch === "function" ? patch(list) : patch) };
    }));
  }, []);

  const load = useCallback(async (path: string, listId = activeListIdRef.current, reveal = false) => {
    if (serverRef.current !== server) return;
    if (activeListIdRef.current === listId) setMenu(undefined);
    const generation = Symbol();
    loadGenerations.current.set(listId, generation);
    const isCurrent = () => serverRef.current === server && loadGenerations.current.get(listId) === generation;
    const inputPath = reveal ? path : path.trim();
    const normalizedPath = inputPath.startsWith("/") ? inputPath : `/${inputPath}`;
    patchFileList(listId, {
      loading: true, loadingDirectory: reveal ? undefined : normalizedPath, error: "",
      ...(!reveal && { files: [], selected: undefined }),
    });
    try {
      const location = await readFileLocation(server, normalizedPath, reveal);
      if (!isCurrent()) return;
      const selectedFile = location.selectedFile ?? undefined;
      patchFileList(listId, (current) => ({
        files: location.files,
        path: location.directory,
        pathDraft: location.directory,
        selected: selectedFile,
        filter: reveal ? "" : current.filter,
      }));
      if (activeListIdRef.current === listId) {
        onUpdate({ cwd: location.directory, selectedFile });
      }
    } catch (reason) {
      if (isCurrent()) patchFileList(listId, { error: String(reason) });
    } finally {
      if (isCurrent()) patchFileList(listId, { loading: false, loadingDirectory: undefined });
    }
  }, [onUpdate, patchFileList, server]);

  useEffect(() => {
    loadGenerations.current.clear();
    const initialList = createFileListState(uid("file-list"), session.cwd);
    activeListIdRef.current = initialList.id;
    setFileLists([initialList]);
    setActiveListId(initialList.id);
    setPrompt(undefined);
    setMenu(undefined);
    void load(session.cwd, initialList.id);
    return () => { loadGenerations.current.clear(); };
    // Navigation calls load directly after the initial session load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id, server]);

  useEffect(() => {
    if (!session.fileNavigation) return;
    setMenu(undefined);
    setContentView("files");
    void load(session.fileNavigation.path, activeListIdRef.current, true);
    // Only a new link click should navigate the current file list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.fileNavigation]);

  useEffect(() => {
    const paste = session.filePaste;
    if (!paste || paste === lastPaste.current) return;
    lastPaste.current = paste;
    for (const list of fileLists) {
      // Check the requested directory, not the one being left. Keep link navigation intact.
      const directory = list.loading ? list.loadingDirectory : list.path;
      if (!directory) continue;
      const path = directoryAfterPaste(directory, paste);
      if (path) void load(path, list.id);
    }
  }, [session.filePaste, fileLists, load]);

  useEffect(() => {
    if (contentView === "files") selectedRowRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeList.id, contentView, files, selected]);

  useEffect(() => {
    if (!isTauri() || files.length === 0) return;
    const requests = new Map<string, SystemFileIconRequest>();
    const cached: Record<string, string> = {};
    for (const file of files) {
      const key = fileIconKey(file);
      const dataUrl = systemFileIconCache.get(key);
      if (dataUrl) cached[key] = dataUrl;
      else if (!requests.has(key)) requests.set(key, { key, fileName: file.name, isDir: file.isDir });
    }
    if (Object.keys(cached).length > 0) {
      setSystemFileIcons((current) => ({ ...current, ...cached }));
    }
    if (requests.size === 0) return;

    let disposed = false;
    void invoke<SystemFileIcon[]>("get_system_file_icons", { requests: [...requests.values()] })
      .then((icons) => {
        if (disposed) return;
        const resolved: Record<string, string> = {};
        for (const icon of icons) {
          systemFileIconCache.set(icon.key, icon.dataUrl);
          resolved[icon.key] = icon.dataUrl;
        }
        setSystemFileIcons((current) => ({ ...current, ...resolved }));
      })
      .catch(() => {
        // Bundled file icons remain visible when the native Shell lookup is unavailable.
      });
    return () => {
      disposed = true;
    };
  }, [files]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(undefined);
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  const visibleFiles = useMemo(() => {
    const direction = sort.direction === "asc" ? 1 : -1;
    return files
      .filter((file) => file.name.toLowerCase().includes(filter.toLowerCase()))
      .sort((left, right) => {
        if (left.isDir !== right.isDir) return left.isDir ? -1 : 1;
        let result = 0;
        if (sort.key === "name") result = left.name.localeCompare(right.name, "zh-CN", { numeric: true, sensitivity: "base" });
        if (sort.key === "size") result = left.size - right.size;
        if (sort.key === "modified") result = (left.modified ?? 0) - (right.modified ?? 0);
        if (sort.key === "permissions") result = left.permissions.localeCompare(right.permissions);
        return result * direction;
      });
  }, [files, filter, sort]);

  const selectFile = (file: RemoteFile) => {
    tableRef.current?.focus({ preventScroll: true });
    patchFileList(activeList.id, { selected: file.path });
    onUpdate({ selectedFile: file.path });
  };

  const uploadFiles = useCallback(async (files: LocalUploadManifest["files"], directory: string) => {
    let next = 0;
    let cancelled = 0;
    let failed = 0;
    const worker = async () => {
      while (next < files.length) {
        const { localPath, relativePath } = files[next++];
        const remotePath = joinRemotePath(directory, relativePath);
        try {
          const result = await onTransfer(
            { direction: "upload", fileName: relativePath, sourcePath: localPath, destinationPath: remotePath },
            (transferId) => invoke("start_upload_file", { server, localPath, remotePath, transferId }),
          );
          if (result === "cancelled") cancelled++;
        } catch {
          failed++;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, files.length) }, worker));
    return { cancelled, failed };
  }, [onTransfer, server]);

  const upload = async () => {
    if (!isTauri()) return;
    const listId = activeList.id;
    const currentPath = activeList.path;
    const generation = loadGenerations.current.get(listId);
    const picked = await open({ multiple: true, directory: false });
    if (!picked) return;
    const files = (Array.isArray(picked) ? picked : [picked]).map(localPath => ({
      localPath, relativePath: localPath.split(/[\\/]/).pop() ?? "upload",
    }));
    const { failed } = await uploadFiles(files, currentPath);
    if (loadGenerations.current.get(listId) === generation) await load(currentPath, listId);
    if (failed) patchFileList(listId, { error: `${failed} 个文件上传失败，请在传输列表中查看详情。` });
  };

  const uploadDroppedPaths = useCallback(async (localPaths: string[], target: FileDropTarget) => {
    const listId = activeListRef.current.id;
    const currentPath = activeListRef.current.path;
    const generation = loadGenerations.current.get(listId);
    const batch = ++currentDrop.current;
    const showStatus = (message?: string) => {
      if (batch === currentDrop.current) setDropUploadStatus(message);
    };
    patchFileList(listId, { error: "" });
    showStatus("正在检查本地文件和文件夹…");
    try {
      const manifest = await invoke<LocalUploadManifest>("collect_local_upload_manifest", { paths: localPaths });
      const remoteDirectories = manifest.directories.map((path) => joinRemotePath(target.path, path));
      if (remoteDirectories.length > 0) {
        showStatus(`正在创建 ${remoteDirectories.length} 个远程文件夹…`);
        await invoke("create_directories", { server, paths: remoteDirectories });
      }

      showStatus();
      const { failed, cancelled } = await uploadFiles(manifest.files, target.path);
      if (loadGenerations.current.get(listId) === generation) await load(currentPath, listId);

      if (failed > 0) {
        patchFileList(listId, { error: `${failed} 个文件上传失败，请在传输列表中查看详情。` });
        return;
      }
      const completed = manifest.files.length - cancelled;
      const summary = [
        (completed > 0 || !cancelled) && `已上传 ${completed} 个文件到 ${target.path}`,
        cancelled > 0 && `已取消 ${cancelled} 个上传任务`,
        manifest.skippedEntries > 0 && `已跳过 ${manifest.skippedEntries} 个链接或重复项`,
      ].filter(Boolean).join("，");
      showStatus(summary);
      window.setTimeout(() => showStatus(), 2600);
    } catch (reason) {
      showStatus();
      patchFileList(listId, { error: String(reason) });
    }
  }, [load, patchFileList, server, uploadFiles]);
  uploadDroppedPathsRef.current = uploadDroppedPaths;

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlistenDrop: (() => void) | undefined;
    let unlistenScale: (() => void) | undefined;
    let scaleFactor = window.devicePixelRatio || 1;
    const webview = getCurrentWebview();

    const targetAtPosition = (physicalX: number, physicalY: number): FileDropTarget | undefined => {
      const root = paneRef.current;
      if (!root) return undefined;
      const x = physicalX / scaleFactor;
      const y = physicalY / scaleFactor;
      const bounds = root.getBoundingClientRect();
      if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return undefined;
      return { path: activeListRef.current.path };
    };

    void webview.window.scaleFactor().then((value) => {
      scaleFactor = value;
    });
    void webview.window.onScaleChanged(({ payload }) => {
      scaleFactor = payload.scaleFactor;
    }).then((unlisten) => {
      if (disposed) unlisten();
      else unlistenScale = unlisten;
    });
    void webview.onDragDropEvent(({ payload }) => {
      if (payload.type === "leave") {
        setDropTarget(undefined);
        return;
      }
      const target = targetAtPosition(payload.position.x, payload.position.y);
      if (payload.type === "enter" || payload.type === "over") {
        setDropTarget(target);
        return;
      }
      setDropTarget(undefined);
      if (target && payload.paths.length > 0) {
        void uploadDroppedPathsRef.current(payload.paths, target);
      }
    }).then((unlisten) => {
      if (disposed) unlisten();
      else unlistenDrop = unlisten;
    });
    return () => {
      disposed = true;
      unlistenDrop?.();
      unlistenScale?.();
    };
  }, []);

  const download = async (target?: RemoteFile) => {
    const file = target ?? files.find((item) => item.path === selected);
    if (!file || file.isDir || !isTauri()) return;
    const localPath = await save({ defaultPath: file.name });
    if (!localPath) return;
    try {
      await onTransfer(
        { direction: "download", fileName: file.name, sourcePath: file.path, destinationPath: localPath },
        (transferId) => invoke("start_download_file", { server, remotePath: file.path, localPath, transferId }),
      );
    } catch {
      patchFileList(activeList.id, { error: "下载失败，请在传输列表中查看详情。" });
    }
  };

  const openEditor = (file: RemoteFile) => {
    if (file.isDir || !isCommonTextFile(file)) return;
    const key = file.path;
    setEditorTabs((current) => current.some((tab) => tab.key === key)
      ? current
      : [...current, { key, file, dirty: false }]);
    setActiveEditorKey(key);
    setContentView("editor");
    patchFileList(activeList.id, { error: "" });
  };

  const activateEditor = (key: string) => {
    setActiveEditorKey(key);
    setContentView("editor");
  };

  const closeEditor = (tab: EditorTab) => {
    if (tab.dirty && !confirm(`关闭 ${tab.file.name}？未保存的修改将丢失。`)) return;
    const closingIndex = editorTabs.findIndex((item) => item.key === tab.key);
    const remaining = editorTabs.filter((item) => item.key !== tab.key);
    if (remaining.length === 0) {
      setEditorTabs([]);
      setActiveEditorKey(undefined);
      setContentView("files");
      return;
    }
    setEditorTabs(remaining);
    setActiveEditorKey((key) => key === tab.key
      ? remaining[Math.min(Math.max(0, closingIndex), remaining.length - 1)].key
      : key);
  };

  const closeAllEditors = () => {
    if (editorTabs.some((tab) => tab.dirty) && !confirm("关闭所有编辑器？未保存的修改将丢失。")) return;
    setEditorTabs([]);
    setActiveEditorKey(undefined);
    setContentView("files");
  };

  const handleEditorDirtyChange = (key: string, dirty: boolean) => {
    setEditorTabs((current) => current.map((tab) => tab.key === key ? { ...tab, dirty } : tab));
  };

  const handleEditorSaved = () => {
    void load(activeList.path, activeList.id);
  };

  const openFile = (file: RemoteFile) => {
    if (file.isDir) return void load(file.path, activeList.id);
    if (isCommonTextFile(file)) return void openEditor(file);
    return void download(file);
  };

  const canChange = isTauri() && !loading && !operation && !clipboard?.pending;
  const canPaste = canChange && !!clipboard;

  const capture = (action: FileClipboard["action"], file: RemoteFile) => {
    if (canChange) onUpdate({ fileClipboard: { action, file } });
  };

  const clearClipboardFor = (file: RemoteFile) => {
    if (clipboard && isSameOrChild(clipboard.file.path, file.path)) {
      onUpdate({ fileClipboard: undefined });
    }
  };

  const paste = async (destinationDir: string) => {
    if (!clipboard || !canPaste || pasteInFlight.current) return;
    const { file, action } = clipboard;
    const cut = action === "cut";
    const listId = activeList.id;
    const generation = loadGenerations.current.get(listId);
    pasteInFlight.current = true;
    onUpdate({ fileClipboard: { ...clipboard, pending: true } });
    try {
      const destination = await invoke<string>("paste_remote_path", {
        server, sourcePath: file.path, destinationDir, isDir: file.isDir, cut,
      });
      onUpdate({
        fileClipboard: cut ? undefined : clipboard,
        filePaste: { destination, movedFrom: cut ? file.path : undefined },
      });
    } catch (reason) {
      onUpdate({ fileClipboard: clipboard });
      if (serverRef.current === server && generation === loadGenerations.current.get(listId)) {
        patchFileList(listId, { error: String(reason) });
      }
    } finally {
      pasteInFlight.current = false;
    }
  };

  const handleFileKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (contentView !== "files" || prompt || event.defaultPrevented || event.nativeEvent.isComposing
      || (event.target as HTMLElement).closest("input, textarea, [contenteditable], dialog, .editor-panel")) return;
    if (event.key === "Escape" && !menu && clipboard && !clipboard.pending) {
      onUpdate({ fileClipboard: undefined });
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.repeat) return;
    const key = event.key.toLowerCase();
    if (key === "v" && canPaste) {
      void paste(activeList.path);
    } else if ((key === "c" || key === "x") && canChange) {
      const file = visibleFiles.find((item) => item.path === selected);
      if (!file) return;
      capture(key === "c" ? "copy" : "cut", file);
    } else return;
    setMenu(undefined);
    event.preventDefault();
    event.stopPropagation();
  };

  const extractFolder = useMemo(() => extractionFolder(menu?.file, files), [menu, files]);

  const change = async (label: string, perform: () => Promise<void | "deleted" | "notEmpty">, onNotEmpty?: () => void) => {
    if (!canChange) return;
    const { id, path } = activeList;
    const generation = loadGenerations.current.get(id);
    const current = () => serverRef.current === server && generation === loadGenerations.current.get(id);
    setOperation(label);
    try {
      const result = await perform();
      if (!current()) return;
      if (result === "notEmpty") {
        if (activeListIdRef.current === id) onNotEmpty?.();
        return;
      }
      await load(path, id);
    } catch (reason) {
      if (current()) patchFileList(id, { error: String(reason) });
    } finally {
      setOperation(undefined);
    }
  };

  const create = (directory: boolean) => {
    const title = directory ? "新建文件夹" : "新建文件";
    setPrompt({
      title, path: activeList.path, initialName: "", confirmLabel: "创建",
      onConfirm: (name) => void change(title, () => invoke<void>(directory ? "create_directory" : "create_remote_file", {
        server, path: joinRemotePath(activeList.path, name),
      })),
    });
  };

  const remove = (target?: RemoteFile) => {
    const file = target ?? files.find((item) => item.path === selected);
    if (!file || !canChange) return;
    const request = async (recursive: boolean) => {
      const result = await invoke<"deleted" | "notEmpty">("delete_remote_path", {
        server, path: file.path, isDir: file.isDir, recursive,
      });
      if (result === "deleted") clearClipboardFor(file);
      return result;
    };
    const ask = () => setPrompt({
      title: file.isDir ? "删除非空目录" : "删除文件",
      path: file.path,
      message: file.isDir
        ? "此目录非空，是否删除该目录及其中的全部文件和子目录？此操作不可撤销。"
        : "确定删除这个文件吗？此操作不可撤销。",
      confirmLabel: file.isDir ? "全部删除" : "删除",
      onConfirm: () => void change("正在删除 " + file.name, () => request(file.isDir)),
    });
    if (file.isDir) void change("正在检查 " + file.name, () => request(false), ask);
    else ask();
  };

  const rename = (file: RemoteFile) => {
    setPrompt({
      title: "重命名", path: file.path, initialName: file.name, confirmLabel: "重命名",
      onConfirm: (name) => {
        if (name === file.name) return;
        const targetPath = joinRemotePath(parentPath(file.path), name);
        void change("正在重命名 " + file.name, async () => {
          await invoke<void>("rename_remote_path", { server, sourcePath: file.path, targetPath });
          clearClipboardFor(file);
        });
      },
    });
  };

  const compress = (file: RemoteFile) => {
    const archivePath = file.path + ".tar.gz";
    const start = () => void change("正在压缩 " + file.name, () => invoke<void>("compress_remote_path", {
      server, sourcePath: file.path, archivePath,
    }));
    if (files.some((item) => item.path === archivePath)) {
      setPrompt({ title: "覆盖压缩包", path: archivePath, message: "压缩包已存在，确定覆盖吗？", confirmLabel: "覆盖", onConfirm: start });
    } else start();
  };

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch (reason) {
      patchFileList(activeList.id, { error: "复制失败：" + String(reason) });
    }
  };

  const toggleSort = (key: SortKey) => {
    patchFileList(activeList.id, (current) => ({
      sort: {
        key,
        direction: current.sort.key === key && current.sort.direction === "asc" ? "desc" : "asc",
      },
    }));
  };

  const beginResize = (key: SortKey, event: ReactPointerEvent<HTMLSpanElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = columnWidths[key];
    const onMove = (moveEvent: PointerEvent) => {
      patchFileList(activeList.id, (current) => ({
        columnWidths: {
          ...current.columnWidths,
          [key]: Math.max(minimumColumnWidths[key], startWidth + moveEvent.clientX - startX),
        },
      }));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const openMenu = (event: React.MouseEvent, file?: RemoteFile) => {
    event.preventDefault();
    event.stopPropagation();
    if (file) selectFile(file);
    setMenu({ x: event.clientX, y: event.clientY, file });
  };

  const handleMenuAction = (action: FileMenuAction) => {
    const file = menu?.file;
    setMenu(undefined);
    tableRef.current?.focus({ preventScroll: true });
    switch (action) {
      case "paste": return void paste(file?.isDir ? file.path : activeList.path);
      case "createFile": return create(false);
      case "createFolder": return create(true);
      case "upload": return void upload();
      case "refresh": return void load(activeList.path);
      case "copyPath": return void copyText(file?.path ?? activeList.path);
    }
    if (!file) return;
    switch (action) {
      case "open": return openFile(file);
      case "newTab": return addFileList(file.path);
      case "download": return void download(file);
      case "cut":
      case "copy": return capture(action, file);
      case "copyName": return void copyText(file.name);
      case "rename": return rename(file);
      case "compress": return compress(file);
      case "delete": return remove(file);
      case "extract":
        if (extractFolder) void change("正在解压 " + file.name, () => invoke<void>("extract_remote_archive", {
          server, archivePath: file.path, destinationPath: joinRemotePath(parentPath(file.path), extractFolder),
        }));
    }
  };

  const activateFileList = (list: FileListState) => {
    tableRef.current?.focus({ preventScroll: true });
    if (list.id === activeList.id) return;
    activeListIdRef.current = list.id;
    setActiveListId(list.id);
    setMenu(undefined);
    setContentView("files");
    onUpdate({ cwd: list.path, selectedFile: list.selected });
  };

  const addFileList = (path = activeList.path) => {
    tableRef.current?.focus({ preventScroll: true });
    const next = createFileListState(uid("file-list"), path);
    activeListIdRef.current = next.id;
    setFileLists((current) => [...current, next]);
    setActiveListId(next.id);
    setMenu(undefined);
    setContentView("files");
    onUpdate({ cwd: next.path, selectedFile: undefined });
    void load(next.path, next.id);
  };

  const closeFileList = (listId: string) => {
    if (fileLists.length === 1) return;
    loadGenerations.current.delete(listId);
    const closingIndex = fileLists.findIndex((list) => list.id === listId);
    if (closingIndex < 0) return;
    const remaining = fileLists.filter((list) => list.id !== listId);
    setFileLists(remaining);
    if (listId !== activeList.id) return;
    const next = remaining[Math.min(closingIndex, remaining.length - 1)];
    activeListIdRef.current = next.id;
    setActiveListId(next.id);
    setMenu(undefined);
    setContentView("files");
    onUpdate({ cwd: next.path, selectedFile: next.selected });
  };

  const columns: Array<{ key: SortKey; label: string }> = [
    { key: "name", label: "名称" },
    { key: "size", label: "大小" },
    { key: "modified", label: "修改时间" },
    { key: "permissions", label: "权限" },
  ];

  return (
    <div ref={paneRef} onKeyDown={handleFileKey} className={`pane file-pane ${dropTarget ? "drag-active" : ""} ${editorTabs.length > 0 ? "has-editors" : ""}`}>
      <div className="pane-header">
        <div className="pane-title"><Folder size={14} /><span>文件</span></div>
        <label className="file-search file-header-search">
          <Search size={12} />
          <input
            aria-label="筛选文件"
            value={filter}
            onChange={(event) => patchFileList(activeList.id, { filter: event.target.value })}
            placeholder="筛选"
          />
        </label>
        <span className="header-spacer" />
        <button className="icon-button quiet" title="上传文件" onClick={() => void upload()}><ArrowUpToLine size={13} /></button>
        <button className="icon-button quiet" title="下载选中文件" disabled={!selected || files.find((file) => file.path === selected)?.isDir} onClick={() => void download()}><ArrowDownToLine size={13} /></button>
        {clipboard && (
          <button className="icon-button quiet" title="粘贴到当前目录 (Ctrl+V)" disabled={!canPaste} onClick={() => void paste(activeList.path)}>
            <ClipboardPaste size={13} />
          </button>
        )}
        <button className="icon-button quiet" title="新建文件夹" disabled={!canChange} onClick={() => create(true)}><FolderPlus size={13} /></button>
        <button className="icon-button quiet danger-hover" title="删除" disabled={!selected || !canChange} onClick={() => remove()}><Trash2 size={13} /></button>
        <button className={`icon-button quiet ${loading ? "spinning" : ""}`} title="刷新" onClick={() => void load(activeList.path, activeList.id)}><RefreshCw size={13} /></button>
      </div>
      <div className="file-list-tabs" role="tablist" aria-label="文件目录列表">
        <div className="file-list-tab-scroll">
          {fileLists.map((list) => (
            <div className={`file-list-tab ${list.id === activeList.id ? "active" : ""}`} key={list.id}>
              <button
                className="file-list-tab-select"
                type="button"
                role="tab"
                aria-selected={list.id === activeList.id}
                title={list.path}
                onClick={() => activateFileList(list)}
              >
                <Folder size={11} />
                <span>{fileListLabel(list.path)}</span>
              </button>
              {fileLists.length > 1 && (
                <button
                  className="file-list-tab-close"
                  type="button"
                  title={`关闭 ${list.path}`}
                  aria-label={`关闭 ${list.path}`}
                  onClick={() => closeFileList(list.id)}
                >
                  <X size={10} />
                </button>
              )}
            </div>
          ))}
        </div>
        <button className="file-list-add" type="button" title="新增文件列表" aria-label="新增文件列表" onClick={() => addFileList()}>
          <Plus size={12} />
        </button>
      </div>
      {editorTabs.length > 0 && (
        <div className="editor-tabs" role="tablist" aria-label="已打开的编辑器">
          <div className="editor-tab-scroll">
            {editorTabs.map((tab) => (
              <div className={`editor-tab ${tab.key === activeEditorKey ? "active" : ""}`} key={tab.key}>
                <button
                  className="editor-tab-select"
                  type="button"
                  role="tab"
                  aria-selected={tab.key === activeEditorKey}
                  title={tab.file.path}
                  onClick={() => activateEditor(tab.key)}
                >
                  <FilePenLine size={11} />
                  <span>{tab.file.name}</span>
                  {tab.dirty && <span className="editor-tab-dirty" title="未保存" />}
                </button>
                <button
                  className="editor-tab-close"
                  type="button"
                  title={`关闭 ${tab.file.name}`}
                  aria-label={`关闭 ${tab.file.name}`}
                  onClick={() => closeEditor(tab)}
                >
                  <X size={10} />
                </button>
              </div>
            ))}
          </div>
          <button className="editor-tab-close-all" type="button" title="关闭所有编辑器" aria-label="关闭所有编辑器" onClick={closeAllEditors}>
            <X size={10} />
          </button>
        </div>
      )}
      <div className="file-toolbar">
        <button className="icon-button quiet" title="返回上级目录" disabled={activeList.path === "/"} onClick={() => void load(parentPath(activeList.path), activeList.id)}><ArrowLeft size={13} /></button>
        <button className="icon-button quiet" title="根目录" onClick={() => void load("/", activeList.id)}><Home size={12} /></button>
        <label className="path-field" title={activeList.path}>
          <FolderOpen size={12} />
          <input
            aria-label="远程路径"
            value={pathDraft}
            onChange={(event) => patchFileList(activeList.id, { pathDraft: event.target.value })}
            onBlur={() => patchFileList(activeList.id, { pathDraft: activeList.path })}
            onKeyDown={(event) => {
              if (event.key === "Enter") void load(pathDraft, activeList.id);
              if (event.key === "Escape") patchFileList(activeList.id, { pathDraft: activeList.path });
            }}
          />
        </label>
        <button className="icon-button quiet path-copy-button" type="button" title="复制当前路径" aria-label="复制当前路径" onClick={() => void copyText(activeList.path)}>
          <Clipboard size={12} />
        </button>
      </div>
      {editorTabs.length > 0 && (
        <div className="editor-panel" hidden={contentView !== "editor"}>
          {editorTabs.map((tab) => (
            <FileEditor
              key={tab.key}
              server={server}
              sessionId={session.id}
              file={tab.file}
              active={tab.key === activeEditorKey}
              onDirtyChange={(dirty) => handleEditorDirtyChange(tab.key, dirty)}
              onSaved={handleEditorSaved}
            />
          ))}
        </div>
      )}
      {contentView !== "editor" && (error ? <div className="pane-error">无法完成操作：{error}<button onClick={() => patchFileList(activeList.id, { error: "" })}>关闭</button></div> : (
        <div ref={tableRef} className="file-table-wrap" tabIndex={0} onContextMenu={(event) => openMenu(event)}>
          <table className="file-table">
            <colgroup>
              {columns.map((column) => <col key={column.key} style={{ width: columnWidths[column.key] }} />)}
            </colgroup>
            <thead>
              <tr>
                {columns.map((column) => (
                  <th key={column.key} aria-sort={sort.key === column.key ? (sort.direction === "asc" ? "ascending" : "descending") : "none"}>
                    <button className="column-sort" onClick={() => toggleSort(column.key)}>
                      <span>{column.label}</span>
                      <SortGlyph active={sort.key === column.key} direction={sort.direction} />
                    </button>
                    <span className="column-resizer" role="separator" aria-label={`调整${column.label}列宽`} onPointerDown={(event) => beginResize(column.key, event)} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visibleFiles.map((file) => (
                <tr
                  key={file.path}
                  ref={selected === file.path ? selectedRowRef : undefined}
                  className={selected === file.path ? "selected" : ""}
                  data-cut={clipboard?.action === "cut" && clipboard.file.path === file.path ? true : undefined}
                  onClick={() => selectFile(file)}
                  onDoubleClick={() => openFile(file)}
                  onContextMenu={(event) => openMenu(event, file)}
                >
                  <td><FileGlyph file={file} systemIconUrl={systemFileIcons[fileIconKey(file)]} /><span>{file.name}</span></td>
                  <td>{file.isDir ? "—" : formatBytes(file.size)}</td>
                  <td>{modifiedLabel(file.modified)}</td>
                  <td><code>{file.permissions}</code></td>
                </tr>
              ))}
            </tbody>
          </table>
          {!loading && visibleFiles.length === 0 && <div className="table-empty">当前目录为空</div>}
        </div>
      ))}
      {dropTarget && (
        <div className="file-drop-overlay" aria-hidden="true">
          <span><ArrowUpToLine size={18} /></span>
          <strong>释放以上传</strong>
          <small>目标：{dropTarget.path}</small>
        </div>
      )}
      <div className="file-footer">
        {operation ? (
          <span className="file-drop-status" title={operation} role="status"><span>{operation}</span></span>
        ) : uploadMessage && !clipboard?.pending ? (
          <span className="file-drop-status" title={uploadMessage} role="status" aria-live={uploadStatus ? "off" : "polite"}>
            <ArrowUpToLine size={10} />
            <span>{uploadMessage}</span>
          </span>
        ) : clipboard ? (
          <span className="file-clipboard" title={clipboard.file.path} role="status">
            {clipboard.action === "cut" ? <Scissors size={11} /> : <Copy size={11} />}
            <span>{clipboard.pending ? "正在粘贴" : clipboard.action === "cut" ? "已剪切" : "已复制"} {clipboard.file.name}</span>
            {!clipboard.pending && (
              <button type="button" title="清空文件剪贴板 (Esc)" onClick={() => onUpdate({ fileClipboard: undefined })}>
                <X size={11} />
              </button>
            )}
          </span>
        ) : editorTabs.length > 0 && (
          <span className="file-editor-status">
            <FilePenLine size={10} />
            <span>已打开 {editorTabs.length} 个编辑器</span>
          </span>
        )}
        <span>{visibleFiles.length} 个项目</span><span>{server.host}</span>
      </div>

      {menu && (
        <FileContextMenu
          menu={menu}
          editable={!!menu.file && isCommonTextFile(menu.file)}
          canChange={canChange}
          canPaste={canPaste}
          extractFolder={extractFolder}
          onAction={handleMenuAction}
        />
      )}
      {prompt && <FileActionDialog prompt={prompt} onClose={() => setPrompt(undefined)} />}
    </div>
  );
}
