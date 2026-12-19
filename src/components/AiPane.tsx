import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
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
  BrainCircuit,
  Check,
  ChevronDown,
  ChevronRight,
  CircleGauge,
  CircleStop,
  Copy,
  FileText,
  History,
  ImageIcon,
  MessageSquarePlus,
  Play,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Settings2,
  Sparkles,
  Square,
  TerminalSquare,
  X,
} from "lucide-react";
import {
  AI_HISTORY_UPDATED_EVENT,
  publishAiConversations,
  readAiConversations,
  upsertAiConversation,
  type AiConversation,
} from "../aiHistory";
import { useAiAgent } from "../ai/useAiAgent";
import { formatBytes, isTauri, uid } from "../lib";
import { changeAiModelSettings, resolveAiConversationConfig } from "../types";
import type {
  AiActionStatus,
  AiApprovalPolicy,
  AiConfig,
  AiImageAttachment,
  AiMessage,
  AiMessageType,
  AiModelSettings,
  AiReasoning,
  AiTextSegment,
  AiToolResult,
  ServerProfile,
  SessionState,
} from "../types";
import { AiHistoryPopover } from "./AiHistoryPopover";
import { AiConversationStats } from "./AiConversationStats";
import { AiModelControls } from "./AiModelControls";
import { AiPendingMessage } from "./AiPendingMessage";
import { AiRunStatus } from "./AiRunStatus";

const MarkdownMessage = lazy(() => import("./MarkdownMessage").then((module) => ({
  default: module.MarkdownMessage,
})));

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

type AiTimelineItem =
  | { kind: "text"; segment: AiTextSegment; index: number; sequence: number }
  | { kind: "reasoning"; reasoning: AiReasoning; index: number; sequence: number }
  | { kind: "tool"; toolCall: AiToolResult; index: number; sequence: number };

const STARTERS = ["检查磁盘与内存使用", "查看最近的错误日志", "分析当前目录的部署结构"];
const TOOL_LABELS: Record<string, string> = {
  exec_command: "命令执行",
};
const ACTION_STATUS_LABELS: Record<AiActionStatus, string> = {
  started: "开始",
  running: "执行中",
  completed: "已完成",
  error: "错误",
  rejected: "已拒绝",
  cancelled: "已停止",
};
const MESSAGE_TYPE_LABELS: Record<AiMessageType, string> = {
  text: "文本",
  tool: "工具",
  approval: "审批",
  error: "错误消息",
};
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

const formatActionTime = (timestamp: number) => {
  const value = new Date(timestamp);
  return `${value.toLocaleTimeString("zh-CN", { hour12: false })}.${String(value.getMilliseconds()).padStart(3, "0")}`;
};

const formatActionDuration = (startedAt: number, completedAt?: number) => {
  if (!completedAt) return undefined;
  const duration = Math.max(0, completedAt - startedAt);
  return duration < 1_000
    ? `${duration}ms`
    : `${(duration / 1_000).toFixed(duration < 10_000 ? 2 : 1)}s`;
};

