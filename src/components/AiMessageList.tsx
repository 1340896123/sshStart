import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { observeElementRect, useVirtualizer } from "@tanstack/react-virtual";
import {
  BrainCircuit,
  Check,
  ChevronDown,
  ChevronRight,
  CircleGauge,
  CircleStop,
  Copy,
  FileText,
  ImageIcon,
  Play,
  ShieldAlert,
  Sparkles,
  TerminalSquare,
  X,
} from "lucide-react";
import type { useAiAgent } from "../ai/useAiAgent";
import { formatBytes } from "../lib";
import type {
  AiActionStatus,
  AiApprovalPolicy,
  AiMessage,
  AiMessageType,
  AiReasoning,
  AiTextSegment,
  AiToolResult,
  ServerProfile,
} from "../types";

const MarkdownMessage = lazy(() => import("./MarkdownMessage").then((module) => ({
  default: module.MarkdownMessage,
})));

interface Props {
  messages: AiMessage[];
  server: ServerProfile;
  agent: Pick<ReturnType<typeof useAiAgent>, "running" | "activeMessageId" | "cancelCommand" | "retry" | "cancelRetry" | "resolvingApprovalId" | "resolveApproval">;
  hidden: boolean;
  hasDraft: boolean;
  approvalPolicy: AiApprovalPolicy;
  stickToBottom: MutableRefObject<boolean>;
  onOpenRemotePath: (path: string) => void;
  onOpenSettings: () => void;
  editFailedRequest: (id: string) => void;
}

type AiTimelineItem =
  | { kind: "text"; segment: AiTextSegment; index: number; sequence: number }
  | { kind: "reasoning"; reasoning: AiReasoning; index: number; sequence: number }
  | { kind: "tool"; toolCall: AiToolResult; index: number; sequence: number };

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

