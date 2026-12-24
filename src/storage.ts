import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./lib";
import type { AiConversation } from "./aiHistory";
import type { AiConfigInput, ServerProfile } from "./types";

export interface AppStorageSnapshot {
  servers: ServerProfile[];
  deletedServerIds?: string[];
  savedGroups: string[];
  aiConfig: AiConfigInput | null;
  aiConversations: AiConversation[];
  collapsedGroups: string[];
  syncMeta?: CloudSyncMetadata;
}

export interface SyncRevision {
  clock: number;
  deviceId: string;
}

/** Categories edited locally but not yet confirmed on the cloud. */
export interface SyncPendingState {
  serverIds?: string[];
  serverOrder?: boolean;
  groups?: boolean;
  aiConfig?: boolean;
  collapsedGroups?: boolean;
}

export interface SyncCheckpoint {
  scope: string;
  generation: string;
  dataVersion: number;
  configClock: number;
  after: number;
  records: Record<string, { revision: number; updatedAt: number | null }>;
}

export interface CloudSyncMetadata {
  checkpoint?: SyncCheckpoint;
  deletedConversationIds?: string[];
  version: 2;
  deviceId: string;
  clock: number;
  serverRevisions: Record<string, SyncRevision>;
  serverOrderRevision?: SyncRevision;
  groupsRevision?: SyncRevision;
  aiConfigRevision?: SyncRevision;
  collapsedGroupsRevision?: SyncRevision;
  pending?: SyncPendingState;
}

export interface CloudSyncStatus {
  authenticated: boolean;
  email?: string;
  keyPath: string;
  lastDataSync?: CloudSyncRecord;
  lastKeySync?: CloudKeySyncRecord;
}

export interface CloudSyncContentSummary {
  serverCount: number;
  groupCount: number;
  conversationCount: number;
  collapsedGroupCount: number;
  hasAiConfig: boolean;
  encryptedBytes: number;
}

export interface CloudSyncRecord {
  direction: "upload" | "download";
  completedAt: number;
  remoteUpdatedAt?: number;
  content: CloudSyncContentSummary;
}

export interface CloudKeySyncRecord {
  direction: "upload" | "download" | "sync";
  completedAt: number;
  updatedAt: number;
  fileCount: number;
  totalBytes: number;
}

export type CloudSyncOperation = "push" | "pull" | "keys-sync";
export type CloudSyncProgressStatus = "pending" | "running" | "success" | "error";
export type CloudDataScope = "servers" | "groups" | "ai-config" | "conversations" | "keys" | "all";

export interface CloudSyncProgress {
  operationId: string;
  operation: CloudSyncOperation;
  status: CloudSyncProgressStatus;
  phase: string;
  progress: number;
  message: string;
}

export interface KeyFileInfo {
  name: string;
  size: number;
}

export interface KeySyncResult {
  files: KeyFileInfo[];
  updatedAt: number;
  pathUpdates: ServerKeyPathUpdate[];
  restoredCount: number;
  missingCount: number;
}

export interface CloudSyncPullResult {
  snapshot: AppStorageSnapshot | null;
  updatedAt?: number;
}

export interface ServerKeyPathUpdate {
  serverId: string;
  jumpHost: boolean;
  privateKeyPath: string;
  source?: Pick<ServerProfile, "host" | "port" | "username" | "privateKeyPath">;
}

const EMPTY_SNAPSHOT: AppStorageSnapshot = {
  servers: [],
  deletedServerIds: [],
  savedGroups: [],
  aiConfig: null,
  aiConversations: [],
  collapsedGroups: [],
};

const stripServerSecrets = (server: ServerProfile) => {
  const { password: _password, passphrase: _passphrase, jumpHost, ...safeServer } = server;
  return {
    ...safeServer,
    jumpHost: jumpHost
      ? (({ password: _jumpPassword, passphrase: _jumpPassphrase, ...safeJumpHost }) => safeJumpHost)(jumpHost)
      : undefined,
  };
};

