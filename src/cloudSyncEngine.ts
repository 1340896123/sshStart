import { isConversation, isInProgress, type AiConversation } from "./aiHistory";
import {
  clearSyncPending, mergeAiConversations, mergeAppStorageSnapshots, snapshotsEqual, stampUnversionedSnapshot,
} from "./cloudSyncMerge";
import type { AppStorageSnapshot, CloudSyncPullResult, SyncCheckpoint } from "./storage";

type SyncRequest =
  | { kind: "version" }
  | { kind: "changes"; generation: string; after: number }
  | { kind: "read"; generation: string; id: string }
  | { kind: "write"; generation: string; id: string; expected: number | null; conversation: AiConversation | null }
  | { kind: "finish"; count: number; uploaded: boolean };

export interface SyncTransport {
  request<T>(request: SyncRequest, sessionId?: string): Promise<T>;
  pull(local: AppStorageSnapshot, sessionId: string): Promise<CloudSyncPullResult>;
  push(value: AppStorageSnapshot, expected: number | null, sessionId: string): Promise<number | null>;
}

type Version = { protocol: 1; sessionId: string } | {
  protocol: 2;
  sessionId: string;
  scope: string;
  generation: string;
  dataVersion: number | null;
  conversationVersion: number;
};
type Change = { id: string; revision: number; deleted: boolean };
class Conflict extends Error {}

function checkRevision(version: number) {
  if (!Number.isSafeInteger(version) || version <= 0) throw new Error("会话版本无效");
  return version;
}

// Keep device bookkeeping out of both the encrypted wire data and equality checks.
function portable(value: AppStorageSnapshot, deleted: string[] = []): AppStorageSnapshot {
  const meta = clearSyncPending(value.syncMeta);
  return {
    ...value,
    aiConversations: [],
    syncMeta: meta && { ...meta, checkpoint: undefined, deletedConversationIds: deleted.length ? deleted : undefined },
  };
}

