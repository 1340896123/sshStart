import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type SetStateAction,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderTree,
  HardDrive,
  History,
  ImageIcon,
  MessageSquarePlus,
  Play,
  Plus,
  ScrollText,
  ShieldAlert,
  ShieldCheck,
  Settings2,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import {
  AI_HISTORY_UPDATED_EVENT,
  AI_HISTORY_APPLIED_EVENT,
  publishAiConversations,
  readAiConversations,
  upsertAiConversation,
  type AiConversation,
} from "../aiHistory";
import { useAiAgent } from "../ai/useAiAgent";
import { formatBytes, isTauri, joinRemotePath, uid } from "../lib";
import { changeAiModelSettings, resolveAiConversationConfig } from "../types";
import type {
  AiApprovalPolicy,
  AiConfig,
  AiImageAttachment,
  AiMessage,
  AiModelSettings,
  ServerProfile,
  SessionState,
} from "../types";
import { AiHistoryPopover } from "./AiHistoryPopover";
import { AiConversationStats } from "./AiConversationStats";
import { AiMessageList } from "./AiMessageList";
import { AiModelControls } from "./AiModelControls";
import { AiPendingMessage } from "./AiPendingMessage";
import { AiRunStatus } from "./AiRunStatus";

interface Props {
  session: SessionState;
  server: ServerProfile;
  /** 设置页保存的默认配置，面板里的选择只对本次对话生效。 */
  defaultConfig: AiConfig;
  hidden?: boolean;
  onUpdate: (patch: Partial<SessionState>) => void;
  onOpenSettings: () => void;
  onClose: () => void;
}

interface DraftAiAttachment extends Omit<AiImageAttachment, "remotePath"> {
  remotePath?: string;
  /** 只在草稿里预览本地图片，发送时只带服务器上的文件信息。 */
  previewUrl?: string;
  status: "uploading" | "ready" | "failed";
  error?: string;
}

interface AiComposerDraft {
  input: string;
  attachments: DraftAiAttachment[];
  pasteNotice?: string;
}

const EMPTY_DRAFT: AiComposerDraft = { input: "", attachments: [] };
const NEW_CONVERSATION_DRAFT = "new-conversation";

interface AiUploadedAttachment {
  remotePath: string;
  size: number;
}

interface PastedAttachmentSource {
  kind: AiImageAttachment["kind"];
  name: string;
  mimeType: string;
  blob: Blob;
}

const STARTERS = [
  { label: "检查磁盘与内存使用", Icon: HardDrive },
  { label: "查看最近的错误日志", Icon: ScrollText },
  { label: "分析当前目录的部署结构", Icon: FolderTree },
];
type AiPermissionMode = AiApprovalPolicy;

const PERMISSION_META: Record<AiPermissionMode, { label: string; description: string }> = {
  request: { label: "请求批准", description: "执行高风险操作或做出更改前先问你" },
  reviewer: { label: "替我审批", description: "由审核模型判断是否批准操作" },
  "full-access": { label: "完全访问", description: "直接使用已启用的工具，无需审批" },
};
const LARGE_PASTE_THRESHOLD = 32_000;
const MAX_PASTED_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_PASTED_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_PASTED_ATTACHMENTS = 4;

const readBlobAsBase64 = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.addEventListener("load", () => {
    const dataUrl = String(reader.result);
    const separator = dataUrl.indexOf(",");
    if (separator < 0) reject(new Error("无法编码附件"));
    else resolve(dataUrl.slice(separator + 1));
  });
  reader.addEventListener("error", () => reject(reader.error ?? new Error("无法读取附件")));
  reader.readAsDataURL(blob);
});

const pastedImageName = (file: File) => {
  if (file.name) return file.name;
  const extension = file.type === "image/jpeg"
    ? "jpg"
    : file.type === "image/webp"
      ? "webp"
      : file.type === "image/gif"
        ? "gif"
        : "png";
  return `pasted-image.${extension}`;
};

