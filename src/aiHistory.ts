import type { AiMessage, AiModelSettings, ServerProfile } from "./types";

export interface AiConversation {
  id: string;
  serverId: string;
  serverName: string;
  title: string;
  messages: AiMessage[];
  /** 最近选的模型排在最前面。只保存提供商 ID、模型 ID 和思考强度，不保存密钥。 */
  modelSelections?: AiModelSettings[];
  createdAt: number;
  updatedAt: number;
}

export const AI_HISTORY_UPDATED_EVENT = "sshstar:ai-history-updated";

export const AI_HISTORY_APPLIED_EVENT = "sshstar:ai-history-applied";
export const AI_HISTORY_EDITED_EVENT = "sshstar:ai-history-edited";
export interface HistoryEdit {
  deleted: string[];
  deferred: boolean;
}
const MAX_TITLE_LENGTH = 38;
let cachedConversations: AiConversation[] = [];

export const isConversation = (value: unknown): value is AiConversation => {
  if (!value || typeof value !== "object") return false;
  const conversation = value as Partial<AiConversation>;
  return typeof conversation.id === "string"
    && typeof conversation.serverId === "string"
    && typeof conversation.serverName === "string"
    && typeof conversation.title === "string"
    && Array.isArray(conversation.messages)
    && typeof conversation.createdAt === "number"
    && typeof conversation.updatedAt === "number";
};

const conversationTitle = (messages: AiMessage[]) => {
  const source = messages.find((message) => message.role === "user")?.content
    ?? messages[0]?.content
    ?? "新的 AI 会话";
  const compact = source.replace(/\s+/g, " ").trim();
  return compact.length > MAX_TITLE_LENGTH ? `${compact.slice(0, MAX_TITLE_LENGTH)}...` : compact;
};

const sortConversations = (conversations: AiConversation[]) => [...conversations]
  .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));

export const readAiConversations = () => cachedConversations;

const notifyAiHistoryUpdated = (conversations: AiConversation[]) => {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<AiConversation[]>(AI_HISTORY_UPDATED_EVENT, { detail: conversations }));
  }
};

export const initializeAiConversations = (conversations: AiConversation[]) => {
  cachedConversations = sortConversations(conversations.filter(isConversation));
  notifyAiHistoryUpdated(cachedConversations);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(AI_HISTORY_APPLIED_EVENT));
  return cachedConversations;
};

export const publishAiConversations = (conversations: AiConversation[]) => {
  const previous = new Map(cachedConversations.map(item => [item.id, item]));
  const current = new Set(conversations.map(item => item.id));
  const deleted = [...previous.keys()].filter(id => !current.has(id));
  const changed = conversations.filter(item => previous.get(item.id) !== item);
  if (!changed.length && !deleted.length) return cachedConversations;
  cachedConversations = sortConversations(conversations);
  const deferred = !deleted.length && changed.every(item => isInProgress(item));
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<HistoryEdit>(AI_HISTORY_EDITED_EVENT, { detail: { deleted, deferred } }));
  }
  notifyAiHistoryUpdated(cachedConversations);
  return cachedConversations;
};

export function isInProgress(item: AiConversation) {
  const last = item.messages[item.messages.length - 1];
  return last?.role === "assistant" && (last.status === "started" || last.status === "running");
}

// Only called for SQLite startup data. There is no active run after a process restart.
export function recoverInterruptedConversations(items: AiConversation[]) {
  return items.map(item => {
    if (!isConversation(item) || !isInProgress(item)) return item;
    const messages = [...item.messages];
    const last = messages[messages.length - 1];
    messages[messages.length - 1] = {
      ...last, status: "cancelled", approval: undefined, approvalState: undefined,
      content: last.content || "上次运行已中断。", completedAt: item.updatedAt,
    };
    return { ...item, messages };
  });
}

export const upsertAiConversation = (
  conversations: AiConversation[],
  conversationId: string,
  server: ServerProfile,
  messages: AiMessage[],
  modelSelections: AiModelSettings[],
) => {
  const existing = conversations.find((conversation) => conversation.id === conversationId);
  const now = Math.max(Date.now(), (existing?.updatedAt ?? 0) + 1);
  const nextConversation: AiConversation = {
    id: conversationId,
    serverId: server.id,
    serverName: server.name,
    title: existing?.title ?? conversationTitle(messages),
    messages,
    modelSelections: modelSelections.length ? modelSelections : undefined,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  return [nextConversation, ...conversations.filter((conversation) => conversation.id !== conversationId)];
};