const cloudKeyServers = (servers: ServerProfile[]) => servers.map((server) => ({
  id: server.id,
  name: server.name,
  authType: server.authType,
  privateKeyPath: server.privateKeyPath,
  jumpHost: server.jumpHost
    ? {
        enabled: server.jumpHost.enabled,
        authType: server.jumpHost.authType,
        privateKeyPath: server.jumpHost.privateKeyPath,
      }
    : undefined,
}));

export const loadAppStorage = () =>
  isTauri() ? invoke<AppStorageSnapshot>("load_app_state") : Promise.resolve(EMPTY_SNAPSHOT);

// Serialize saves and compute each patch against the last committed SQLite state.
// On failure the next attempt includes every field that was not committed.
export function createStorageWriter() {
  let committed: Partial<AppStorageSnapshot> = {};
  let writing = Promise.resolve();
  return (snapshot: AppStorageSnapshot) => {
    writing = writing.catch(() => undefined).then(async () => {
      if (!isTauri()) return;
      const changes = Object.fromEntries(Object.entries(snapshot)
        .filter(([key, value]) => {
          const previous = committed[key as keyof AppStorageSnapshot];
          if (previous === value) return false;
          // History can be large. Its reference only changes after a real edit or a pull.
          return key === "aiConversations" || JSON.stringify(previous) !== JSON.stringify(value);
        }));
      if (!Object.keys(changes).length) return;
      if (changes.servers) changes.servers = snapshot.servers.map(stripServerSecrets);
      await invoke("save_app_changes", { changes });
      committed = snapshot;
    });
    return writing;
  };
}

export const getCloudSyncStatus = (endpoint: string): Promise<CloudSyncStatus> =>
  isTauri() ? invoke<CloudSyncStatus>("sync_status", { endpoint }) : Promise.resolve({ authenticated: false, keyPath: "" });

export const registerCloudSync = (endpoint: string, email: string, password: string) =>
  isTauri() ? invoke<{ email: string }>("sync_register", { endpoint, email, password }) : Promise.reject(new Error("云端同步仅可在桌面应用中使用"));

export const loginCloudSync = (endpoint: string, email: string, password: string) =>
  isTauri() ? invoke<{ email: string }>("sync_login", { endpoint, email, password }) : Promise.reject(new Error("云端同步仅可在桌面应用中使用"));

export const logoutCloudSync = () =>
  isTauri() ? invoke("sync_logout") : Promise.resolve();

export const desktopSyncTransport = (endpoint: string, operationId: string): import("./cloudSyncEngine").SyncTransport => ({
  request: (request, sessionId) => invoke("sync_conversation", { endpoint, request, sessionId: sessionId ?? null }),
  push: (snapshot, expectedUpdatedAt, sessionId) =>
    invoke("sync_push", { endpoint, snapshot, operationId, sessionId, expectedUpdatedAt }),
  pull: (localSnapshot, sessionId) =>
    invoke("sync_pull", { endpoint, operationId, localSnapshot, sessionId }),
});

export const clearCloudSyncData = (endpoint: string, scope: CloudDataScope) =>
  isTauri()
    ? invoke<CloudSyncStatus>("sync_clear_cloud_data", { endpoint, scope })
    : Promise.reject(new Error("云端同步仅可在桌面应用中使用"));

export const listCloudSyncKeyFiles = (servers: ServerProfile[]) =>
  isTauri() ? invoke<KeyFileInfo[]>("sync_list_key_files", { servers: cloudKeyServers(servers) }) : Promise.resolve([]);

export const syncCloudKeys = (endpoint: string, passphrase: string, servers: ServerProfile[], operationId: string) =>
  isTauri()
    ? invoke<KeySyncResult>("sync_keys", { endpoint, passphrase, servers: cloudKeyServers(servers), operationId })
    : Promise.reject(new Error("密钥同步仅可在桌面应用中使用"));