const actionTime = new Intl.DateTimeFormat("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
const formatActionTime = (timestamp: number) => {
  const value = new Date(timestamp);
  return `${actionTime.format(value)}.${String(value.getMilliseconds()).padStart(3, "0")}`;
};

const formatActionDuration = (startedAt: number, completedAt?: number) => {
  if (!completedAt) return undefined;
  const duration = Math.max(0, completedAt - startedAt);
  return duration < 1_000
    ? `${duration}ms`
    : `${(duration / 1_000).toFixed(duration < 10_000 ? 2 : 1)}s`;
};

const shortActionId = (id: string) => id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-6)}` : id;

const timelines = new WeakMap<AiMessage, AiTimelineItem[]>();

// Messages and their segments are immutable. Only assemble visible timelines.
function timelineForMessage(message: AiMessage): AiTimelineItem[] {
  const cached = timelines.get(message);
  if (cached) return cached;
  const timeline = [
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
  timelines.set(message, timeline);
  return timeline;
}

// Avoid parsing an ever-growing, unfinished Markdown document on each update.
const STREAM_MARKDOWN_LIMIT = 4_096;
const MessageText = memo(function MessageText({ content, streaming, server, onOpenRemotePath }: {
  content: string;
  streaming: boolean;
} & Pick<Props, "server" | "onOpenRemotePath">) {
  const plain = <div className="message-copy plain-text">{content}</div>;
  if (streaming && content.length > STREAM_MARKDOWN_LIMIT) return plain;
  return (
    <Suspense fallback={plain}>
      <MarkdownMessage content={content} server={server} onOpenRemotePath={onOpenRemotePath} />
    </Suspense>
  );
});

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

const ToolCallCard = memo(function ToolCallCard({ toolCall, expanded, toggleKey, onToggle, onStop }: {
  toolCall: AiToolResult;
  expanded: boolean;
  toggleKey: string;
  onToggle: (key: string) => void;
  onStop?: () => void;
}) {
  const running = toolCall.status === "started" || toolCall.status === "running";
  const contentId = useId();
  const failed = toolCall.status === "error";
  const stopped = toolCall.status === "rejected" || toolCall.status === "cancelled";
  const duration = expanded && formatActionDuration(toolCall.startedAt, toolCall.completedAt);

  return (
    <div className={`tool-call ${expanded ? "expanded" : "collapsed"} status-${toolCall.status}`}>
      <div className="tool-call-header">
        <button
          className="tool-call-toggle"
          type="button"
          aria-label={expanded ? "折叠工具执行区域" : "展开工具执行区域"}
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => onToggle(toggleKey)}
        >
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <TerminalSquare size={12} />
          <span className="tool-call-name">{TOOL_LABELS[toolCall.tool] ?? toolCall.tool}</span>
          {!expanded && toolCall.command && <code className="tool-call-preview" title={toolCall.command}>{toolCall.command.slice(0, 240)}</code>}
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
        {expanded && <div className="tool-call-content">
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
        </div>}
      </div>
    </div>
  );
});

// A single assistant turn can contain hundreds of commands. Split its timeline
// into small, independently measured rows, keeping the header and actions once.
const ITEMS_PER_ROW = 4;
const BOTTOM_THRESHOLD = 24;

function messageRows(messages: AiMessage[]) {
  const rows: { message: AiMessage; start: number }[] = [];
  for (const message of messages) {
    const count = (message.textSegments?.length ?? 0) + (message.reasonings?.length ?? 0) + (message.toolCalls?.length ?? 0);
    for (let start = 0; start < Math.max(1, count); start += ITEMS_PER_ROW) {
      rows.push({ message, start });
    }
  }
  return rows;
}

export function AiMessageList({
  messages, server, agent, hidden, hasDraft, approvalPolicy, stickToBottom,
  onOpenRemotePath, onOpenSettings, editFailedRequest,
}: Props) {
  const container = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => messageRows(messages), [messages]);
  // Keep user choices when a row scrolls out of the rendered range.
  const [toggles, setToggles] = useState(() => new Set<string>());
  const toggle = useCallback((key: string) => {
    setToggles((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  // Within a conversation only the final turn grows. Index keys therefore
  // remain stable across token updates. Switching conversations remounts us.
  const list = useVirtualizer({
    count: rows.length,
    getScrollElement: () => hidden ? null : container.current,
    observeElementRect: (instance, report) => observeElementRect(instance, (rect) => {
      // A growing draft or queue shrinks the viewport without moving any row.
      const oldHeight = instance.scrollRect?.height;
      report(rect);
      if (oldHeight && rect.height && rect.height !== oldHeight && stickToBottom.current) {
        instance.scrollToEnd();
      }
    }),
    estimateSize: (index) => rows[index].message.role === "user" ? 80 : 220,
    overscan: 2,
    paddingStart: 22,
    paddingEnd: 24,
    anchorTo: "end",
    scrollEndThreshold: BOTTOM_THRESHOLD,
  });

  useLayoutEffect(() => {
    if (!hidden && stickToBottom.current) list.scrollToEnd();
  }, [list, hidden, rows.length, stickToBottom]);

  return (
    <div className="ai-messages" ref={container} onScroll={({ currentTarget }) => {
      // React may receive the event before the virtualizer updates its offset.
      if (hidden) return;
      const { scrollHeight, scrollTop, clientHeight } = currentTarget;
      stickToBottom.current = scrollHeight - scrollTop - clientHeight <= BOTTOM_THRESHOLD;
    }}>
      <div className="ai-message-list" style={{ height: list.getTotalSize() }}>
        {!hidden && list.getVirtualItems().map((row) => {
          const { message, start } = rows[row.index];
          const timeline = timelineForMessage(message);
          const last = start + ITEMS_PER_ROW >= timeline.length;
          const hasTextTimeline = Boolean(message.textSegments?.length);
          const isStreaming = agent.running && agent.activeMessageId === message.id;
          const approvalResolving = agent.resolvingApprovalId === message.approval?.id;
          return (
            <div
              className={`ai-message-row${start ? " continuation" : ""}`}
              data-index={row.index}
              key={row.key}
              ref={list.measureElement}
              style={{ transform: `translateY(${row.start}px)` }}
            >
              <article
                className={`ai-message ${message.role} status-${message.status} ${isStreaming ? "streaming" : ""}`}
                data-message-type={message.messageType}
              >
                {start === 0 && <>
                  <div className="message-meta" title={`${MESSAGE_TYPE_LABELS[message.messageType]} · ${formatActionTime(message.updatedAt)}`}>
                    {message.role === "assistant" && <span className="message-avatar"><Sparkles size={13} aria-hidden="true" /></span>}
                    <span className="message-author">{message.role === "user" ? "你" : "sshStar"}</span>
                    {message.status !== "completed" && <span className={`message-status ${message.status}`}>
                      {ACTION_STATUS_LABELS[message.status]}
                    </span>}
                    {message.role === "user" && message.content.trim() && (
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
                </>}
                {timeline.slice(start, start + ITEMS_PER_ROW).map((item) => {
                  if (item.kind === "text") {
                    return (
                      <div className="message-text-segment" key={item.segment.id}>
                        <MessageText content={item.segment.content} server={server} onOpenRemotePath={onOpenRemotePath}
                          streaming={isStreaming && message.approvalState !== "pending" && item === timeline[timeline.length - 1]} />
                      </div>
                    );
                  }
                  if (item.kind === "reasoning") {
                    const key = `${message.id}:reasoning:${item.reasoning.id}`;
                    const expanded = toggles.has(key);
                    return (
                      <div className="reasoning-block" key={item.reasoning.id}>
                        <button
                          aria-controls={`${item.reasoning.id}-content`}
                          aria-expanded={expanded}
                          onClick={() => toggle(key)}
                        >
                          <BrainCircuit size={13} />
                          <span>{(message.reasonings?.length ?? 0) > 1 ? `推理 ${item.index + 1}` : "推理"}</span>
                          <code title={item.reasoning.id}>{shortActionId(item.reasoning.id)}</code>
                          {expanded
                            ? <ChevronDown size={12} />
                            : <ChevronRight size={12} />}
                        </button>
                        {expanded && (
                          <p id={`${item.reasoning.id}-content`}>{item.reasoning.content}</p>
                        )}
                      </div>
                    );
                  }
                  const running = item.toolCall.status === "started" || item.toolCall.status === "running";
                  const key = `${message.id}:tool:${item.toolCall.id}:${running}`;
                  return (
                    <ToolCallCard
                      toolCall={item.toolCall}
                      key={item.toolCall.id}
                      toggleKey={key}
                      expanded={running !== toggles.has(key)}
                      onToggle={toggle}
                      onStop={isStreaming && running ? agent.cancelCommand : undefined}
                    />
                  );
                })}
                {last && <>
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
                      <MessageText content={message.content} streaming={isStreaming} server={server} onOpenRemotePath={onOpenRemotePath} />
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
                          disabled={agent.running || hasDraft}
                          title={hasDraft ? "请先处理输入框中已有的草稿" : "恢复原请求，编辑并核对后再发送"}
                          onClick={() => editFailedRequest(message.id)}
                        >重新编辑请求</button>
                        <button type="button" onClick={() => { agent.cancelRetry(); onOpenSettings(); }}>检查助手设置</button>
                      </div>
                    </div>
                  )}
                  {message.role === "assistant" && /\S/.test(message.content) && (
                    <div className="message-actions">
                      <CopyAction className="message-copy-button" label="复制消息" text={message.content} />
                    </div>
                  )}
                </>}
              </article>
            </div>
          );
        })}
      </div>
    </div>
  );
}