const pastedTextName = () => `pasted-text-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;

export function AiPane({ session, server, defaultConfig, hidden = false, onUpdate, onOpenSettings, onClose }: Props) {
  const [drafts, setDrafts] = useState<Record<string, AiComposerDraft>>({});
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [conversations, setConversations] = useState<AiConversation[]>(readAiConversations);
  const [activeConversationId, setActiveConversationId] = useState<string>();
  const [modelSelections, setModelSelections] = useState<AiModelSettings[]>([]);
  const config = useMemo(
    () => resolveAiConversationConfig(defaultConfig, modelSelections),
    [defaultConfig, modelSelections],
  );
  const draftKey = activeConversationId ?? NEW_CONVERSATION_DRAFT;
  const { input, attachments, pasteNotice } = drafts[draftKey] ?? EMPTY_DRAFT;
  // Each async upload keeps the draft key from the render that started it.
  const updateDraft = <K extends keyof AiComposerDraft>(field: K, value: SetStateAction<AiComposerDraft[K]>) => {
    setDrafts((current) => {
      const previous = current[draftKey] ?? EMPTY_DRAFT;
      return {
        ...current,
        [draftKey]: { ...previous, [field]: typeof value === "function" ? value(previous[field]) : value },
      };
    });
  };
  const setInput = (value: SetStateAction<string>) => updateDraft("input", value);
  const setAttachments = (value: SetStateAction<DraftAiAttachment[]>) => updateDraft("attachments", value);
  const setPasteNotice = (value: SetStateAction<string | undefined>) => updateDraft("pasteNotice", value);
  const updateRef = useRef(onUpdate);
  useLayoutEffect(() => { updateRef.current = onUpdate; }, [onUpdate]);
  const openRemotePath = useCallback((path: string) => {
    updateRef.current({ fileNavigation: { path: path.startsWith("/") ? path : joinRemotePath(session.cwd, path) } });
  }, [session.cwd]);
  const activeConversationIdRef = useRef<string>();
  const conversationsRef = useRef(conversations);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const historyControlRef = useRef<HTMLDivElement>(null);
  const historyTriggerRef = useRef<HTMLButtonElement>(null);
  const shouldStickToBottomRef = useRef(true);

  const replaceHistory = (next: AiConversation[]) => {
    const published = publishAiConversations(next);
    conversationsRef.current = published;
    setConversations(published);
  };

  const onModelSettingsChange = (patch: Partial<AiModelSettings>) => {
    const { selectedProviderId: providerId, model, reasoningEffort } = changeAiModelSettings(config, patch);
    const next = [
      { providerId, model, reasoningEffort },
      ...modelSelections.filter((item) => item.providerId !== providerId || item.model !== model),
    ];
    setModelSelections(next);
    // 新对话等发送第一条消息再保存，避免在历史里留下空对话。
    if (!activeConversationId) return;
    replaceHistory(conversationsRef.current.map((conversation) => conversation.id === activeConversationId
      ? { ...conversation, modelSelections: next, updatedAt: Math.max(Date.now(), conversation.updatedAt + 1) }
      : conversation));
  };

  const commitMessages = (next: AiMessage[], persist: boolean) => {
    setMessages(next);
    if (!persist || next.length === 0) return;
    const conversationId = activeConversationIdRef.current ?? uid("ai-conversation");
    if (!activeConversationIdRef.current) {
      activeConversationIdRef.current = conversationId;
      setActiveConversationId(conversationId);
    }
    replaceHistory(upsertAiConversation(
      conversationsRef.current,
      conversationId,
      server,
      next,
      modelSelections,
    ));
  };

  const approvalPolicy = session.approvalPolicy ?? "request";
  const permissionMode: AiPermissionMode = approvalPolicy;
  const agent = useAiAgent({
    config,
    server,
    messages,
    onMessagesChange: commitMessages,
    approvalPolicy,
  });
  const latestMessage = messages[messages.length - 1];
  const statusMessage = latestMessage?.role === "assistant" ? latestMessage : undefined;

  const focusComposer = () => window.requestAnimationFrame(() => {
    if (inputRef.current && !inputRef.current.disabled) inputRef.current.focus();
    else historyTriggerRef.current?.focus();
  });

  const contextLabel = useMemo(
    () => `${server.name} · ${session.cwd}`,
    [server.name, session.cwd],
  );
  const serverConversations = useMemo(
    () => conversations.filter((conversation) => conversation.serverId === server.id),
    [conversations, server.id],
  );

  useLayoutEffect(() => {
    const textarea = inputRef.current;
    if (hidden || !textarea || CSS.supports("field-sizing", "content")) return;
    // 旧版 WebView2 需要手动调整输入框高度。测量时固定外层高度，避免消息滚动跳动。
    const inputArea = textarea.parentElement;
    if (!inputArea) return;
    inputArea.style.minHeight = inputArea.offsetHeight + "px";
    textarea.style.height = "auto";
    textarea.style.height = textarea.scrollHeight + "px";
    inputArea.style.minHeight = "";
  }, [input, hidden, activeConversationId]);

  useEffect(() => {
    const syncHistory = (event: Event) => {
      const next = (event as CustomEvent<AiConversation[]>).detail ?? readAiConversations();
      conversationsRef.current = next;
      setConversations(next);
    };
    window.addEventListener(AI_HISTORY_UPDATED_EVENT, syncHistory);
    return () => {
      window.removeEventListener(AI_HISTORY_UPDATED_EVENT, syncHistory);
    };
  }, []);

  useEffect(() => {
    const refreshActive = () => {
      if (agent.running || !activeConversationIdRef.current) return;
      const active = readAiConversations().find(item => item.id === activeConversationIdRef.current);
      if (!active) {
        activeConversationIdRef.current = undefined;
        setActiveConversationId(undefined);
      }
      setMessages(active?.messages ?? []);
      setModelSelections(active?.modelSelections ?? []);
    };
    window.addEventListener(AI_HISTORY_APPLIED_EVENT, refreshActive);
    return () => window.removeEventListener(AI_HISTORY_APPLIED_EVENT, refreshActive);
  }, [agent.running]);

  useEffect(() => {
    if (!historyOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !historyControlRef.current?.contains(event.target)) {
        setHistoryOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setHistoryOpen(false);
      historyTriggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [historyOpen]);

  const insertPastedText = (textarea: HTMLTextAreaElement, text: string) => {
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    setInput((current) => `${current.slice(0, start)}${text}${current.slice(end)}`);
    window.requestAnimationFrame(() => {
      const caret = start + text.length;
      textarea.focus();
      textarea.setSelectionRange(caret, caret);
    });
  };

  const addPastedAttachments = async (files: File[], largeText?: string) => {
    const sources: PastedAttachmentSource[] = files
      .filter((file) => file.size <= MAX_PASTED_IMAGE_BYTES)
      .map((file) => ({
        kind: "image",
        name: pastedImageName(file),
        mimeType: file.type || "image/png",
        blob: file,
      }));
    let rejectedCount = files.length - sources.length;
    if (largeText) {
      const textBlob = new Blob([largeText], { type: "text/plain;charset=utf-8" });
      if (textBlob.size <= MAX_PASTED_ATTACHMENT_BYTES) {
        sources.push({
          kind: "text",
          name: pastedTextName(),
          mimeType: textBlob.type,
          blob: textBlob,
        });
      } else {
        rejectedCount += 1;
      }
    }
    const availableSlots = Math.max(0, MAX_PASTED_ATTACHMENTS - attachments.length);
    const selected = sources.slice(0, availableSlots);
    if (selected.length === 0) {
      setPasteNotice(availableSlots === 0
        ? `每条消息最多引用 ${MAX_PASTED_ATTACHMENTS} 个临时文件。`
        : "附件超过大小限制。");
      return;
    }
    const pending = selected.map((source): DraftAiAttachment => ({
      id: uid("pasted-attachment"),
      kind: source.kind,
      mimeType: source.mimeType,
      name: source.name,
      size: source.blob.size,
      status: "uploading",
    }));
    setAttachments((current) => [...current, ...pending]);
    setPasteNotice(`正在上传 ${pending.length} 个附件到服务器临时目录…`);
    const results = await Promise.all(pending.map(async (attachment, index) => {
      try {
        if (!isTauri()) throw new Error("仅桌面应用可上传到 SSH 服务器");
        const contentBase64 = await readBlobAsBase64(selected[index].blob);
        const uploaded = await invoke<AiUploadedAttachment>("upload_ai_attachment", {
          server,
          attachmentId: attachment.id,
          name: attachment.name,
          contentBase64,
        });
        setAttachments((current) => current.map((item) => item.id === attachment.id
          ? {
              ...item,
              remotePath: uploaded.remotePath,
              previewUrl: item.kind === "image" ? `data:${item.mimeType};base64,${contentBase64}` : undefined,
              size: uploaded.size,
              status: "ready",
              error: undefined,
            }
          : item));
        return true;
      } catch (reason) {
        setAttachments((current) => current.map((item) => item.id === attachment.id
          ? { ...item, status: "failed", error: String(reason) }
          : item));
        return false;
      }
    }));
    const uploadedCount = results.filter(Boolean).length;
    const skippedCount = rejectedCount + sources.length - selected.length;
    setPasteNotice(uploadedCount
      ? `已上传 ${uploadedCount} 个临时文件${skippedCount ? `；${skippedCount} 个未添加` : ""}。`
      : "附件上传失败。");
  };

  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const clipboard = event.clipboardData;
    const imageFiles = Array.from(clipboard.items)
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => Boolean(file));
    const text = clipboard.getData("text/plain");
    if (imageFiles.length === 0 && text.length < LARGE_PASTE_THRESHOLD) return;
    event.preventDefault();
    const largeText = text.length >= LARGE_PASTE_THRESHOLD ? text : undefined;
    if (text && !largeText) insertPastedText(event.currentTarget, text);
    void addPastedAttachments(imageFiles, largeText);
  };

  const activateConversation = (conversation?: AiConversation) => {
    agent.clearQueue();
    if (agent.running) void agent.cancel();
    activeConversationIdRef.current = conversation?.id;
    setActiveConversationId(conversation?.id);
    setModelSelections(conversation?.modelSelections ?? []);
    shouldStickToBottomRef.current = true;
    setMessages(conversation?.messages ?? []);
  };

  const startNewConversation = () => {
    activateConversation();
    setHistoryOpen(false);
    focusComposer();
  };

  const selectConversation = (conversation: AiConversation) => {
    setHistoryOpen(false);
    if (activeConversationIdRef.current !== conversation.id) activateConversation(conversation);
    focusComposer();
  };

  const deleteConversation = (conversationId: string) => {
    replaceHistory(conversationsRef.current.filter(
      (conversation) => conversation.id !== conversationId,
    ));
    setDrafts((current) => {
      const next = { ...current };
      delete next[conversationId];
      return next;
    });
    if (activeConversationIdRef.current === conversationId) activateConversation();
    window.requestAnimationFrame(() => {
      const next = historyControlRef.current?.querySelector<HTMLButtonElement>(".ai-history-select");
      (next ?? historyTriggerRef.current)?.focus();
    });
  };

  const editFailedRequest = (messageId: string) => {
    if (agent.running || input.trim() || attachments.length) return;
    agent.cancelRetry();
    const index = messages.findIndex((message) => message.id === messageId);
    const request = messages.slice(0, index).reverse().find((message) => message.role === "user");
    if (!request) return;
    setInput(request.content);
    setAttachments((request.attachments ?? []).map((attachment) => ({ ...attachment, status: "ready" })));
    setPasteNotice("请核对任务中已完成的操作，再重新发送。");
    focusComposer();
  };

  const send = (starter?: string) => {
    if (attachments.some((attachment) => attachment.status !== "ready")) return;
    const content = (starter ?? input).trim();
    const readyAttachments = attachments
      .filter((attachment): attachment is DraftAiAttachment & { remotePath: string } =>
        attachment.status === "ready" && Boolean(attachment.remotePath))
      .map(({ id, kind, remotePath, mimeType, name, size }) => ({
        id,
        kind,
        remotePath,
        mimeType,
        name,
        size,
      }));
    if (!content && readyAttachments.length === 0) return;
    shouldStickToBottomRef.current = true;
    setInput("");
    setAttachments([]);
    setPasteNotice(undefined);
    agent.submit({ content, attachments: readyAttachments, allowTools: true }, "queue");
    inputRef.current?.focus();
  };
  const hasDraft = Boolean(input.trim() || attachments.length);
  const sendLabel = agent.running || agent.pendingMessages.length ? "加入队列" : "发送";
  const isEmpty = messages.length === 0;

  return (
    <aside id={`ai-pane-${session.id}`} className="ai-pane" hidden={hidden} aria-label="AI 助手">
      <header className="ai-header">
        <div className="pane-title">
          <span className="ai-header-mark"><Sparkles size={15} aria-hidden="true" /></span>
          <div className="ai-header-copy">
            <span>AI 助手</span>
            <span className="ai-context" title={contextLabel}>
              <span>{server.name}</span>
              <ChevronRight size={10} aria-hidden="true" />
              <code>{session.cwd}</code>
            </span>
          </div>
        </div>
        <button className="icon-button quiet" title="新建会话" aria-label="新建会话" onClick={startNewConversation}>
          <MessageSquarePlus size={14} />
        </button>
        <div className="ai-history-control" ref={historyControlRef}>
          <button
            ref={historyTriggerRef}
            className={`icon-button quiet ${historyOpen ? "active" : ""}`}
            title="历史会话"
            aria-label="历史会话"
            aria-haspopup="dialog"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((open) => !open)}
          >
            <History size={14} />
          </button>
          {historyOpen && (
            <AiHistoryPopover
              conversations={serverConversations}
              activeConversationId={activeConversationId}
              onSelect={selectConversation}
              onDelete={deleteConversation}
            />
          )}
        </div>
        <button className="icon-button quiet" title="助手设置" aria-label="助手设置" onClick={() => { agent.cancelRetry(); onOpenSettings(); }}>
          <Settings2 size={14} />
        </button>
        <button
          className="icon-button quiet"
          title="关闭助手"
          aria-label="关闭助手"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </header>

      {isEmpty ? (
        <div className="ai-messages empty">
          <div className="ai-welcome">
            <div className="ai-mark"><Sparkles size={23} aria-hidden="true" /></div>
            <h3>有什么可以帮你？</h3>
            <p>询问当前服务器的状态，或描述要完成的任务。</p>
            <div className="starter-list">
              {STARTERS.map(({ label, Icon }) => (
                <button key={label} type="button" onClick={() => send(label)}>
                  <Icon size={15} aria-hidden="true" />
                  <span>{label}</span>
                  <ChevronRight size={13} aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <AiMessageList
          key={messages[0].id}
          messages={messages}
          server={server}
          agent={agent}
          hidden={hidden}
          hasDraft={hasDraft}
          approvalPolicy={approvalPolicy}
          stickToBottom={shouldStickToBottomRef}
          onOpenRemotePath={openRemotePath}
          onOpenSettings={onOpenSettings}
          editFailedRequest={editFailedRequest}
        />
      )}

      <div className="ai-composer-wrap">
        <AiRunStatus
          message={statusMessage}
          running={agent.running && agent.activeMessageId === statusMessage?.id}
          stopping={agent.stopping}
          compressing={agent.compressing}
          resolvingApprovalId={agent.resolvingApprovalId}
          hidden={hidden}
        />
        {agent.pendingMessages.length > 0 && (
          <section className="ai-pending-queue" aria-label="待发送消息队列">
            <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
              {agent.queuePaused ? "队列已暂停" : "待发送"} · {agent.pendingMessages.length}
            </span>
            {agent.queuePaused && !agent.running && (
              <header>
                <span>队列已暂停 · {agent.pendingMessages.length}</span>
                <button type="button" onClick={agent.resumeQueue}><Play size={12} aria-hidden="true" />继续队列</button>
              </header>
            )}
            <ol>
              {agent.pendingMessages.map((pending) => (
                <AiPendingMessage key={pending.id} message={pending} stopping={agent.stopping}
                  onEdit={agent.beginPendingEdit} onSave={agent.savePendingEdit} onCancel={agent.cancelPendingEdit}
                  onGuide={agent.steerPending} onRemove={agent.removePending} onFocusComposer={focusComposer} />
              ))}
            </ol>
          </section>
        )}
        <div className="ai-composer">
          {attachments.length > 0 && (
            <div className="composer-attachments" aria-label="待发送的服务器临时文件引用">
              {attachments.map((attachment) => (
                <div
                  className={`attachment-reference ${attachment.status}`}
                  key={attachment.id}
                  title={attachment.error || attachment.remotePath}
                >
                  <span className="composer-attachment-preview">
                    {attachment.previewUrl && (
                      <img src={attachment.previewUrl} alt="" onError={({ currentTarget }) => { currentTarget.hidden = true; }} />
                    )}
                    {attachment.kind === "image"
                      ? <ImageIcon size={18} aria-hidden="true" />
                      : <FileText size={18} aria-hidden="true" />}
                  </span>
                  <span className="attachment-reference-copy">
                    <strong>{attachment.name}</strong>
                    <code>
                      {attachment.status === "ready"
                        ? attachment.remotePath
                        : attachment.status === "uploading"
                          ? "正在上传到服务器临时目录…"
                          : "上传失败"}
                    </code>
                  </span>
                  <small>{formatBytes(attachment.size)}</small>
                  <button
                    type="button"
                    title={`移除 ${attachment.name}`}
                    aria-label={`移除 ${attachment.name}`}
                    onClick={() => {
                      setAttachments((current) => current.filter((item) => item.id !== attachment.id));
                      setPasteNotice(undefined);
                      inputRef.current?.focus();
                    }}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <label className="composer-input">
            <textarea
              ref={inputRef}
              rows={1}
              value={input}
              aria-label="给 AI 助手发送消息"
              aria-describedby={`ai-composer-hint-${session.id}`}
              onChange={(event) => {
                setInput(event.target.value);
                setPasteNotice(undefined);
              }}
              onPaste={handlePaste}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                  event.preventDefault();
                  send();
                }
              }}
              placeholder={agent.running ? "输入下一条消息，发送后排队" : "有问题，尽管问"}
            />
          </label>
          <div className="composer-footer">
            <input
              className="sr-only"
              type="file"
              ref={attachmentInputRef}
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              tabIndex={-1}
              aria-label="选择图片附件"
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? []).filter((file) => file.type.startsWith("image/"));
                if (files.length) void addPastedAttachments(files);
                event.currentTarget.value = "";
                inputRef.current?.focus();
              }}
            />
            <div className="composer-leading-actions">
              <button
                className="composer-add-button"
                type="button"
                title="添加图片"
                aria-label="添加图片"
                disabled={attachments.length >= MAX_PASTED_ATTACHMENTS}
                onClick={() => attachmentInputRef.current?.click()}
              >
                <Plus size={22} aria-hidden="true" />
              </button>
              <label className="approval-policy-control" data-policy={permissionMode} title={PERMISSION_META[permissionMode].description}>
                {permissionMode === "full-access"
                  ? <ShieldAlert size={16} aria-hidden="true" />
                  : <ShieldCheck size={16} aria-hidden="true" />}
                <select
                  aria-label="助手权限"
                  value={permissionMode}
                  disabled={agent.running}
                  onChange={(event) => onUpdate({ approvalPolicy: event.target.value as AiPermissionMode })}
                >
                  {Object.entries(PERMISSION_META).map(([mode, { label, description }]) => {
                    const needsReviewer = mode === "reviewer" && !config.reviewerModel.trim();
                    return (
                      <option
                        key={mode}
                        value={mode}
                        disabled={needsReviewer}
                        data-description={needsReviewer ? "请先在助手设置中选择审核模型" : description}
                      >
                        {label}
                      </option>
                    );
                  })}
                </select>
                <ChevronDown size={13} aria-hidden="true" />
              </label>
            </div>
            <AiModelControls config={config} disabled={false} onChange={onModelSettingsChange} />
            <div className="composer-send-actions">
              {agent.running && (
                <button
                  type="button"
                  className="send-button stop"
                  title={agent.stopping ? "正在停止助手" : "停止助手并暂停队列"}
                  aria-label="停止助手"
                  disabled={agent.stopping}
                  onClick={() => void agent.cancel()}
                >
                  <Square size={14} fill="currentColor" aria-hidden="true" />
                </button>
              )}
              {(!agent.running || hasDraft) && (
                <button
                  type="button"
                  className="send-button"
                  title={sendLabel}
                  aria-label={sendLabel}
                  disabled={!hasDraft || attachments.some((attachment) => attachment.status !== "ready")}
                  onClick={() => send()}
                >
                  <ArrowUp size={21} strokeWidth={2.5} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>
        {pasteNotice && <p className="composer-notice" role="status">{pasteNotice}</p>}
        <div className="composer-meta">
          <p className="sr-only" id={`ai-composer-hint-${session.id}`}>Enter {agent.running ? "排队" : "发送"} · Shift + Enter 换行</p>
          <AiConversationStats messages={messages} contextWindow={config.contextWindow} running={agent.running} hidden={hidden}
            compressionThreshold={config.autoCompressContext ? config.contextCompressionThreshold : undefined} />
        </div>
      </div>
    </aside>
  );
}
