import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openFileDialog, save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import {
  Bell,
  Braces,
  Cloud,
  CircleHelp,
  Command,
  FolderSync,
  PanelLeftClose,
  Plus,
  Server,
  Settings,
  Sparkles,
  SquareTerminal,
  X,
} from "lucide-react";
import { AiPane } from "./components/AiPane";
import { AiImportDialog } from "./components/AiImportDialog";
import { ColumnSplitter } from "./components/ColumnSplitter";
import { FilePane } from "./components/FilePane";
import { ServerDialog } from "./components/ServerDialog";
import { ServerTree } from "./components/ServerTree";
import { SessionTabs } from "./components/SessionTabs";
import { SnippetPane } from "./components/SnippetPane";
import { SettingsDialog } from "./components/SettingsDialog";
import { TerminalPane } from "./components/TerminalPane";
import { TransferPanel } from "./components/TransferPanel";
import { SystemDock } from "./components/SystemDock";
import { WindowControls } from "./components/WindowControls";
import { DEV_BOOTSTRAP } from "./devBootstrap";
import { AI_HISTORY_UPDATED_EVENT, initializeAiConversations, readAiConversations } from "./aiHistory";
import {
  advanceSyncMetadata,
  clearSyncPending,
  createSyncMetadata,
  markPendingSyncChange,
  mergeAppStorageSnapshots,
  normalizeSyncMetadata,
  snapshotsEqual,
  stampUnversionedSnapshot,
} from "./cloudSyncMerge";
import { connectionIdentity, isTauri, uid } from "./lib";
import {
  isGroupWithin,
  moveGroupToPosition,
  moveServerToPosition,
  normalizeGroupPath,
  removeGroupLevel,
  replaceGroupPrefix,
} from "./serverGroups";
import {
  AI_IMPORT_GROUP,
  materializeServerDrafts,
  parseServerImportText,
  selectGroupsInGroup,
  selectServersInGroup,
  serializeServerExport,
} from "./serverImportExport";
import {
  loadAppStorage,
  saveAiConfig as saveAiConfigToStorage,
  saveCollapsedGroups,
  saveDeletedServerIds,
  saveServerGroups,
  saveServers,
  saveSyncMetadata,
  pullCloudSync,
  pushCloudSync,
  type AppStorageSnapshot,
  type CloudSyncMetadata,
  type CloudSyncProgress,
  type ServerKeyPathUpdate,
} from "./storage";
import { changeAiModelSettings, DEFAULT_AI_CONFIG, normalizeAiConfig, stripAiConfigSecrets } from "./types";
import type { GroupMoveTarget, ServerDropPosition } from "./serverGroups";
import type { AiConfig, ServerProfile, SessionState, TransferProgressEvent, TransferRequest, TransferTask } from "./types";
import type { ServerImportDraft, ServerImportSummary } from "./serverImportExport";

const serializeAiConfigForStorage = (config: AiConfig) => {
  if (!isTauri()) return config;
  return stripAiConfigSecrets(config);
};

const loadAiProviderKeys = async (config: AiConfig) => new Map(await Promise.all(config.providers.map(async (provider) =>
  [provider.id, await invoke<string | null>("load_ai_key", { providerId: provider.id })] as const)));

const applyAiProviderKeys = (config: AiConfig, keys: Map<string, string | null>, preserveExisting = false) => normalizeAiConfig({
  ...config, providers: config.providers.map((provider) => ({ ...provider,
    apiKey: preserveExisting && provider.apiKey ? provider.apiKey : keys.has(provider.id) ? keys.get(provider.id) ?? "" : provider.apiKey,
  })),
});

const SIDEBAR_MIN_WIDTH = 210;
const SIDEBAR_MAX_WIDTH = 420;
const AI_PANE_MIN_WIDTH = 300;
const AI_PANE_MAX_WIDTH_RATIO = 0.5;
const COLUMN_SPLITTER_WIDTH = 7;
const MAX_SERVER_IMPORT_BYTES = 10 * 1024 * 1024;
const SECRET_STORE_CONCURRENCY = 8;

interface ServerSecretBundle {
  password?: string;
  passphrase?: string;
  jumpPassword?: string;
  jumpPassphrase?: string;
}

const keepCurrentWhenEqual = <T,>(current: T, next: T) =>
  JSON.stringify(current) === JSON.stringify(next) ? current : next;

const clampWidth = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
const copyServerName = (servers: ServerProfile[], sourceName: string) => {
  const baseName = `${sourceName} 副本`;
  const existingNames = new Set(servers.map((server) => server.name.toLocaleLowerCase()));
  if (!existingNames.has(baseName.toLocaleLowerCase())) return baseName;

  let copyNumber = 2;
  while (existingNames.has(`${baseName} ${copyNumber}`.toLocaleLowerCase())) copyNumber += 1;
  return `${baseName} ${copyNumber}`;
};

const initialSidebarWidth = () => {
  if (window.innerWidth <= 1100) return SIDEBAR_MIN_WIDTH;
  if (window.innerWidth <= 1180) return 232;
  return 276;
};

const initialAiPaneWidth = () => {
  if (window.innerWidth <= 1100) return AI_PANE_MIN_WIDTH;
  if (window.innerWidth <= 1180) return 330;
  return clampWidth(window.innerWidth * 0.29, 330, 410);
};