const shortActionId = (id: string) => id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-6)}` : id;

const timelineForMessage = (message: AiMessage): AiTimelineItem[] => [
  ...(message.textSegments ?? []).map((segment, index): AiTimelineItem => ({
    kind: "text",
    segment,
    index,
    sequence: segment.sequence,
  })),
  ...(message.reasonings ?? []).map((reasoning, index): AiTimelineItem => ({
    kind: "reasoning",
    reasoning,
    index,
    sequence: reasoning.sequence,
  })),
  ...(message.toolCalls ?? []).map((toolCall, index): AiTimelineItem => ({
    kind: "tool",
    toolCall,
    index,
    sequence: toolCall.sequence,
  })),
].sort((left, right) => left.sequence - right.sequence || left.index - right.index);

function CopyAction({ text, label, className }: { text: string; label: string; className: string }) {
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<number>();

  useEffect(() => () => {
    if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }
    setCopied(true);
    if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
    resetTimerRef.current = window.setTimeout(() => setCopied(false), 1_200);
  };

  return (
    <button
      className={`copy-action ${className}`}
      type="button"
      title={copied ? "已复制" : label}
      aria-label={copied ? "已复制" : label}
      onClick={() => void copy()}
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
    </button>
  );
}

function ToolCallCard({ toolCall, onStop }: { toolCall: AiToolResult; onStop?: () => void }) {
  const running = toolCall.status === "started" || toolCall.status === "running";
  const [expanded, setExpanded] = useState(running);
  const contentId = useId();
  const failed = toolCall.status === "error";
  const stopped = toolCall.status === "rejected" || toolCall.status === "cancelled";
  const duration = formatActionDuration(toolCall.startedAt, toolCall.completedAt);

  useEffect(() => {
    setExpanded(running);
  }, [running]);

  return (
    <div className={`tool-call ${expanded ? "expanded" : "collapsed"} status-${toolCall.status}`}>
      <div className="tool-call-header">
        <button
          className="tool-call-toggle"
          type="button"
          aria-label={expanded ? "折叠工具执行区域" : "展开工具执行区域"}
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <TerminalSquare size={12} />
          <span className="tool-call-name">{TOOL_LABELS[toolCall.tool] ?? toolCall.tool}</span>
          {toolCall.status === "started"
            ? <Play className="tool-call-status started" size={12} />
            : running
              ? <CircleGauge className="tool-call-status running" size={12} />
              : failed || stopped
                ? <X className="tool-call-status failed" size={12} />
                : <Check className="tool-call-status" size={12} />}
          <span className={`tool-call-status-label ${toolCall.status}`}>
            {ACTION_STATUS_LABELS[toolCall.status]}
          </span>
        </button>
        {onStop && (
          <button
            className="copy-action tool-call-stop"
            type="button"
            title="停止命令"
            aria-label="停止命令"
            onClick={onStop}
          >
            <CircleStop size={12} />
          </button>
        )}
        <CopyAction className="tool-call-copy" label="复制命令" text={toolCall.command} />
      </div>
      <div className="tool-call-body" id={contentId} aria-hidden={!expanded}>
        <div className="tool-call-content">
          <div className="tool-call-metadata">
            <code title={toolCall.id}>ID {shortActionId(toolCall.id)}</code>
            <time dateTime={new Date(toolCall.startedAt).toISOString()}>
              {formatActionTime(toolCall.startedAt)}
            </time>
            {duration && <span>{duration}</span>}
          </div>
          <code>$ {toolCall.command}</code>
          {toolCall.output
            ? <pre>{toolCall.output}</pre>
            : running
              ? <pre>助手正在执行…</pre>
              : stopped
                ? <pre>{toolCall.status === "cancelled" ? "命令已停止，助手将继续处理" : "工具调用已拒绝"}</pre>
                : failed
                  ? <pre>工具执行失败</pre>
                  : null}
        </div>
      </div>
    </div>
  );
}

export function AiPane({ session, server, defaultConfig, hidden = false, onUpdate, onOpenSettings, onClose }: Props) {
  const [drafts, setDrafts] = useState<Record<string, AiComposerDraft>>({});
  const [thinkingOpen, setThinkingOpen] = useState<Record<string, boolean>>({});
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
  const activeConversationIdRef = useRef<string>();
  const conversationsRef = useRef(conversations);
  const messagesRef = useRef(session.aiMessages);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const historyControlRef = useRef<HTMLDivElement>(null);
  const historyTriggerRef = useRef<HTMLButtonElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const shouldStickToBottomRef = useRef(true);
  messagesRef.current = session.aiMessages;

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
      ? { ...conversation, modelSelections: next, updatedAt: Date.now() }
      : conversation));
  };

  const commitMessages = (next: AiMessage[], persist: boolean) => {
    messagesRef.current = next;
    onUpdate({ aiMessages: next });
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
    messages: session.aiMessages,
    onMessagesChange: commitMessages,
    approvalPolicy,
  });
  const latestMessage = session.aiMessages[session.aiMessages.length - 1];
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

  const followLatestMessage = useCallback(() => {
    const container = messagesContainerRef.current;
    if (!container || !shouldStickToBottomRef.current) return;
    container.scrollTop = container.scrollHeight;
  }, []);

  useLayoutEffect(followLatestMessage, [followLatestMessage, session.aiMessages, hidden]);

  useLayoutEffect(() => {
    // 输入框变高时，跟随最新消息。用户已向上翻看时保留阅读位置。
    const container = messagesContainerRef.current;
    if (!container || hidden) return;
    const observer = new ResizeObserver(followLatestMessage);
    observer.observe(container);
    return () => observer.disconnect();
  }, [followLatestMessage, hidden]);

  useLayoutEffect(() => {
    const textarea = inputRef.current;
    // 旧版 WebView2 需要手动按内容调整输入框高度。
    if (!textarea || CSS.supports("field-sizing", "content")) return;
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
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
    setThinkingOpen({});
    shouldStickToBottomRef.current = true;
    messagesRef.current = conversation?.messages ?? [];
    onUpdate({ aiMessages: messagesRef.current });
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
    const index = session.aiMessages.findIndex((message) => message.id === messageId);
    const request = session.aiMessages.slice(0, index).reverse().find((message) => message.role === "user");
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

  return (
    <aside id={`ai-pane-${session.id}`} className="ai-pane" hidden={hidden} aria-label="AI 助手">
      <div className="ai-header">
        <div className="pane-title">
          <Sparkles size={14} />
          <span>AI 助手</span>
        </div>
        <span className="header-spacer" />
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
      </div>
      <div className="ai-context">
        <span className="environment-dot" />
        <span>{contextLabel}</span>
      </div>
      <AiRunStatus
        message={statusMessage}
        running={agent.running && agent.activeMessageId === statusMessage?.id}
        stopping={agent.stopping}
        resolvingApprovalId={agent.resolvingApprovalId}
        hidden={hidden}
      />

      <div
        className="ai-messages"
        ref={messagesContainerRef}
        onScroll={({ currentTarget }) => {
          const distanceFromBottom = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight;
          shouldStickToBottomRef.current = distanceFromBottom <= 24;
        }}
      >
        {session.aiMessages.length === 0 && (
          <div className="ai-welcome">
            <div className="ai-mark"><Sparkles size={24} /></div>
            <h3>有什么可以帮你？</h3>
            <p>一起排查问题，或完成服务器上的任务。</p>
            <div className="starter-list">
              {STARTERS.map((starter) => (
                <button key={starter} onClick={() => void send(starter)}>
                  <span>{starter}</span>
                  <ChevronRight size={13} />
                </button>
              ))}
            </div>
          </div>
        )}
        {session.aiMessages.map((message) => {
          const timeline = timelineForMessage(message);
          const hasTextTimeline = Boolean(message.textSegments?.length);
          const isStreaming = agent.running && agent.activeMessageId === message.id;
          const approvalResolving = agent.resolvingApprovalId === message.approval?.id;
          return (
            <article
              className={`ai-message ${message.role} status-${message.status} ${isStreaming ? "streaming" : ""}`}
              data-message-type={message.messageType}
              key={message.id}
            >
              <div className="message-meta" title={`${MESSAGE_TYPE_LABELS[message.messageType]} · ${formatActionTime(message.updatedAt)}`}>
                {message.role === "assistant" && <span className="message-avatar"><Sparkles size={13} aria-hidden="true" /></span>}
                <span className="message-author">{message.role === "user" ? "你" : "sshStar"}</span>
                {message.status !== "completed" && <span className={`message-status ${message.status}`}>
                  {ACTION_STATUS_LABELS[message.status]}
                </span>}
                {message.content.trim() && (
                  <CopyAction className="message-copy-button" label="复制消息" text={message.content} />
                )}
              </div>
              {message.attachments?.length ? (
                <div className="message-attachments" aria-label="服务器临时文件引用">
                  {message.attachments.map((attachment) => (
                    <div className="attachment-reference ready" key={attachment.id} title={attachment.remotePath}>
                      {attachment.kind === "image"
                        ? <ImageIcon size={13} aria-hidden="true" />
                        : <FileText size={13} aria-hidden="true" />}
                      <span className="attachment-reference-copy">
                        <strong>{attachment.name}</strong>
                        <code>{attachment.remotePath}</code>
                      </span>
                      <small>{formatBytes(attachment.size)}</small>
                    </div>
                  ))}
                </div>
              ) : null}
              {timeline.map((item) => {
                if (item.kind === "text") {
                  return (
                    <div className="message-text-segment" key={item.segment.id}>
                      <Suspense fallback={<div className="message-copy plain-text">{item.segment.content}</div>}>
                        <MarkdownMessage content={item.segment.content} />
                      </Suspense>
                    </div>
                  );
                }
                if (item.kind === "reasoning") {
                  return (
                    <div className="reasoning-block" key={item.reasoning.id}>
                      <button
                        aria-controls={`${item.reasoning.id}-content`}
                        aria-expanded={Boolean(thinkingOpen[item.reasoning.id])}
                        onClick={() => setThinkingOpen((current) => ({
                          ...current,
                          [item.reasoning.id]: !current[item.reasoning.id],
                        }))}
                      >
                        <BrainCircuit size={13} />
                        <span>{(message.reasonings?.length ?? 0) > 1 ? `推理 ${item.index + 1}` : "推理"}</span>
                        <code title={item.reasoning.id}>{shortActionId(item.reasoning.id)}</code>
                        {thinkingOpen[item.reasoning.id]
                          ? <ChevronDown size={12} />
                          : <ChevronRight size={12} />}
                      </button>
                      {thinkingOpen[item.reasoning.id] && (
                        <p id={`${item.reasoning.id}-content`}>{item.reasoning.content}</p>
                      )}
                    </div>
                  );
                }
                return (
                  <ToolCallCard
                    toolCall={item.toolCall}
                    key={item.toolCall.id}
                    onStop={isStreaming && (item.toolCall.status === "started" || item.toolCall.status === "running")
                      ? () => void agent.cancelCommand()
                      : undefined}
                  />
                );
              })}
              {message.role === "assistant"
                && !message.content
                && timeline.length === 0
                && message.approvalState !== "pending"
                && (message.status === "started" || message.status === "running") && (
                  <div className="thinking-progress">
                    <span className="thinking-pulse" />
                    <span>助手正在规划下一步</span>
                  </div>
                )}
              {message.approval && message.approvalState === "pending" && (
                <div className="approval-call">
                  <div className="approval-call-heading">
                    <ShieldAlert size={14} />
                    <span>助手请求执行</span>
                    <small>{approvalResolving
                      ? approvalPolicy === "reviewer" ? "审核模型评估中" : "正在自动放行"
                      : message.approvalNote ? "需要人工处理" : "等待人工审批"}</small>
                    <CopyAction
                      className="approval-command-copy"
                      label="复制命令"
                      text={message.approval.command}
                    />
                  </div>
                  <code>$ {message.approval.command}</code>
                  <p>{message.approval.reason}</p>
                  {message.approvalNote && <p className="approval-call-note">{message.approvalNote}</p>}
                  {!approvalResolving && <div className="approval-call-actions">
                    <button
                      className="approval-confirm"
                      disabled={agent.resolvingApprovalId === message.approval.id}
                      onClick={() => void agent.resolveApproval(message.id, "approve")}
                    >
                      <Check size={12} />
                      {agent.resolvingApprovalId === message.approval.id ? "提交中…" : "批准并继续"}
                    </button>
                    <button
                      className="approval-reject"
                      disabled={agent.resolvingApprovalId === message.approval.id}
                      onClick={() => void agent.resolveApproval(message.id, "reject")}
                    >
                      <X size={12} />
                      拒绝
                    </button>
                  </div>}
                </div>
              )}
              {message.approvalState === "approved" && (
                <div className="approval-dismissed"><Check size={12} />{message.approvalNote || "已批准，助手正在继续"}</div>
              )}
              {message.approvalState === "rejected" && (
                <div className="approval-dismissed"><X size={12} />{message.approvalNote || "已拒绝该工具调用"}</div>
              )}
              {message.role === "assistant"
                ? !hasTextTimeline && (
                  <Suspense fallback={<div className="message-copy plain-text">{message.content}</div>}>
                    <MarkdownMessage content={message.content} />
                  </Suspense>
                )
                : <div className="message-copy plain-text">{message.content}</div>}
              {message.role === "assistant" && message.status === "error" && (
                <div className="ai-error-feedback" role="alert">
                  <strong>请求失败</strong>
                  <p>{message.error ?? "上次请求未完成，请检查模型配置或稍后重新发送。"}</p>
                  {agent.retry?.messageId === message.id && <p className="ai-retry-countdown">
                    {agent.retry.seconds} 秒后自动重试
                  </p>}
                  <div className="ai-error-actions">
                    {agent.retry?.messageId === message.id && <button type="button" onClick={agent.cancelRetry}>取消自动重试</button>}
                    <button
                      type="button"
                      disabled={agent.running || Boolean(input.trim()) || attachments.length > 0}
                      title={input.trim() || attachments.length ? "请先处理输入框中已有的草稿" : "恢复原请求，编辑并核对后再发送"}
                      onClick={() => editFailedRequest(message.id)}
                    >重新编辑请求</button>
                    <button type="button" onClick={() => { agent.cancelRetry(); onOpenSettings(); }}>检查助手设置</button>
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </div>

      <div className="ai-composer-wrap">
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
          <AiConversationStats messages={session.aiMessages} contextWindow={config.contextWindow} running={agent.running} hidden={hidden} />
        </div>
      </div>
    </aside>
  );
}