async function synchronizeOnce(
  local: AppStorageSnapshot, transport: SyncTransport, version: Version, isCurrent: () => boolean,
): Promise<AppStorageSnapshot> {
  const { sessionId } = version;
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error("同步设置已更改");
  };
  const call = async <T,>(request: SyncRequest) => {
    assertCurrent();
    const result = await transport.request<T & { conflict?: boolean }>(request, sessionId);
    if (result?.conflict) throw new Conflict();
    return result;
  };
  const previous = local.syncMeta?.checkpoint;
  const cached = version.protocol === 2 && previous?.scope === version.scope && previous.generation === version.generation
    && previous.after <= version.conversationVersion ? previous : undefined;
  const needPull = version.protocol === 1 || (version.dataVersion !== null && version.dataVersion !== cached?.dataVersion);
  const base = { ...local, aiConversations: [], syncMeta: local.syncMeta && { ...local.syncMeta, checkpoint: undefined } };
  const pulled = needPull ? await transport.pull(base, sessionId) : undefined;
  assertCurrent();
  const remote = pulled?.snapshot && {
    ...pulled.snapshot,
    servers: pulled.snapshot.servers ?? [],
    savedGroups: pulled.snapshot.savedGroups ?? [],
    collapsedGroups: pulled.snapshot.collapsedGroups ?? [],
    aiConversations: pulled.snapshot.aiConversations ?? [],
  } || null;
  if (remote && (!Array.isArray(remote.aiConversations) || !remote.aiConversations.every(isConversation))) {
    throw new Error("云端包含无法读取的会话，已保留原始快照");
  }
  if (version.protocol === 2 && needPull && (!remote || pulled?.updatedAt !== version.dataVersion)) throw new Conflict();
  const merged = stampUnversionedSnapshot(mergeAppStorageSnapshots(base, remote && portable(remote)));
  const deleted = new Set([...(local.syncMeta?.deletedConversationIds ?? []), ...(remote?.syncMeta?.deletedConversationIds ?? [])]);
  const active = local.aiConversations.filter(isInProgress);
  const candidates = mergeAiConversations(local.aiConversations.filter(item => !isInProgress(item)), remote?.aiConversations ?? []);
  const conversations = new Map(candidates.filter(item => !deleted.has(item.id)).map(item => [item.id, item]));
  let uploaded = false;
  const push = async (config: AppStorageSnapshot, expected: number | null) => {
    assertCurrent();
    const accepted = await transport.push(config, expected, sessionId);
    if (accepted === null) throw new Conflict();
    uploaded = true;
    return accepted;
  };
  const result = (checkpoint?: SyncCheckpoint): AppStorageSnapshot => {
    assertCurrent();
    // An active reply is local-only until its final event. Never replace it with a partial cloud copy.
    for (const item of active) if (!deleted.has(item.id)) conversations.set(item.id, item);
    const items = [...conversations.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const unchanged = items.length === local.aiConversations.length && items.every((item, i) => item === local.aiConversations[i]);
    return {
      ...merged, aiConversations: unchanged ? local.aiConversations : items,
      syncMeta: {
        ...clearSyncPending(merged.syncMeta)!,
        checkpoint,
        deletedConversationIds: !checkpoint && deleted.size ? [...deleted].sort() : undefined,
      },
    };
  };

  if (version.protocol === 1) {
    const snapshot = { ...portable(merged, [...deleted].sort()), aiConversations: [...conversations.values()] };
    if (!remote || !snapshotsEqual(snapshot, remote)) await push(snapshot, pulled?.updatedAt ?? null);
    return result();
  }

  const { generation, scope } = version;
  const config = portable(merged);
  let dataVersion = version.dataVersion;
  // Establish a decryptable account snapshot before uploading the first separate chat.
  if (dataVersion === null) dataVersion = await push(config, null);
  const records = new Map(Object.entries(cached?.records ?? {}));
  let after = cached?.after ?? 0;
  let downloaded = false;
  // Only advance over changes we actually consumed. A parallel writer can allocate
  // a revision between two PUTs, so the last successful PUT is not a read cursor.
  while (after < version.conversationVersion) {
    const { changes } = await call<{ changes: Change[] }>({ kind: "changes", generation, after });
    if (!Array.isArray(changes) || !changes.length) throw new Conflict();
    for (const change of changes) {
      const { id, revision } = change;
      if (checkRevision(revision) <= after || typeof id !== "string" || typeof change.deleted !== "boolean") {
        throw new Error("会话变更列表无效");
      }
      after = revision;
      const known = records.get(id);
      if (known?.revision === revision) continue;
      if (change.deleted) {
        deleted.add(id);
        conversations.delete(id);
        records.set(id, { revision, updatedAt: null });
        downloaded = true;
      } else if (deleted.has(id)) {
        records.set(id, { revision, updatedAt: -1 });
      } else {
        const read = await call<{ conversation: AiConversation; revision: number }>({ kind: "read", generation, id });
        if (read.revision !== revision) throw new Conflict();
        const item = read.conversation;
        if (!isConversation(item) || item.id !== id) throw new Error("云端会话格式或 ID 无效");
        const mine = conversations.get(id);
        // If we have not edited the previous revision, the remote version wins
        // even when the other device's wall clock runs behind ours.
        if (!mine || mine.updatedAt === known?.updatedAt || item.updatedAt >= mine.updatedAt) conversations.set(id, item);
        records.set(id, { revision, updatedAt: item.updatedAt });
        downloaded = true;
      }
    }
  }
  for (const [id, record] of records) {
    if (record.updatedAt === null) {
      deleted.add(id);
      conversations.delete(id);
    }
  }
  const write = async (id: string, item: AiConversation | null) => {
    const expected = records.get(id)?.revision ?? null;
    const { revision } = await call<{ revision: number }>({ kind: "write", generation, id, expected, conversation: item });
    records.set(id, { revision: checkRevision(revision), updatedAt: item?.updatedAt ?? null });
    if (revision === after + 1) after = revision;
    uploaded = true;
  };
  for (const id of deleted) if (records.get(id)?.updatedAt !== null) await write(id, null);
  for (const [id, item] of conversations) {
    if (records.get(id)?.updatedAt !== item.updatedAt) await write(id, item);
  }
  // An interrupted migration leaves the old snapshot untouched. Re-reading the
  // index makes the next attempt skip already imported conversations.
  const configChanged = remote ? !snapshotsEqual(config, remote)
    : !!local.syncMeta?.pending || merged.syncMeta!.clock !== cached?.configClock;
  if (version.dataVersion !== null && configChanged) dataVersion = await push(config, dataVersion);
  if (uploaded || downloaded || needPull) await call({ kind: "finish", count: conversations.size, uploaded });
  return result({ scope, generation, dataVersion, configClock: merged.syncMeta!.clock, after, records: Object.fromEntries(records) });
}