export default function App() {
  const hadStoredAiConfig = useRef(false);
  const syncHydrated = useRef(!isTauri());
  const [storageReady, setStorageReady] = useState(!isTauri());
  const [storageError, setStorageError] = useState<string>();
  const [servers, setServers] = useState<ServerProfile[]>([]);
  const [deletedServerIds, setDeletedServerIds] = useState<string[]>([]);
  const [savedGroups, setSavedGroups] = useState<string[]>([]);
  const [aiConfig, setAiConfig] = useState<AiConfig>(DEFAULT_AI_CONFIG);
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([]);
  const [syncMeta, setSyncMeta] = useState<CloudSyncMetadata>(() => createSyncMetadata());
  const [aiHistoryVersion, setAiHistoryVersion] = useState(0);
  const [sessions, setSessions] = useState<SessionState[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarView, setSidebarView] = useState<"servers" | "snippets" | "transfers">("servers");
  const [snippetSearch, setSnippetSearch] = useState("");
  const [aiOpen, setAiOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(initialSidebarWidth);
  const [aiPaneWidth, setAiPaneWidth] = useState(initialAiPaneWidth);
  const [aiPaneMaxWidth, setAiPaneMaxWidth] = useState(() =>
    Math.max(AI_PANE_MIN_WIDTH, window.innerWidth * AI_PANE_MAX_WIDTH_RATIO),
  );
  const [serverDialogOpen, setServerDialogOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<ServerProfile>();
  const [serverDialogGroup, setServerDialogGroup] = useState<string>();
  const [selectedServerId, setSelectedServerId] = useState<string>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [aiImportOpen, setAiImportOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [transfers, setTransfers] = useState<TransferTask[]>([]);
  const [cloudSyncActivity, setCloudSyncActivity] = useState<CloudSyncProgress>();
  const cancelledTransfers = useRef(new Set<string>());
  const transferProgressSamples = useRef(new Map<string, {
    transferredBytes: number;
    sampledAt: number;
    speedBytesPerSecond: number;
  }>());
  const deletedServerIdsRef = useRef(deletedServerIds);
  deletedServerIdsRef.current = deletedServerIds;
  const syncMetaRef = useRef(syncMeta);
  syncMetaRef.current = syncMeta;
  const cloudSyncQueue = useRef<Promise<unknown>>(Promise.resolve());
  const appBodyRef = useRef<HTMLDivElement>(null);
  const importFileRef = useRef<HTMLInputElement>(null);

  const activeSession = sessions.find((session) => session.id === activeSessionId);
  const activeServer = activeSession?.server ?? servers.find((server) => server.id === activeSession?.serverId);

  const currentSnapshot: AppStorageSnapshot = {
    servers,
    deletedServerIds,
    savedGroups,
    aiConfig: serializeAiConfigForStorage(aiConfig),
    aiConversations: readAiConversations(),
    collapsedGroups,
    syncMeta,
  };
  const snapshotRef = useRef(currentSnapshot);
  snapshotRef.current = currentSnapshot;
  const createCurrentSnapshot = useCallback(() => snapshotRef.current, []);

  const markSyncChange = useCallback((change: Parameters<typeof advanceSyncMetadata>[1]) => {
    const next = markPendingSyncChange(syncMetaRef.current, change);
    syncMetaRef.current = next;
    snapshotRef.current = { ...snapshotRef.current, syncMeta: next };
    setSyncMeta(next);
  }, []);

  const replaceStorageSnapshot = useCallback((snapshot: AppStorageSnapshot) => {
    const deletedServers = new Set(snapshot.deletedServerIds ?? []);
    setServers((current) => keepCurrentWhenEqual(
      current,
      snapshot.servers.filter((server) => !deletedServers.has(server.id)),
    ));
    deletedServerIdsRef.current = snapshot.deletedServerIds ?? [];
    setDeletedServerIds((current) => keepCurrentWhenEqual(current, snapshot.deletedServerIds ?? []));
    setSavedGroups((current) => keepCurrentWhenEqual(current, snapshot.savedGroups));
    setAiConfig((current) => snapshot.aiConfig
      ? keepCurrentWhenEqual(current, normalizeAiConfig(snapshot.aiConfig, current))
      : current);
    setCollapsedGroups((current) => keepCurrentWhenEqual(current, snapshot.collapsedGroups));
    const nextSyncMeta = normalizeSyncMetadata(snapshot.syncMeta, syncMetaRef.current.deviceId);
    syncMetaRef.current = nextSyncMeta;
    setSyncMeta((current) => keepCurrentWhenEqual(current, nextSyncMeta));
    if (JSON.stringify(readAiConversations()) !== JSON.stringify(snapshot.aiConversations)) {
      initializeAiConversations(snapshot.aiConversations);
    }
  }, []);

  const mergeStorageSnapshot = useCallback(async (snapshot: AppStorageSnapshot) => {
    const merged = stampUnversionedSnapshot(mergeAppStorageSnapshots(snapshotRef.current, snapshot));
    replaceStorageSnapshot(merged);
    if (isTauri()) {
      const keys = await loadAiProviderKeys(normalizeAiConfig(merged.aiConfig ?? {}));
      setAiConfig((current) => keepCurrentWhenEqual(current, applyAiProviderKeys(current, keys)));
    }
    return merged;
  }, [replaceStorageSnapshot]);

  const startCloudSyncPush = useCallback(async (
    endpoint: string,
    snapshot: AppStorageSnapshot,
    expectedUpdatedAt?: number,
  ) => {
    const operationId = uid("cloud-push");
    setCloudSyncActivity({ operationId, operation: "push", status: "running", phase: "queued", progress: 4, message: "等待上传应用数据" });
    try {
      const pushed = await pushCloudSync(endpoint, snapshot, operationId, expectedUpdatedAt);
      if (!pushed) {
        setCloudSyncActivity((current) => current?.operationId === operationId
          ? { ...current, phase: "conflict", progress: 82, message: "检测到其他设备的新版本，正在重新合并" }
          : current);
        return false;
      }
      setCloudSyncActivity((current) => current?.operationId === operationId
        ? { ...current, status: "success", phase: "completed", progress: 100, message: "应用数据已同步" }
        : current);
      return true;
    } catch (error) {
      setCloudSyncActivity({ operationId, operation: "push", status: "error", phase: "failed", progress: 0, message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }, []);

  const startCloudSyncPull = useCallback(async (endpoint: string, localSnapshot: AppStorageSnapshot) => {
    const operationId = uid("cloud-pull");
    setCloudSyncActivity({ operationId, operation: "pull", status: "running", phase: "queued", progress: 4, message: "等待下载应用数据" });
    try {
      const result = await pullCloudSync(endpoint, operationId, localSnapshot);
      setCloudSyncActivity((current) => current?.operationId === operationId
        ? { ...current, status: "success", phase: "completed", progress: 100, message: result.snapshot ? "应用数据已同步" : "云端暂无应用快照，保留当前设备数据" }
        : current);
      return result;
    } catch (error) {
      setCloudSyncActivity({ operationId, operation: "pull", status: "error", phase: "failed", progress: 0, message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }, []);

  const synchronizeCloudSnapshot = useCallback(async (endpoint: string, localSnapshot: AppStorageSnapshot) => {
    let candidate = localSnapshot;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const remote = await startCloudSyncPull(endpoint, candidate);
      const mergedSnapshot = stampUnversionedSnapshot(mergeAppStorageSnapshots(candidate, remote.snapshot));
      if (remote.snapshot && snapshotsEqual(mergedSnapshot, remote.snapshot)) {
        // Nothing changed locally; the cloud snapshot is already the baseline.
        return { ...mergedSnapshot, syncMeta: clearSyncPending(mergedSnapshot.syncMeta) };
      }
      if (await startCloudSyncPush(endpoint, mergedSnapshot, remote.updatedAt)) {
        // Local edits have been confirmed on the cloud; drop the pending markers
        // so the confirmed snapshot becomes the new local baseline.
        return { ...mergedSnapshot, syncMeta: clearSyncPending(mergedSnapshot.syncMeta) };
      }
      candidate = mergedSnapshot;
    }
    throw new Error("云端数据持续被其他设备更新，请稍后重试");
  }, [startCloudSyncPull, startCloudSyncPush]);

  const enqueueCloudSync = useCallback((endpoint: string, snapshot: AppStorageSnapshot) => {
    const task = cloudSyncQueue.current
      .catch(() => undefined)
      .then(() => synchronizeCloudSnapshot(endpoint, snapshot));
    cloudSyncQueue.current = task;
    return task;
  }, [synchronizeCloudSnapshot]);

  const syncNow = useCallback(async (endpointOverride?: string) => {
    const endpoint = endpointOverride?.trim() || aiConfig.cloudSync.endpoint.trim();
    if (!endpoint) return Promise.reject(new Error("请先配置云端同步服务地址"));
    const mergedSnapshot = await enqueueCloudSync(endpoint, createCurrentSnapshot());
    await mergeStorageSnapshot(mergedSnapshot);
  }, [aiConfig.cloudSync.endpoint, createCurrentSnapshot, enqueueCloudSync, mergeStorageSnapshot]);

  const cloudSyncActivityLabel = cloudSyncActivity?.operation === "pull"
    ? "下载同步"
    : cloudSyncActivity?.operation === "keys-upload"
      ? "上传密钥"
      : cloudSyncActivity?.operation === "keys-download"
        ? "恢复密钥"
        : "上传同步";

  useEffect(() => {
    const workspace = appBodyRef.current?.querySelector<HTMLElement>(".workspace");
    if (!workspace) return;
    const observer = new ResizeObserver(([entry]) => {
      const maxWidth = Math.max(AI_PANE_MIN_WIDTH, entry.contentRect.width * AI_PANE_MAX_WIDTH_RATIO);
      setAiPaneMaxWidth(maxWidth);
      setAiPaneWidth((current) => Math.min(current, maxWidth));
    });
    observer.observe(workspace);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    if (isTauri()) {
      void listen<CloudSyncProgress>("cloud-sync-progress", ({ payload }) => {
        if (!disposed) setCloudSyncActivity(payload);
      }).then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      });
    }
    if (!isTauri()) return () => { disposed = true; };
    void loadAppStorage()
      .then((state) => {
        if (disposed) return;
        const localConfig = state.aiConfig ? normalizeAiConfig(state.aiConfig) : DEFAULT_AI_CONFIG;
        const localSyncMeta = normalizeSyncMetadata(state.syncMeta, syncMetaRef.current.deviceId);
        state.syncMeta = localSyncMeta;
        syncMetaRef.current = localSyncMeta;
        setSyncMeta(localSyncMeta);
        setServers(state.servers);
        setDeletedServerIds(state.deletedServerIds ?? []);
        setSavedGroups(state.savedGroups);
        setAiConfig(localConfig);
        setCollapsedGroups(state.collapsedGroups);
        hadStoredAiConfig.current = state.aiConfig !== null;
        initializeAiConversations(state.aiConversations);
        const finish = (nextState: AppStorageSnapshot) => {
          if (disposed) return;
          replaceStorageSnapshot(nextState);
          syncHydrated.current = true;
          setStorageReady(true);
        };
        if (!localConfig.cloudSync.enabled || !localConfig.cloudSync.endpoint.trim()) {
          finish(state);
          return;
        }
        void enqueueCloudSync(localConfig.cloudSync.endpoint, state)
          .then(finish)
          .catch((error) => {
            console.warn("Failed to pull cloud sync state", error);
            finish(state);
          });
      })
      .catch((error) => {
        if (disposed) return;
        console.error("Failed to load SQLite application state", error);
        setStorageError(String(error));
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [enqueueCloudSync, replaceStorageSnapshot]);

  useEffect(() => {
    if (!storageReady || !syncHydrated.current || !isTauri()) return;
    if (!aiConfig.cloudSync.enabled || !aiConfig.cloudSync.endpoint.trim()) return;
    const snapshot = createCurrentSnapshot();
    const timer = window.setTimeout(() => {
      void enqueueCloudSync(aiConfig.cloudSync.endpoint, snapshot)
        .then(mergeStorageSnapshot)
        .catch((error) => {
          console.warn("Failed to synchronize cloud state", error);
        });
    }, 700);
    return () => window.clearTimeout(timer);
  }, [aiConfig, aiHistoryVersion, collapsedGroups, createCurrentSnapshot, deletedServerIds, enqueueCloudSync, mergeStorageSnapshot, savedGroups, servers, storageReady, syncMeta]);

  useEffect(() => {
    if (!storageReady) return;
    void saveServers(servers).catch((error) => console.error("Failed to save servers", error));
  }, [servers, storageReady]);

  useEffect(() => {
    if (!storageReady) return;
    void saveDeletedServerIds(deletedServerIds)
      .catch((error) => console.error("Failed to save deleted server ids", error));
  }, [deletedServerIds, storageReady]);

  useEffect(() => {
    if (!storageReady) return;
    void saveServerGroups(savedGroups).catch((error) => console.error("Failed to save server groups", error));
  }, [savedGroups, storageReady]);

  useEffect(() => {
    if (!storageReady) return;
    void saveAiConfigToStorage(serializeAiConfigForStorage(aiConfig))
      .catch((error) => console.error("Failed to save AI configuration", error));
  }, [aiConfig, storageReady]);

  useEffect(() => {
    if (!storageReady) return;
    void saveCollapsedGroups(collapsedGroups)
      .catch((error) => console.error("Failed to save collapsed groups", error));
  }, [collapsedGroups, storageReady]);

  useEffect(() => {
    if (!storageReady) return;
    void saveSyncMetadata(syncMeta)
      .catch((error) => console.error("Failed to save cloud sync metadata", error));
  }, [storageReady, syncMeta]);

  useEffect(() => {
    const handleHistoryUpdated = () => setAiHistoryVersion((current) => current + 1);
    window.addEventListener(AI_HISTORY_UPDATED_EVENT, handleHistoryUpdated);
    return () => window.removeEventListener(AI_HISTORY_UPDATED_EVENT, handleHistoryUpdated);
  }, []);

  useEffect(() => {
    if (!isTauri() || !storageReady) return;
    let disposed = false;
    let dispose: () => void = () => undefined;
    void listen<TransferProgressEvent>("transfer-progress", ({ payload }) => {
      const sampledAt = Date.now();
      const previous = transferProgressSamples.current.get(payload.transferId);
      let speedBytesPerSecond = previous?.speedBytesPerSecond ?? 0;
      if (previous && payload.transferredBytes > previous.transferredBytes) {
        const elapsedSeconds = (sampledAt - previous.sampledAt) / 1000;
        if (elapsedSeconds > 0) {
          const currentSpeed = (payload.transferredBytes - previous.transferredBytes) / elapsedSeconds;
          speedBytesPerSecond = previous.speedBytesPerSecond > 0
            ? previous.speedBytesPerSecond * 0.65 + currentSpeed * 0.35
            : currentSpeed;
        }
      }
      transferProgressSamples.current.set(payload.transferId, {
        transferredBytes: payload.transferredBytes,
        sampledAt,
        speedBytesPerSecond,
      });
      const remainingSeconds = payload.totalBytes !== undefined && speedBytesPerSecond > 0 && payload.totalBytes > payload.transferredBytes
        ? (payload.totalBytes - payload.transferredBytes) / speedBytesPerSecond
        : payload.totalBytes !== undefined && payload.transferredBytes >= payload.totalBytes ? 0 : undefined;
      setTransfers((current) => current.map((item) => {
        if (item.transferId !== payload.transferId || (item.status !== "queued" && item.status !== "running" && item.status !== "paused")) return item;
        return {
          ...item,
          transferredBytes: payload.transferredBytes,
          totalBytes: payload.totalBytes,
          speedBytesPerSecond,
          remainingSeconds,
        };
      }));
    }).then((unlisten) => {
      if (disposed) unlisten();
      else dispose = unlisten;
    });
    return () => {
      disposed = true;
      dispose();
    };
  }, [storageReady]);

  const aiProviderIds = aiConfig.providers.map((provider) => provider.id).join("\n");
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    void loadAiProviderKeys(aiConfig)
      .then((keys) => {
        if (disposed) return;
        setAiConfig((current) => keepCurrentWhenEqual(current, applyAiProviderKeys(current, keys, true)));
      })
      .catch((error) => console.error("Failed to load saved AI API key", error));
    return () => {
      disposed = true;
    };
  }, [storageReady, aiProviderIds]);

  useEffect(() => {
    if (!DEV_BOOTSTRAP || !storageReady) return;

    const { servers: bootstrapServers = [], ai } = DEV_BOOTSTRAP;
    if (bootstrapServers.length) {
      setServers((current) => {
        const byId = new Map(current.map((item) => [item.id, item]));
        bootstrapServers.forEach((server) => byId.set(server.id, { ...byId.get(server.id), ...server }));
        return [...byId.values()];
      });
      setSavedGroups((current) => bootstrapServers.reduce((groups, server) =>
        server.group && !groups.includes(server.group) ? [...groups, server.group] : groups, current));
    }
    if (ai && !hadStoredAiConfig.current) {
      setAiConfig((current) => normalizeAiConfig(ai, current));
    }

    if (!isTauri()) return;
    const writes: Promise<unknown>[] = [];
    bootstrapServers.forEach((server) => {
      if (server.password || server.passphrase || server.jumpHost?.password || server.jumpHost?.passphrase) {
        writes.push(invoke("store_server_secret", {
          serverId: server.id,
          password: server.password ?? null,
          passphrase: server.passphrase ?? null,
          jumpPassword: server.jumpHost?.password ?? null,
          jumpPassphrase: server.jumpHost?.passphrase ?? null,
        }));
      }
    });
    if (ai?.apiKey && !hadStoredAiConfig.current) {
      writes.push(invoke("store_ai_key", { apiKey: ai.apiKey }));
    }
    void Promise.all(writes).catch((error) => console.error("Failed to initialize development credentials", error));
  }, [setAiConfig, setSavedGroups, setServers, storageReady]);

  const updateSession = (id: string, patch: Partial<SessionState>) => {
    setSessions((current) =>
      current.map((session) => (session.id === id ? { ...session, ...patch } : session)),
    );
  };

  const openSession = (server: ServerProfile, forceNew = false) => {
    if (!forceNew) {
      const existing = sessions.find((session) => session.serverId === server.id
        && connectionIdentity(session.server ?? server) === connectionIdentity(server));
      if (existing) {
        setActiveSessionId(existing.id);
        return;
      }
    }

    const count = sessions.filter((session) => session.serverId === server.id).length + 1;
    const session: SessionState = {
      id: uid("session"),
      serverId: server.id,
      server: structuredClone(server),
      title: count > 1 ? `${server.name} ${count}` : server.name,
      connected: false,
      terminalStarted: false,
      cwd: "/",
      aiMessages: [],
    };
    setSessions((current) => [...current, session]);
    setActiveSessionId(session.id);
  };

  const closeSessions = (ids: string[]) => {
    const closingIds = new Set(ids);
    if (closingIds.size === 0) return;
    const activeIndex = sessions.findIndex((session) => session.id === activeSessionId);
    const fallback = sessions.slice(0, activeIndex).reverse().find((session) => !closingIds.has(session.id))
      ?? sessions.find((session) => !closingIds.has(session.id));
    setSessions((current) => current.filter((session) => !closingIds.has(session.id)));
    setActiveSessionId((current) => current && closingIds.has(current) ? fallback?.id : current);
    if (isTauri()) {
      closingIds.forEach((sessionId) => {
        void invoke("stop_terminal", { sessionId }).catch(() => undefined);
      });
    }
  };

  const saveServer = async (server: ServerProfile) => {
    const nextServer = { ...server, group: normalizeGroupPath(server.group) };
    const isNewServer = !servers.some((item) => item.id === nextServer.id);
    const addsGroup = Boolean(nextServer.group && !savedGroups.includes(nextServer.group));
    if (isTauri()) {
      await invoke("store_server_secret", {
        serverId: nextServer.id,
        password: nextServer.password ?? null,
        passphrase: nextServer.passphrase ?? null,
        jumpPassword: nextServer.jumpHost?.password ?? null,
        jumpPassphrase: nextServer.jumpHost?.passphrase ?? null,
      });
    }
    setServers((current) => {
      const exists = current.some((item) => item.id === nextServer.id);
      return exists
        ? current.map((item) => (item.id === nextServer.id ? nextServer : item))
        : [...current, nextServer];
    });
    if (nextServer.group) {
      setSavedGroups((current) => current.includes(nextServer.group) ? current : [...current, nextServer.group]);
    }
    markSyncChange({
      serverIds: [nextServer.id],
      serverOrder: isNewServer,
      groups: addsGroup,
    });
    setServerDialogOpen(false);
    setEditingServer(undefined);
    setSelectedServerId(nextServer.id);
    openSession(nextServer, true);
  };

  const manageServerKeyPaths = (updates: ServerKeyPathUpdate[]) => {
    if (updates.length === 0) return;
    const paths = new Map<string, { primary?: string; jump?: string }>();
    updates.forEach((update) => {
      const current = paths.get(update.serverId) ?? {};
      if (update.jumpHost) current.jump = update.privateKeyPath;
      else current.primary = update.privateKeyPath;
      paths.set(update.serverId, current);
    });
    const nextServers = snapshotRef.current.servers.map((server) => {
      const update = paths.get(server.id);
      if (!update) return server;
      return {
        ...server,
        privateKeyPath: update.primary ?? server.privateKeyPath,
        jumpHost: server.jumpHost
          ? { ...server.jumpHost, privateKeyPath: update.jump ?? server.jumpHost.privateKeyPath }
          : undefined,
      };
    });
    // Keep an immediate snapshot for callers that synchronize right after this
    // state update, before React has committed the next render.
    snapshotRef.current = { ...snapshotRef.current, servers: nextServers };
    setServers(nextServers);
    markSyncChange({ serverIds: paths.keys() });
  };

  const copyServerInfo = async (server: ServerProfile) => {
    if (!navigator.clipboard) throw new Error("当前环境不支持复制到剪贴板");
    let info = server;
    if (isTauri()) {
      const secrets = await invoke<ServerSecretBundle>("load_server_secrets", { serverId: server.id });
      info = {
        ...server,
        password: secrets.password ?? server.password,
        passphrase: secrets.passphrase ?? server.passphrase,
        jumpHost: server.jumpHost
          ? {
              ...server.jumpHost,
              password: secrets.jumpPassword ?? server.jumpHost.password,
              passphrase: secrets.jumpPassphrase ?? server.jumpHost.passphrase,
            }
          : server.jumpHost,
      };
    }
    await navigator.clipboard.writeText(JSON.stringify(info, null, 2));
  };

  const copyServer = async (server: ServerProfile) => {
    const copy = {
      ...server,
      id: uid("server"),
      name: copyServerName(servers, server.name),
      jumpHost: server.jumpHost ? { ...server.jumpHost } : undefined,
    };
    try {
      if (isTauri()) {
        await invoke("copy_server_secret", {
          sourceServerId: server.id,
          targetServerId: copy.id,
        });
      }
      setServers((current) => [...current, copy]);
      markSyncChange({ serverIds: [copy.id], serverOrder: true });
      setSelectedServerId(copy.id);
    } catch (error) {
      console.error("Failed to copy server", error);
      alert(`复制服务器失败：${String(error)}`);
    }
  };

  const deleteServers = (serverIds: string[]) => {
    const deletedIds = new Set(serverIds);
    if (deletedIds.size === 0) return;
    if (isTauri()) {
      deletedIds.forEach((serverId) => {
        void invoke("delete_server_secret", { serverId }).catch(() => undefined);
      });
    }
    setDeletedServerIds((current) => {
      const next = [...new Set([...current, ...deletedIds])];
      deletedServerIdsRef.current = next;
      return next;
    });
    setServers((current) => current.filter((server) => !deletedIds.has(server.id)));
    markSyncChange({ serverIds: deletedIds, serverOrder: true });
    setSelectedServerId((current) => current && deletedIds.has(current) ? undefined : current);
    closeSessions(sessions.filter((session) => deletedIds.has(session.serverId)).map((session) => session.id));
  };

  const deleteServer = (serverId: string) => deleteServers([serverId]);

  const saveAiConfig = async (next: AiConfig) => {
    const nextConfig = normalizeAiConfig(next);
    if (isTauri()) {
      for (const provider of nextConfig.providers) {
        await invoke(provider.apiKey.trim() ? "store_ai_key" : "delete_ai_key", {
          providerId: provider.id, apiKey: provider.apiKey.trim(),
        });
      }
      for (const provider of aiConfig.providers.filter((item) => !nextConfig.providers.some((nextProvider) => nextProvider.id === item.id))) {
        await invoke("delete_ai_key", { providerId: provider.id });
      }
    }
    setAiConfig(nextConfig);
    markSyncChange({ aiConfig: true });
  };

  const removeSavedAiKey = async (providerId: string) => {
    if (isTauri()) {
      await invoke("delete_ai_key", { providerId });
    }
    setAiConfig((current) => normalizeAiConfig({ ...current, providers: current.providers.map((provider) =>
      provider.id === providerId ? { ...provider, apiKey: "" } : provider) }));
    markSyncChange({ aiConfig: true });
  };

  const startTransfer = async (
    session: SessionState,
    server: ServerProfile,
    request: TransferRequest,
    operation: (transferId: string) => Promise<void>,
  ) => {
    const id = uid("transfer");
    const transferId = uid("transfer-run");
    const task: TransferTask = {
      ...request,
      id,
      transferId,
      sessionId: session.id,
      sessionTitle: session.title,
      serverName: server.name,
      serverHost: server.host,
      server: structuredClone(server),
      status: "queued",
      createdAt: Date.now(),
      transferredBytes: 0,
      speedBytesPerSecond: 0,
    };
    setTransfers((current) => [task, ...current]);
    const operationPromise = operation(transferId);
    setTransfers((current) => current.map((item) => item.id === id ? { ...item, status: "running" } : item));
    try {
      await operationPromise;
      if (cancelledTransfers.current.has(id)) {
        cancelledTransfers.current.delete(id);
        setTransfers((current) => current.map((item) => item.id === id ? { ...item, status: "cancelled", finishedAt: item.finishedAt ?? Date.now() } : item));
      } else {
        setTransfers((current) => current.map((item) => item.id === id ? {
          ...item,
          status: "completed",
          transferredBytes: item.totalBytes ?? item.transferredBytes,
          speedBytesPerSecond: 0,
          remainingSeconds: 0,
          finishedAt: Date.now(),
        } : item));
      }
    } catch (reason) {
      if (cancelledTransfers.current.has(id)) {
        cancelledTransfers.current.delete(id);
        setTransfers((current) => current.map((item) => item.id === id ? { ...item, status: "cancelled", error: undefined, finishedAt: item.finishedAt ?? Date.now() } : item));
        return;
      }
      const error = String(reason);
      setTransfers((current) => current.map((item) => item.id === id ? {
        ...item,
        status: "failed",
        speedBytesPerSecond: 0,
        remainingSeconds: undefined,
        error,
        finishedAt: Date.now(),
      } : item));
      throw reason;
    } finally {
      transferProgressSamples.current.delete(transferId);
    }
  };

  const retryTransfer = async (task: TransferTask) => {
    const session = sessions.find((item) => item.id === task.sessionId);
    const server = task.server ?? session?.server ?? (session
      ? servers.find((item) => item.id === session.serverId)
      : servers.find((item) => item.name === task.serverName && item.host === task.serverHost));
    if (!server) {
      setTransfers((current) => current.map((item) => item.id === task.id
        ? { ...item, status: "failed", error: "找不到对应的服务器配置，请重新连接后再试。", finishedAt: Date.now() }
        : item));
      return;
    }

    const transferId = uid("transfer-run");
    cancelledTransfers.current.delete(task.id);
    setTransfers((current) => current.map((item) => item.id === task.id
      ? {
        ...item,
        transferId,
        status: "queued",
        transferredBytes: 0,
        totalBytes: undefined,
        speedBytesPerSecond: 0,
        remainingSeconds: undefined,
        error: undefined,
        finishedAt: undefined,
      }
      : item));
    setTransfers((current) => current.map((item) => item.id === task.id ? { ...item, status: "running" } : item));

    try {
      if (task.direction === "upload") {
        await invoke("start_upload_file", { server, localPath: task.sourcePath, remotePath: task.destinationPath, transferId });
      } else {
        await invoke("start_download_file", { server, remotePath: task.sourcePath, localPath: task.destinationPath, transferId });
      }
      if (cancelledTransfers.current.has(task.id)) {
        cancelledTransfers.current.delete(task.id);
        setTransfers((current) => current.map((item) => item.id === task.id ? { ...item, status: "cancelled", finishedAt: item.finishedAt ?? Date.now() } : item));
      } else {
        setTransfers((current) => current.map((item) => item.id === task.id
          ? {
            ...item,
            status: "completed",
            transferredBytes: item.totalBytes ?? item.transferredBytes,
            speedBytesPerSecond: 0,
            remainingSeconds: 0,
            error: undefined,
            finishedAt: Date.now(),
          }
          : item));
      }
    } catch (reason) {
      if (cancelledTransfers.current.has(task.id)) {
        cancelledTransfers.current.delete(task.id);
        setTransfers((current) => current.map((item) => item.id === task.id ? { ...item, status: "cancelled", error: undefined, finishedAt: item.finishedAt ?? Date.now() } : item));
      } else {
        setTransfers((current) => current.map((item) => item.id === task.id
          ? {
            ...item,
            status: "failed",
            speedBytesPerSecond: 0,
            remainingSeconds: undefined,
            error: String(reason),
            finishedAt: Date.now(),
          }
          : item));
      }
    } finally {
      transferProgressSamples.current.delete(transferId);
    }
  };

  const pauseTransfer = async (task: TransferTask) => {
    try {
      await invoke("pause_transfer", { transferId: task.transferId });
      transferProgressSamples.current.delete(task.transferId);
      setTransfers((current) => current.map((item) => item.id === task.id && (item.status === "queued" || item.status === "running")
        ? { ...item, status: "paused", speedBytesPerSecond: 0, remainingSeconds: undefined, error: undefined }
        : item));
    } catch (reason) {
      setTransfers((current) => current.map((item) => item.id === task.id ? { ...item, error: `暂停失败：${String(reason)}` } : item));
    }
  };

  const resumeTransfer = async (task: TransferTask) => {
    try {
      await invoke("resume_transfer", { transferId: task.transferId });
      transferProgressSamples.current.delete(task.transferId);
      setTransfers((current) => current.map((item) => item.id === task.id && item.status === "paused"
        ? { ...item, status: "running", speedBytesPerSecond: 0, remainingSeconds: undefined, error: undefined }
        : item));
    } catch (reason) {
      setTransfers((current) => current.map((item) => item.id === task.id ? { ...item, error: `继续失败：${String(reason)}` } : item));
    }
  };

  const cancelTransfer = async (task: TransferTask) => {
    const currentTask = transfers.find((item) => item.id === task.id);
    if (!currentTask || (currentTask.status !== "queued" && currentTask.status !== "running" && currentTask.status !== "paused")) return;
    cancelledTransfers.current.add(task.id);
    transferProgressSamples.current.delete(task.transferId);
    setTransfers((current) => current.map((item) => item.id === task.id
      ? {
        ...item,
        status: "cancelled",
        speedBytesPerSecond: 0,
        remainingSeconds: undefined,
        error: undefined,
        finishedAt: item.finishedAt ?? Date.now(),
      }
      : item));
    try {
      await invoke("cancel_transfer", { transferId: task.transferId });
    } catch (reason) {
      cancelledTransfers.current.delete(task.id);
      setTransfers((current) => current.map((item) => item.id === task.id && item.status === "cancelled"
        ? { ...item, status: "running", error: `取消失败：${String(reason)}`, finishedAt: undefined }
        : item));
    }
  };

  const copyTransferPath = async (task: TransferTask) => {
    if (!navigator.clipboard) throw new Error("当前环境不支持复制到剪贴板");
    await navigator.clipboard.writeText(task.destinationPath);
  };

  const selectSidebar = (view: typeof sidebarView) => {
    if (sidebarOpen && sidebarView === view) {
      setSidebarOpen(false);
      return;
    }
    setSidebarView(view);
    setSidebarOpen(true);
  };

  const openServerDialog = async (server?: ServerProfile, group?: string) => {
    let editing = server;
    if (server && isTauri()) {
      try {
        const secrets = await invoke<ServerSecretBundle>("load_server_secrets", { serverId: server.id });
        editing = {
          ...server,
          password: secrets.password ?? server.password,
          passphrase: secrets.passphrase ?? server.passphrase,
          jumpHost: server.jumpHost
            ? {
                ...server.jumpHost,
                password: secrets.jumpPassword ?? server.jumpHost.password,
                passphrase: secrets.jumpPassphrase ?? server.jumpHost.passphrase,
              }
            : server.jumpHost,
        };
      } catch (error) {
        console.warn("加载服务器凭据失败", error);
      }
    }
    setEditingServer(editing);
    setServerDialogGroup(group);
    setServerDialogOpen(true);
  };

  const createGroup = (group: string) => {
    const normalized = normalizeGroupPath(group);
    if (!normalized || savedGroups.includes(normalized)) return;
    setSavedGroups((current) => current.includes(normalized) ? current : [...current, normalized]);
    markSyncChange({ groups: true });
  };

  const renameGroup = (currentGroup: string, nextGroup: string) => {
    const affectedServerIds = servers
      .filter((server) => isGroupWithin(server.group, currentGroup))
      .map((server) => server.id);
    setServers((current) => current.map((server) =>
      ({ ...server, group: replaceGroupPrefix(server.group, currentGroup, nextGroup) }),
    ));
    setSavedGroups((current) => {
      const next = current.map((group) => replaceGroupPrefix(group, currentGroup, nextGroup));
      if (!next.includes(nextGroup)) next.push(nextGroup);
      return next.filter((group, index) => group && next.indexOf(group) === index);
    });
    markSyncChange({ serverIds: affectedServerIds, groups: true });
  };

  const deleteGroup = (group: string, deleteContainedServers: boolean) => {
    if (deleteContainedServers) {
      deleteServers(servers
        .filter((server) => isGroupWithin(server.group, group))
        .map((server) => server.id));
      setSavedGroups((current) => current.filter((item) => !isGroupWithin(item, group)));
      markSyncChange({ groups: true });
      return;
    }
    const affectedServerIds = servers
      .filter((server) => isGroupWithin(server.group, group))
      .map((server) => server.id);
    setServers((current) => current.map((server) =>
      ({ ...server, group: removeGroupLevel(server.group, group) }),
    ));
    setSavedGroups((current) => {
      const next = current.map((item) => removeGroupLevel(item, group));
      return next.filter((item, index) => item && next.indexOf(item) === index);
    });
    markSyncChange({ serverIds: affectedServerIds, groups: true });
  };

  const moveServer = (
    serverId: string,
    group: string,
    targetServerId?: string,
    position?: ServerDropPosition,
  ) => {
    const normalized = normalizeGroupPath(group);
    setServers((current) => moveServerToPosition(current, serverId, normalized, targetServerId, position));
    if (normalized) setSavedGroups((current) => current.includes(normalized) ? current : [...current, normalized]);
    setCollapsedGroups((current) => current.filter((item) => item !== (normalized || "__ungrouped__")));
    markSyncChange({
      serverIds: [serverId],
      serverOrder: true,
      groups: Boolean(normalized && !savedGroups.includes(normalized)),
      collapsedGroups: true,
    });
  };

  const moveGroup = (sourceGroup: string, target: GroupMoveTarget) => {
    const result = moveGroupToPosition(savedGroups, servers, sourceGroup, target);
    if (!result) return;
    setServers(result.servers);
    setSavedGroups(result.groups);
    setCollapsedGroups((current) => [...new Set(
      current
        .map((group) => replaceGroupPrefix(group, sourceGroup, result.movedGroup))
        .filter((group) => group !== normalizeGroupPath(target.parent)),
    )]);
    markSyncChange({
      serverIds: servers.filter((server) => isGroupWithin(server.group, sourceGroup)).map((server) => server.id),
      groups: true,
      collapsedGroups: true,
    });
  };

  const downloadInBrowser = (content: string, fileName: string) => {
    const blob = new Blob([content], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const exportServerList = async (scope?: string) => {
    const selected = scope === undefined ? servers : selectServersInGroup(servers, scope);
    if (!selected.length) {
      alert(scope !== undefined ? "这个分组没有可导出的服务器" : "当前没有可导出的服务器");
      return;
    }
    const exportGroups = scope === undefined ? savedGroups : selectGroupsInGroup(savedGroups, scope);
    const safeName = scope !== undefined
      ? (normalizeGroupPath(scope).replace(/[\\/:*?"<>|]+/g, "-") || "ungrouped")
      : "sshStar-servers";
    try {
      const includeSecrets = aiConfig.serverImportExport.includeSecretsInExport;
      const exportServers = includeSecrets && isTauri()
        ? await Promise.all(selected.map(async (server) => {
            const secrets = await invoke<ServerSecretBundle>("load_server_secrets", { serverId: server.id });
            return {
              ...server,
              password: secrets.password ?? server.password,
              passphrase: secrets.passphrase ?? server.passphrase,
              jumpHost: server.jumpHost
                ? {
                    ...server.jumpHost,
                    password: secrets.jumpPassword ?? server.jumpHost.password,
                    passphrase: secrets.jumpPassphrase ?? server.jumpHost.passphrase,
                  }
                : server.jumpHost,
            };
          }))
        : selected;
      const content = serializeServerExport(exportServers, exportGroups, scope, { includeSecrets });
      if (!isTauri()) {
        downloadInBrowser(content, `${safeName}.json`);
        return;
      }
      const path = await saveFileDialog({
        defaultPath: `${safeName}.json`,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (path) await invoke("write_server_export_file", { path, content });
    } catch (error) {
      alert(`导出服务器失败：${String(error)}`);
    }
  };

  const storeImportedSecrets = async (importedServers: ServerProfile[]) => {
    if (!isTauri()) return;
    const serversWithSecrets = importedServers
      .filter((server) => server.password || server.passphrase || server.jumpHost?.password || server.jumpHost?.passphrase);
    for (let offset = 0; offset < serversWithSecrets.length; offset += SECRET_STORE_CONCURRENCY) {
      await Promise.all(serversWithSecrets.slice(offset, offset + SECRET_STORE_CONCURRENCY).map((server) => invoke("store_server_secret", {
        serverId: server.id,
        password: server.password ?? null,
        passphrase: server.passphrase ?? null,
        jumpPassword: server.jumpHost?.password ?? null,
        jumpPassphrase: server.jumpHost?.passphrase ?? null,
      })));
    }
  };

  const commitImportedServers = async (
    drafts: ServerImportDraft[],
    groups: string[] = [],
    forcedGroup?: string,
  ): Promise<ServerImportSummary> => {
    const materialized = materializeServerDrafts(drafts, servers, forcedGroup);
    if (!materialized.servers.length) {
      return { imported: 0, skipped: materialized.skipped, groups: 0 };
    }
    await storeImportedSecrets(materialized.servers);
    setServers((current) => [...current, ...materialized.servers]);
    const nextGroups = [...new Set([...groups, ...materialized.groups].map(normalizeGroupPath).filter(Boolean))];
    if (nextGroups.length) setSavedGroups((current) => [...new Set([...current, ...nextGroups])]);
    markSyncChange({
      serverIds: materialized.servers.map((server) => server.id),
      serverOrder: true,
      groups: nextGroups.length > 0,
    });
    setSelectedServerId(materialized.servers[materialized.servers.length - 1]?.id);
    return {
      imported: materialized.servers.length,
      skipped: materialized.skipped,
      groups: nextGroups.length,
    };
  };

  const importServerText = async (rawText: string) => {
    try {
      const parsed = parseServerImportText(rawText);
      const defaultGroup = normalizeGroupPath(aiConfig.serverImportExport.defaultImportGroup);
      const drafts = defaultGroup
        ? parsed.drafts.map((draft) => draft.group ? draft : { ...draft, group: defaultGroup })
        : parsed.drafts;
      const summary = await commitImportedServers(drafts, parsed.groups);
      const skipped = summary.skipped + parsed.skipped;
      alert(`已导入 ${summary.imported} 台服务器${skipped ? `，跳过 ${skipped} 条重复或无效记录` : ""}。`);
    } catch (error) {
      alert(`导入服务器失败：${String(error)}`);
    }
  };

  const importServerList = async () => {
    if (!isTauri()) {
      importFileRef.current?.click();
      return;
    }
    try {
      const picked = await openFileDialog({
        multiple: false,
        directory: false,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      const path = Array.isArray(picked) ? picked[0] : picked;
      if (!path) return;
      const rawText = await invoke<string>("read_server_import_file", { path });
      await importServerText(rawText);
    } catch (error) {
      alert(`导入服务器失败：${String(error)}`);
    }
  };

  const parseAiServerList = async (input: string) => {
    if (!isTauri()) throw new Error("AI 导入仅在桌面应用中可用");
    return invoke<ServerImportDraft[]>("parse_ai_server_import", {
      config: aiConfig,
      input,
    });
  };

  const importAiServerList = (drafts: ServerImportDraft[]) =>
    commitImportedServers(drafts, [AI_IMPORT_GROUP], AI_IMPORT_GROUP);

  const activeTransferCount = transfers.filter((task) => task.status === "queued" || task.status === "running" || task.status === "paused").length;

  const resizeSidebar = (nextWidth: number) => {
    const body = appBodyRef.current;
    const rail = body?.querySelector<HTMLElement>(".activity-rail");
    const operations = body?.querySelector<HTMLElement>(".workspace-session.active .operations-column");
    const aiPane = body?.querySelector<HTMLElement>(".workspace-session.active .ai-pane");
    const operationsMinWidth = operations ? Number.parseFloat(getComputedStyle(operations).minWidth) : 380;
    const aiWidth = aiOpen ? aiPane?.getBoundingClientRect().width ?? aiPaneWidth : 34;
    const availableWidth = body
      ? body.getBoundingClientRect().width - (rail?.getBoundingClientRect().width ?? 48) - COLUMN_SPLITTER_WIDTH
      : window.innerWidth - 48 - COLUMN_SPLITTER_WIDTH;
    const maxWidth = Math.min(SIDEBAR_MAX_WIDTH, availableWidth - operationsMinWidth - aiWidth - (aiOpen ? COLUMN_SPLITTER_WIDTH : 0));
    setSidebarWidth(clampWidth(nextWidth, SIDEBAR_MIN_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, maxWidth)));
  };

  const resizeAiPane = (nextWidth: number) => {
    const session = appBodyRef.current?.querySelector<HTMLElement>(".workspace-session.active");
    const operations = session?.querySelector<HTMLElement>(".operations-column");
    const operationsMinWidth = operations ? Number.parseFloat(getComputedStyle(operations).minWidth) : 380;
    const availableWidth = session?.getBoundingClientRect().width ?? window.innerWidth - 48 - sidebarWidth - COLUMN_SPLITTER_WIDTH;
    const maxWidth = Math.min(aiPaneMaxWidth, availableWidth - operationsMinWidth - COLUMN_SPLITTER_WIDTH);
    setAiPaneWidth(clampWidth(nextWidth, AI_PANE_MIN_WIDTH, Math.max(AI_PANE_MIN_WIDTH, maxWidth)));
  };

  if (!storageReady) {
    return (
      <div className="app-shell">
        <header className="titlebar" data-tauri-drag-region="deep">
          <div className="brand-lockup"><span>sshStar</span></div>
          <div className="titlebar-actions" data-tauri-drag-region="false"><WindowControls /></div>
        </header>
        <main className="empty-workspace" role="status">
          <h2>{storageError ? "无法加载本地数据" : "正在加载本地数据"}</h2>
          {storageError && <><p>{storageError}</p><button className="primary-button" onClick={() => window.location.reload()}>重试</button></>}
        </main>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="titlebar" data-tauri-drag-region="deep">
        <div className="brand-lockup">
          <div className="brand-mark"><Command size={14} /></div>
          <span>sshStar</span>
        </div>
        <div className="titlebar-status">
          <span className={`connection-indicator ${activeSession?.connected ? "online" : ""}`} />
          <span className="titlebar-breadcrumb">
            {activeServer ? (
              <>
                <span>{activeServer.group || "未分组"}</span>
                <span className="titlebar-divider" aria-hidden="true">/</span>
                <strong>{activeServer.name}</strong>
              </>
            ) : <span>服务器工作台</span>}
          </span>
          {!isTauri() && <span className="titlebar-preview">界面预览</span>}
          {cloudSyncActivity && (
            <span className={`titlebar-sync-status ${cloudSyncActivity.status}`} title={cloudSyncActivity.message}>
              <Cloud size={12} />
              <span>{cloudSyncActivity.status === "running" ? cloudSyncActivityLabel : cloudSyncActivity.status === "success" ? "已同步" : "同步失败"}</span>
              {cloudSyncActivity.status === "running" && <em>{cloudSyncActivity.progress}%</em>}
            </span>
          )}
        </div>
        <div className="titlebar-actions" data-tauri-drag-region="false">
          <button className="icon-button quiet" aria-label="通知" title="通知"><Bell size={14} /></button>
          <WindowControls />
        </div>
      </header>

      <div
        ref={appBodyRef}
        className="app-body"
        data-ai-open={aiOpen}
        style={{ "--sidebar-width": `${sidebarWidth}px` } as CSSProperties}
      >
        <nav className="activity-rail" aria-label="主导航">
          <div className="activity-main">
            <button
              className={`activity-button ${sidebarOpen && sidebarView === "servers" ? "active" : ""}`}
              type="button"
              title={sidebarOpen && sidebarView === "servers" ? "隐藏服务器列表" : "显示服务器列表"}
              aria-label={sidebarOpen && sidebarView === "servers" ? "隐藏服务器列表" : "显示服务器列表"}
              aria-expanded={sidebarOpen && sidebarView === "servers"}
              aria-controls="server-sidebar"
              onClick={() => selectSidebar("servers")}
            >
              <SquareTerminal size={18} />
            </button>
            <button
              className={`activity-button ${sidebarOpen && sidebarView === "snippets" ? "active" : ""}`}
              type="button"
              title={sidebarOpen && sidebarView === "snippets" ? "隐藏命令片段" : "显示命令片段"}
              aria-label="命令片段"
              aria-expanded={sidebarOpen && sidebarView === "snippets"}
              aria-controls="snippet-sidebar"
              onClick={() => selectSidebar("snippets")}
            ><Braces size={18} /></button>
            <button
              className={`activity-button ${aiOpen ? "active" : ""}`}
              type="button"
              title="AI 助手"
              aria-label="AI 助手"
              aria-expanded={aiOpen}
              aria-controls={activeSession ? `ai-pane-${activeSession.id}` : "ai-pane-empty"}
              onClick={() => setAiOpen((open) => !open)}
            ><Sparkles size={18} /></button>
          </div>
          <div className="activity-footer">
            <button
              className={`activity-button transfer-activity ${sidebarOpen && sidebarView === "transfers" ? "active" : ""}`}
              type="button"
              title="文件传输"
              aria-label="文件传输"
              aria-expanded={sidebarOpen && sidebarView === "transfers"}
              aria-controls="transfer-sidebar"
              onClick={() => selectSidebar("transfers")}
            >
              <FolderSync size={18} />
              {activeTransferCount > 0 && <span className="activity-badge">{activeTransferCount > 9 ? "9+" : activeTransferCount}</span>}
            </button>
            <button className="activity-button" title="帮助"><CircleHelp size={18} /></button>
            <button className="activity-button" title="设置" onClick={() => setSettingsOpen(true)}><Settings size={18} /></button>
          </div>
        </nav>

        {sidebarOpen && sidebarView === "servers" && (
          <aside id="server-sidebar" className="server-sidebar">
            <ServerTree
              servers={servers}
              savedGroups={savedGroups}
              initialCollapsedGroups={collapsedGroups}
              sessions={sessions}
              search={search}
              selectedServerId={selectedServerId ?? activeServer?.id}
              activeServerId={activeServer?.id}
              onSearchChange={setSearch}
              onSelect={(server) => setSelectedServerId(server.id)}
              onOpen={(server) => { setSelectedServerId(server.id); openSession(server); }}
              onNewSession={(server) => { setSelectedServerId(server.id); openSession(server, true); }}
              onAddServer={(group) => openServerDialog(undefined, group)}
              onCopyServer={(server) => { void copyServer(server); }}
              onCopyServerInfo={copyServerInfo}
              onEditServer={(server) => openServerDialog(server)}
              onDeleteServer={(server) => deleteServer(server.id)}
              onMoveServer={moveServer}
              onMoveGroup={moveGroup}
              onCreateGroup={createGroup}
              onRenameGroup={renameGroup}
              onDeleteGroup={deleteGroup}
              onCollapsedGroupsChange={(groups) => {
                if (JSON.stringify(collapsedGroups) === JSON.stringify(groups)) return;
                setCollapsedGroups(groups);
                markSyncChange({ collapsedGroups: true });
              }}
              onExportAll={() => { void exportServerList(); }}
              onImport={() => { void importServerList(); }}
              onAiImport={() => setAiImportOpen(true)}
              onExportGroup={(group) => { void exportServerList(group); }}
            />
          </aside>
        )}
        {sidebarOpen && sidebarView === "snippets" && (
          <SnippetPane search={snippetSearch} onSearchChange={setSnippetSearch} />
        )}
        {sidebarOpen && sidebarView === "transfers" && (
          <TransferPanel
            transfers={transfers}
            onActivateSession={setActiveSessionId}
            onClearFinished={() => setTransfers((current) => current.filter((task) => task.status === "queued" || task.status === "running" || task.status === "paused"))}
            onDismiss={(id) => setTransfers((current) => current.filter((task) => task.id !== id))}
            onRetry={(task) => { void retryTransfer(task); }}
            onCopyPath={copyTransferPath}
            onPause={(task) => { void pauseTransfer(task); }}
            onResume={(task) => { void resumeTransfer(task); }}
            onCancel={(task) => { void cancelTransfer(task); }}
          />
        )}
        {sidebarOpen && (
          <ColumnSplitter
            label="调整侧边栏宽度"
            value={sidebarWidth}
            min={SIDEBAR_MIN_WIDTH}
            max={SIDEBAR_MAX_WIDTH}
            pane="previous"
            onChange={resizeSidebar}
          />
        )}

        <main className="workspace">
          <div className="session-strip">
            <button
              className="icon-button quiet"
              title={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
              aria-label={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
              aria-expanded={sidebarOpen}
              aria-controls={sidebarView === "servers" ? "server-sidebar" : sidebarView === "snippets" ? "snippet-sidebar" : "transfer-sidebar"}
              onClick={() => setSidebarOpen((open) => !open)}
            >
              <PanelLeftClose className={sidebarOpen ? "" : "flipped"} size={15} />
            </button>
            <SessionTabs
              sessions={sessions}
              servers={servers}
              activeSessionId={activeSessionId}
              onActivate={setActiveSessionId}
              onNewSession={(server) => openSession(server, true)}
              onClose={closeSessions}
            />
            <button
              className="icon-button quiet"
              title="为当前服务器新建会话"
              disabled={!activeServer}
              onClick={() => activeServer && openSession(activeServer, true)}
            ><Plus size={15} /></button>
          </div>

          {sessions.length === 0 ? (
            <div className="workspace-session active" style={{ "--ai-pane-width": `${aiPaneWidth}px` } as CSSProperties}>
              <div className="empty-workspace">
                <div className="empty-glyph"><Server size={24} /></div>
                <h2>选择一台服务器开始</h2>
                <p>在左侧选择连接，双击服务器或按 Enter 即可打开会话。</p>
                <button className="primary-button" onClick={() => openServerDialog()}><Plus size={14} /> 添加第一台服务器</button>
              </div>
              {aiOpen && (
                <>
                  <ColumnSplitter
                    label="调整 AI 助手宽度"
                    value={aiPaneWidth}
                    min={AI_PANE_MIN_WIDTH}
                    max={aiPaneMaxWidth}
                    pane="next"
                    onChange={resizeAiPane}
                  />
                  <aside id="ai-pane-empty" className="ai-pane ai-empty-pane" aria-label="AI 助手">
                    <header className="ai-header">
                      <div className="pane-title">
                        <span className="ai-header-mark"><Sparkles size={15} aria-hidden="true" /></span>
                        <span>AI 助手</span>
                      </div>
                      <button className="icon-button quiet" title="关闭助手" aria-label="关闭助手" onClick={() => setAiOpen(false)}><X size={14} /></button>
                    </header>
                    <div className="ai-empty-state">
                      <div className="ai-mark"><Sparkles size={23} aria-hidden="true" /></div>
                      <h2>连接服务器后开始对话</h2>
                      <p>选择并打开一台服务器，助手会结合当前会话分析问题。</p>
                      <button className="secondary-button" onClick={() => { setSidebarView("servers"); setSidebarOpen(true); }}>选择服务器</button>
                    </div>
                  </aside>
                </>
              )}
            </div>
          ) : (
            <div className="workspace-sessions">
              {sessions.map((session) => {
                const server = session.server ?? servers.find((item) => item.id === session.serverId);
                if (!server) return null;
                return (
                  <div
                    className={`workspace-session ${session.id === activeSessionId ? "active" : ""}`}
                    key={session.id}
                    id={`workspace-session-${session.id}`}
                    role="tabpanel"
                    aria-labelledby={`session-tab-${session.id}`}
                    style={{ "--ai-pane-width": `${aiPaneWidth}px` } as CSSProperties}
                  >
                    <section className="operations-column">
                      <TerminalPane session={session} server={server} onUpdate={(patch) => updateSession(session.id, patch)} />
                      <SystemDock
                        server={server}
                        fileNavigation={session.fileNavigation}
                        filePane={(
                          <FilePane
                            session={session}
                            server={server}
                            onUpdate={(patch) => updateSession(session.id, patch)}
                            onTransfer={(request, operation) => startTransfer(session, server, request, operation)}
                          />
                        )}
                      />
                    </section>
                    {aiOpen && (
                      <ColumnSplitter
                        label="调整 AI 助手宽度"
                        value={aiPaneWidth}
                        min={AI_PANE_MIN_WIDTH}
                        max={aiPaneMaxWidth}
                        pane="next"
                        onChange={resizeAiPane}
                      />
                    )}
                    <AiPane
                      session={session}
                      server={server}
                      config={aiConfig}
                      onModelSettingsChange={(patch) => {
                        setAiConfig((current) => changeAiModelSettings(current, patch));
                        markSyncChange({ aiConfig: true });
                      }}
                      hidden={!aiOpen}
                      onUpdate={(patch) => updateSession(session.id, patch)}
                      onOpenSettings={() => setSettingsOpen(true)}
                      onClose={() => setAiOpen(false)}
                    />
                    {!aiOpen && (
                      <button className="ai-reopen" title="打开 AI 助手" onClick={() => setAiOpen(true)}><Sparkles size={16} /></button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </main>
      </div>

      {serverDialogOpen && (
        <ServerDialog
          server={editingServer}
          initialGroup={serverDialogGroup}
          onClose={() => { setServerDialogOpen(false); setEditingServer(undefined); setServerDialogGroup(undefined); }}
          onSave={saveServer}
          onResetHostKey={async (host, port) => { await invoke("remove_known_host", { host, port }); }}
          onDelete={editingServer ? () => { deleteServer(editingServer.id); setServerDialogOpen(false); setEditingServer(undefined); } : undefined}
        />
      )}
      <input
        ref={importFileRef}
        className="visually-hidden"
        type="file"
        accept="application/json,.json"
        tabIndex={-1}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (!file) return;
          if (file.size > MAX_SERVER_IMPORT_BYTES) {
            alert("导入文件不能超过 10 MB");
            return;
          }
          void file.text()
            .then(importServerText)
            .catch((error) => alert(`读取导入文件失败：${String(error)}`));
        }}
      />
      {aiImportOpen && (
        <AiImportDialog
          onClose={() => setAiImportOpen(false)}
          onParse={parseAiServerList}
          onImport={importAiServerList}
        />
      )}
      {settingsOpen && (
        <SettingsDialog
          config={aiConfig}
          servers={servers}
          localSyncSummary={{
            serverCount: servers.length,
            groupCount: savedGroups.length,
            conversationCount: readAiConversations().length,
            collapsedGroupCount: collapsedGroups.length,
            hasAiConfig: true,
          }}
          cloudSyncActivity={cloudSyncActivity}
          onSyncNow={syncNow}
          onSave={saveAiConfig}
          onRemoveSavedKey={removeSavedAiKey}
          onManageServerKeyPaths={manageServerKeyPaths}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}