export async function synchronizeCloud(
  local: AppStorageSnapshot, transport: SyncTransport, isCurrent: () => boolean = () => true,
): Promise<AppStorageSnapshot> {
  let session: string | undefined;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!isCurrent()) throw new Error("同步设置已更改");
    const version = await transport.request<Version>({ kind: "version" });
    if (session && session !== version.sessionId) throw new Error("同步账号已变更");
    session = version.sessionId;
    try {
      return await synchronizeOnce(local, transport, version, isCurrent);
    } catch (error) {
      if (!(error instanceof Conflict)) throw error;
    }
  }
  throw new Error("其他设备正在更新数据，请稍后重试");
}

// Acknowledge only the edits present when this request started.
export function applySyncResult(start: AppStorageSnapshot, current: AppStorageSnapshot, synced: AppStorageSnapshot) {
  const before = start.syncMeta!;
  const now = current.syncMeta!;
  const pending = now.pending;
  const configEdited = before.clock !== now.clock;
  const newer = configEdited && pending ? {
    serverIds: pending.serverIds?.filter(id => now.serverRevisions[id]?.clock !== before.serverRevisions[id]?.clock),
    serverOrder: pending.serverOrder && now.serverOrderRevision?.clock !== before.serverOrderRevision?.clock,
    groups: pending.groups && now.groupsRevision?.clock !== before.groupsRevision?.clock,
    aiConfig: pending.aiConfig && now.aiConfigRevision?.clock !== before.aiConfigRevision?.clock,
    collapsedGroups: pending.collapsedGroups && now.collapsedGroupsRevision?.clock !== before.collapsedGroupsRevision?.clock,
  } : undefined;
  const next = configEdited ? mergeAppStorageSnapshots(
    { ...current, aiConversations: [], syncMeta: { ...now, pending: newer } },
    { ...synced, aiConversations: [] },
  ) : synced;
  let aiConversations = synced.aiConversations;
  const deleted = new Set(synced.syncMeta?.deletedConversationIds);
  const sentDeletes = new Set(before.deletedConversationIds);
  for (const id of now.deletedConversationIds ?? []) if (!sentDeletes.has(id)) deleted.add(id);
  if (start.aiConversations !== current.aiConversations) {
    const old = new Map(start.aiConversations.map(c => [c.id, c]));
    const latest = new Map(synced.aiConversations.map(c => [c.id, c]));
    for (const item of current.aiConversations) {
      if (old.get(item.id) !== item && !deleted.has(item.id) && synced.syncMeta?.checkpoint?.records[item.id]?.updatedAt !== null) {
        latest.set(item.id, item);
      }
      old.delete(item.id);
    }
    for (const id of old.keys()) {
      latest.delete(id);
      deleted.add(id);
    }
    for (const id of deleted) latest.delete(id);
    aiConversations = mergeAiConversations([...latest.values()], []);
  }
  return {
    ...next, aiConversations,
    syncMeta: { ...next.syncMeta!, checkpoint: synced.syncMeta?.checkpoint, deletedConversationIds: deleted.size ? [...deleted] : undefined },
  };
}
