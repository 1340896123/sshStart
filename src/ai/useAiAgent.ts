import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { uid } from "../lib";
import { buildApprovalContext } from "./approvalContext";
import type {
  AiAgentEvent,
  AiApproval,
  AiApprovalPolicy,
  AiConfig,
  AiImageAttachment,
  AiMessage,
  AiRunResult,
  AiTextSegment,
  AiTokenUsage,
  AiToolResult,
  ServerProfile,
} from "../types";

interface UseAiAgentOptions {
  config: AiConfig;
  server: ServerProfile;
  messages: AiMessage[];
  onMessagesChange: (messages: AiMessage[], persist: boolean) => void;
  approvalPolicy: AiApprovalPolicy;
}

interface StartAiAgentInput {
  content: string;
  attachments: AiImageAttachment[];
  allowTools: boolean;
  config?: AiConfig;
}

export type AiSendMode = "queue" | "steer";

export interface PendingAiMessage extends StartAiAgentInput {
  id: string;
  mode: AiSendMode;
  config: AiConfig;
  editing?: boolean;
}

type StreamDelta = Extract<AiAgentEvent, { type: "text_delta" | "reasoning_delta" }>;

interface ActiveRun {
  runId: string;
  messageId: string;
  cancelRequested: boolean;
  runtimeStarted?: boolean;
  activeSegment?: { type: StreamDelta["type"]; id: string };
  pendingDelta?: {
    event: StreamDelta;
    timer: ReturnType<typeof setTimeout>;
  };
  unlisten?: UnlistenFn;
}

interface PendingRetry {
  messageId: string;
  timeout: ReturnType<typeof setTimeout>;
  interval: ReturnType<typeof setInterval>;
}

const STREAM_UPDATE_MS = 40;
const RETRY_DELAY_MS = 5_000;
const RETRY_CONTINUATION = "上一轮 Agent 已经执行了部分操作但在中途失败。请从已保存的工具调用和结果处继续完成原始任务，不要重复已经成功完成的操作。";

const errorDetails = (reason: unknown): string => {
  if (typeof reason === "string") return reason;
  if (reason instanceof Error) {
    const cause = (reason as Error & { cause?: unknown }).cause;
    return cause === undefined ? reason.message : `${reason.message}\n${errorDetails(cause)}`;
  }
  try {
    return JSON.stringify(reason, null, 2) ?? String(reason);
  } catch {
    return String(reason);
  }
};

interface AiApprovalReview {
  decision: "approve" | "reject";
  reason: string;
}

const mergeToolCall = (toolCalls: AiToolResult[] = [], next: AiToolResult) => {
  const index = toolCalls.findIndex((toolCall) => toolCall.id === next.id);
  if (index < 0) return [...toolCalls, next];
  return toolCalls.map((toolCall, toolCallIndex) => toolCallIndex === index ? {
    ...toolCall,
    ...next,
    arguments: next.arguments ?? toolCall.arguments,
    output: next.output || toolCall.output,
    startedAt: Math.min(toolCall.startedAt, next.startedAt),
    updatedAt: Math.max(toolCall.updatedAt, next.updatedAt),
    completedAt: next.completedAt ?? toolCall.completedAt,
  } : toolCall);
};

// Both text and reasoning streams append only to the current segment.
const appendSegment = (segments: AiTextSegment[] = [], id: string, { delta, sequence }: StreamDelta) => {
  const last = segments[segments.length - 1];
  if (last?.id !== id) return [...segments, { id, content: delta, sequence }];
  const next = segments.slice();
  next[next.length - 1] = { ...last, content: last.content + delta };
  return next;
};

const usageFromEvent = (event: Extract<AiAgentEvent, { type: "usage" }>): AiTokenUsage => ({
  available: event.available,
  inputTokens: event.inputTokens,
  outputTokens: event.outputTokens,
  ...(event.summaryOutputTokens !== undefined ? { summaryOutputTokens: event.summaryOutputTokens } : {}),
  totalTokens: event.totalTokens,
  cachedTokens: event.cachedTokens,
  reasoningTokens: event.reasoningTokens,
  contextTokens: event.contextTokens,
  ...(event.contextBreakdown ? { contextBreakdown: event.contextBreakdown } : {}),
  requests: event.requests,
});

// The pending user/assistant pair is already in the list. Keep the transcript
// intact and let Rust validate the summary against the messages it covers.
function requestContext(messages: AiMessage[], retry?: AiMessage) {
  if (retry?.contextSummary) return { previousTokens: 0, summary: retry.contextSummary };
  const prior = messages.length - 3;
  const latest = messages[prior];
  const previousTokens = latest?.role === "assistant" && latest.status === "completed" && latest.usage?.available
    ? latest.usage.contextTokens : 0;
  for (let i = prior; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "assistant" && message.status === "completed" && message.contextSummary) {
      return { previousTokens, summary: message.contextSummary };
    }
  }
  return { previousTokens };
}

export function useAiAgent({
  config,
  server,
  messages,
  onMessagesChange,
  approvalPolicy,
}: UseAiAgentOptions) {
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [compressing, setCompressing] = useState(false);
  const [retry, setRetry] = useState<{ messageId: string; seconds: number }>();
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string>();
  const [pendingMessages, setPendingMessages] = useState<PendingAiMessage[]>([]);
  const [queuePaused, setQueuePaused] = useState(false);
  const queueRef = useRef<PendingAiMessage[]>([]);
  const queuePausedRef = useRef(false);
  const messagesRef = useRef(messages);
  const lastPropMessagesRef = useRef(messages);
  const pendingLocalMessagesRef = useRef<AiMessage[]>();
  const onMessagesChangeRef = useRef(onMessagesChange);
  const activeRunRef = useRef<ActiveRun>();
  const pendingRetryRef = useRef<PendingRetry>();
  const startRef = useRef<(input: StartAiAgentInput, retryMessageId?: string) => Promise<void>>();
  const approvalPolicyRef = useRef(approvalPolicy);
  const policySyncRef = useRef<Promise<void>>(Promise.resolve());
  const reviewingApprovalsRef = useRef(new Set<string>());

  if (messages !== lastPropMessagesRef.current) {
    lastPropMessagesRef.current = messages;
    if (pendingLocalMessagesRef.current !== messages) messagesRef.current = messages;
    pendingLocalMessagesRef.current = undefined;
  }
  onMessagesChangeRef.current = onMessagesChange;
  approvalPolicyRef.current = approvalPolicy;

  const clearRetryTimers = () => {
    const pending = pendingRetryRef.current;
    if (!pending) return;
    clearTimeout(pending.timeout);
    clearInterval(pending.interval);
    pendingRetryRef.current = undefined;
  };

  const cancelRetry = () => {
    clearRetryTimers();
    setRetry(undefined);
  };

  const updateQueue = (next: PendingAiMessage[]) => {
    queueRef.current = next;
    setPendingMessages(next);
  };

  const pauseQueue = (paused: boolean) => {
    queuePausedRef.current = paused;
    setQueuePaused(paused);
  };

  const clearQueue = () => {
    updateQueue([]);
    pauseQueue(false);
    cancelRetry();
  };

  const drainQueue = () => {
    if (activeRunRef.current || queuePausedRef.current || pendingRetryRef.current) return;
    const [next, ...rest] = queueRef.current;
    if (!next || next.editing) return;
    updateQueue(rest);
    void startRef.current?.(next);
  };

  const scheduleRetry = (messageId: string, input: StartAiAgentInput) => {
    cancelRetry();
    const retryAt = Date.now() + RETRY_DELAY_MS;
    const pending: PendingRetry = {
      messageId,
      timeout: setTimeout(() => {
        if (pendingRetryRef.current !== pending) return;
        cancelRetry();
        void startRef.current?.(input, messageId);
      }, RETRY_DELAY_MS),
      interval: setInterval(() => {
        if (pendingRetryRef.current !== pending) return;
        setRetry({ messageId, seconds: Math.max(1, Math.ceil((retryAt - Date.now()) / 1_000)) });
      }, 1_000),
    };
    pendingRetryRef.current = pending;
    setRetry({ messageId, seconds: RETRY_DELAY_MS / 1_000 });
  };

  const commit = (next: AiMessage[], persist = false) => {
    messagesRef.current = next;
    pendingLocalMessagesRef.current = next;
    onMessagesChangeRef.current(next, persist);
  };

  const updateAssistant = (
    messageId: string,
    updater: (message: AiMessage) => AiMessage,
    persist = false,
  ) => {
    const current = messagesRef.current;
    const last = current.length - 1;
    const index = current[last]?.id === messageId ? last : current.findIndex((message) => message.id === messageId);
    if (index < 0) return;
    const updated = updater(current[index]);
    if (updated === current[index]) return;
    const next = current.slice();
    next[index] = updated;
    commit(next, persist);
  };

  const commitApprovalDecision = async (
    messageId: string,
    approval: AiApproval,
    decision: "approve" | "reject",
    note: string,
    rejectionReason?: string,
  ) => {
    await invoke("resolve_ai_approval", {
      approvalId: approval.id,
      decision,
      reason: decision === "reject" ? rejectionReason : undefined,
    });
    updateAssistant(messageId, (message) => message.approval?.id !== approval.id ? message : ({
      ...message,
      approvalState: decision === "approve" ? "approved" : "rejected",
      approvalNote: note,
      updatedAt: Date.now(),
    }), true);
  };

  const isPendingApproval = (messageId: string, approvalId: string) => {
    if (activeRunRef.current?.messageId !== messageId || activeRunRef.current.cancelRequested) return false;
    const message = messagesRef.current.find((candidate) => candidate.id === messageId);
    return message?.approval?.id === approvalId && message.approvalState === "pending";
  };

  const fallbackToManualApproval = (messageId: string, approvalId: string, reason: unknown) => {
    if (!isPendingApproval(messageId, approvalId)) return;
    updateAssistant(messageId, (message) => ({
      ...message,
      approvalState: "pending",
      approvalNote: `自动审批失败：${String(reason)}，请人工处理。`,
      updatedAt: Date.now(),
    }), true);
  };

  const submitApproval = async (
    messageId: string,
    approval: AiApproval,
    decision: "approve" | "reject",
    note: string,
    rejectionReason?: string,
  ) => {
    setResolvingApprovalId(approval.id);
    try {
      await commitApprovalDecision(messageId, approval, decision, note, rejectionReason);
    } catch (reason) {
      fallbackToManualApproval(messageId, approval.id, reason);
    } finally {
      setResolvingApprovalId((current) => current === approval.id ? undefined : current);
    }
  };

  const reviewApproval = async (messageId: string, approval: AiApproval) => {
    if (reviewingApprovalsRef.current.has(approval.id) || !isPendingApproval(messageId, approval.id)) return;
    reviewingApprovalsRef.current.add(approval.id);
    setResolvingApprovalId(approval.id);
    updateAssistant(messageId, (message) => ({
      ...message,
      approvalNote: "审核模型正在评估工具调用…",
      updatedAt: Date.now(),
    }), true);
    try {
      const configuredProviders = config.providers ?? [];
      const reviewerProvider = configuredProviders.find((provider) => provider.id === config.reviewerProviderId)
        ?? configuredProviders.find((provider) => provider.id === config.selectedProviderId);
      const reviewConfig = reviewerProvider ? {
        ...config,
        selectedProviderId: reviewerProvider.id,
        apiMode: reviewerProvider.apiMode,
        endpoint: reviewerProvider.endpoint,
        apiKey: reviewerProvider.apiKey,
      } : config;
      const review = await invoke<AiApprovalReview>("review_ai_approval", {
        config: reviewConfig,
        server,
        tool: approval.tool,
        command: approval.command,
        arguments: approval.arguments,
        reason: approval.reason,
        requestContext: buildApprovalContext(messagesRef.current),
      });
      if (approvalPolicyRef.current !== "reviewer" || !isPendingApproval(messageId, approval.id)) return;
      await commitApprovalDecision(
        messageId,
        approval,
        review.decision,
        `审核模型${review.decision === "approve" ? "批准" : "拒绝"}：${review.reason}`,
        review.reason,
      );
    } catch (reason) {
      if (approvalPolicyRef.current === "reviewer") {
        fallbackToManualApproval(messageId, approval.id, reason);
      }
    } finally {
      reviewingApprovalsRef.current.delete(approval.id);
      setResolvingApprovalId((current) => current === approval.id ? undefined : current);
    }
  };

  const syncApprovalPolicy = () => {
    const activeRun = activeRunRef.current;
    if (!activeRun?.runtimeStarted || activeRun.cancelRequested) return;
    // Serialize updates so a slower earlier request cannot restore an old policy.
    policySyncRef.current = policySyncRef.current.then(async () => {
      if (activeRunRef.current !== activeRun || activeRun.cancelRequested) return;
      await invoke("set_ai_approval_policy", {
        runId: activeRun.runId,
        approvalPolicy: approvalPolicyRef.current,
      });
      if (activeRunRef.current !== activeRun) return;
      const message = messagesRef.current.find((candidate) => candidate.id === activeRun.messageId);
      if (message?.approval && message.approvalState === "pending" && approvalPolicyRef.current === "reviewer") {
        void reviewApproval(activeRun.messageId, message.approval);
      }
    }).catch((reason) => {
      if (activeRunRef.current !== activeRun || activeRun.cancelRequested) return;
      updateAssistant(activeRun.messageId, (message) => ({
        ...message,
        approvalNote: `审批策略更新失败：${String(reason)}`,
      }), true);
    });
  };

  const applyDelta = (run: ActiveRun, event: StreamDelta) => {
    const isText = event.type === "text_delta";
    const segmentId = run.activeSegment?.type === event.type
      ? run.activeSegment.id
      : `${isText ? "text" : "reasoning"}-${event.runId}-${event.sequence}`;
    run.activeSegment = { id: segmentId, type: event.type };
    updateAssistant(run.messageId, (message) => {
      const changes: Partial<AiMessage> = isText ? {
        content: message.content + event.delta,
        textSegments: appendSegment(message.textSegments, segmentId, event),
        messageType: message.toolCalls?.length ? "tool" : "text",
      } : {
        reasonings: appendSegment(message.reasonings, segmentId, event),
      };
      return {
        ...message,
        ...changes,
        firstTokenAt: message.firstTokenAt ?? (event.delta && !message.toolCalls?.length && !message.approval ? event.timestamp : undefined),
        lastTokenAt: event.delta ? event.timestamp : message.lastTokenAt,
        status: "running",
        updatedAt: event.timestamp,
      };
    });
  };

  const flushDelta = (run: ActiveRun) => {
    const pending = run.pendingDelta;
    if (!pending) return;
    clearTimeout(pending.timer);
    run.pendingDelta = undefined;
    if (activeRunRef.current === run) applyDelta(run, pending.event);
  };

  // Publish the first token immediately. Only combine consecutive chunks of
  // the same segment, so tool/approval boundaries and first-token timing survive.
  const queueDelta = (run: ActiveRun, event: StreamDelta) => {
    const pending = run.pendingDelta;
    if (pending && pending.event.type === event.type && event.delta) {
      pending.event.delta += event.delta;
      pending.event.timestamp = event.timestamp;
      return;
    }
    flushDelta(run);
    const continuing = run.activeSegment?.type === event.type;
    if (!continuing || !event.delta || messagesRef.current[messagesRef.current.length - 1]?.lastTokenAt === undefined) {
      applyDelta(run, event);
      return;
    }
    run.pendingDelta = { event: { ...event }, timer: setTimeout(() => flushDelta(run), STREAM_UPDATE_MS) };
  };

  const applyEvent = (event: AiAgentEvent) => {
    const activeRun = activeRunRef.current;
    if (!activeRun || activeRun.runId !== event.runId) return;
    const messageId = activeRun.messageId;

    if (event.type === "text_delta" || event.type === "reasoning_delta") {
      queueDelta(activeRun, event);
      return;
    }
    flushDelta(activeRun);
    switch (event.type) {
      case "context_compression":
        setCompressing(event.running);
        if (event.summary) {
          updateAssistant(messageId, (message) => ({ ...message, contextSummary: event.summary }));
        }
        break;
      case "run_started":
        activeRun.runtimeStarted = true;
        if (activeRun.cancelRequested) {
          void invoke("cancel_ai_run", { runId: activeRun.runId }).catch(() => undefined);
        }
        syncApprovalPolicy();
        updateAssistant(messageId, (message) => ({
          ...message,
          status: "running",
          runStartedAt: event.timestamp,
          updatedAt: event.timestamp,
        }));
        break;
      case "tool_started":
        activeRun.activeSegment = undefined;
        updateAssistant(messageId, (message) => ({
          ...message,
          approvalState: message.approval?.actionId === event.actionId ? "approved" : message.approvalState,
          approvalNote: message.approval?.actionId === event.actionId && approvalPolicyRef.current === "full-access"
            ? "完全访问已放行，Agent 正在继续" : message.approvalNote,
          messageType: "tool",
          toolCalls: mergeToolCall(message.toolCalls, {
            id: event.actionId,
            sequence: event.sequence,
            tool: event.tool,
            command: event.command,
            arguments: event.arguments,
            output: "",
            exitCode: 0,
            status: "running",
            startedAt: event.startedAt,
            updatedAt: event.timestamp,
          }),
          status: "running",
          updatedAt: event.timestamp,
        }));
        break;
      case "approval_required": {
        activeRun.activeSegment = undefined;
        const approval: AiApproval = {
          id: event.approvalId,
          actionId: event.actionId,
          tool: event.tool,
          command: event.command,
          reason: event.reason,
          arguments: event.arguments,
        };
        updateAssistant(messageId, (message) => ({
          ...message,
          approval,
          approvalState: "pending",
          approvalNote: undefined,
          messageType: "approval",
          status: "running",
          updatedAt: event.timestamp,
        }), true);
        if (approvalPolicyRef.current === "reviewer") {
          void reviewApproval(messageId, approval);
        }
        break;
      }
      case "tool_finished":
        activeRun.activeSegment = undefined;
        updateAssistant(messageId, (message) => ({
          ...message,
          messageType: "tool",
          toolCalls: mergeToolCall(message.toolCalls, {
            id: event.actionId,
            sequence: message.toolCalls?.find((toolCall) => toolCall.id === event.actionId)?.sequence
              ?? event.sequence,
            tool: event.tool,
            command: event.command,
            output: event.output,
            exitCode: event.exitCode,
            status: event.status,
            startedAt: event.startedAt,
            updatedAt: event.completedAt,
            completedAt: event.completedAt,
          }),
          status: "running",
          updatedAt: event.completedAt,
        }));
        break;
      case "usage":
        updateAssistant(messageId, (message) => ({
          ...message,
          usage: usageFromEvent(event),
          updatedAt: event.timestamp,
        }));
        break;
      case "run_cancelled":
        activeRun.cancelRequested = true;
        updateAssistant(messageId, (message) => ({
          ...message,
          approval: undefined,
          approvalState: undefined,
          content: message.content || "已停止当前 Agent 运行。",
          messageType: "text",
          status: "cancelled",
          updatedAt: event.timestamp,
          completedAt: event.timestamp,
        }), true);
        break;
      case "run_failed":
        updateAssistant(messageId, (message) => ({
          ...message,
          approval: undefined,
          approvalState: undefined,
          error: event.error,
          messageType: "error",
          status: "error",
          modelMessages: event.modelMessages?.length ? event.modelMessages : message.modelMessages,
          updatedAt: event.timestamp,
          completedAt: event.timestamp,
        }), true);
        break;
      case "run_completed":
        break;
    }
  };

  const start = async (input: StartAiAgentInput, retryMessageId?: string) => {
    if (activeRunRef.current) return;
    input = { ...input, config: input.config ?? config };
    cancelRetry();
    if (retryMessageId) {
      const lastMessage = messagesRef.current[messagesRef.current.length - 1];
      if (lastMessage?.id !== retryMessageId || lastMessage.status !== "error") return;
    }
    const { content, attachments, allowTools } = input;
    const retryMessage = retryMessageId
      ? messagesRef.current.find((message) => message.id === retryMessageId)
      : undefined;
    const retryModelMessages = retryMessage?.modelMessages;
    const now = Date.now();
    const runId = uid("ai-run");
    const userMessage: AiMessage = {
      id: uid("ai-user"),
      role: "user",
      messageType: "text",
      content,
      attachments: attachments.length ? attachments : undefined,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
      status: "completed",
    };
    const assistantMessage: AiMessage = {
      id: retryMessageId ?? uid("ai-assistant"),
      role: "assistant",
      messageType: "text",
      content: "",
      modelMessages: retryModelMessages,
      contextSummary: retryMessage?.contextSummary,
      createdAt: now,
      updatedAt: now,
      status: "started",
    };
    const pendingMessages = retryMessageId
      ? messagesRef.current.map((message) => message.id === retryMessageId ? assistantMessage : message)
      : [...messagesRef.current, userMessage, assistantMessage];
    activeRunRef.current = { runId, messageId: assistantMessage.id, cancelRequested: false };
    commit(pendingMessages, true);
    setRunning(true);
    setStopping(false);

    let unlisten: UnlistenFn | undefined;
    try {
      unlisten = await listen<AiAgentEvent>(`ai-agent:${runId}`, (event) => {
        applyEvent(event.payload);
      });
      if (!activeRunRef.current || activeRunRef.current.runId !== runId) return;
      activeRunRef.current.unlisten = unlisten;
      if (activeRunRef.current.cancelRequested) return;
      const result = await invoke<AiRunResult>("run_ai_agent", {
        config: input.config,
        context: input.config?.autoCompressContext ? requestContext(pendingMessages, retryMessage) : undefined,
        server,
        messages: (() => {
          const next = pendingMessages
          .filter((message) => message.id !== assistantMessage.id)
          .filter((message) => message.status !== "error")
          .map((message) => ({
            role: message.role,
            modelMessages: message.role === "assistant" && message.status === "completed"
              ? message.modelMessages : undefined,
            content: message.role === "assistant" && message.status === "cancelled"
              ? `${message.content}\n\n[上一轮回复在此处被用户停止，请优先遵循用户最新消息。已执行或中断的命令如下，请核对实际状态，避免重复已完成的操作。]\n${(message.toolCalls ?? []).map((tool) => `$ ${tool.command}\n状态：${tool.status}\n${tool.output}`).join("\n\n")}`
              : message.content,
            attachments: message.attachments?.map(({ kind, name, remotePath, mimeType, size }) => ({
              kind,
              name,
              remotePath,
              mimeType,
              size,
            })),
          }));
          if (retryMessageId && retryModelMessages?.length) {
            next.push({
              role: "assistant",
              modelMessages: retryModelMessages,
              content: retryMessage?.content ?? "",
              attachments: undefined,
            });
            next.push({
              role: "user",
              content: RETRY_CONTINUATION,
              modelMessages: undefined,
              attachments: undefined,
            });
          }
          return next;
        })(),
        allowTools,
        runId,
        // The first user message survives persistence and history reloads;
        // runId changes on every turn and cannot identify a cache session.
        conversationId: pendingMessages.find((message) => message.role === "user")?.id,
        approvalPolicy: approvalPolicyRef.current,
      });
      if (activeRunRef.current?.runId !== runId) return;
      flushDelta(activeRunRef.current);
      if (activeRunRef.current.cancelRequested) return;
      const completedAt = Date.now();
      updateAssistant(assistantMessage.id, (message) => {
        if (message.status === "error") return message;
        const hasReasoning = message.reasonings?.some(
          (reasoning) => reasoning.content.trim() === result.reasoning?.trim(),
        );
        const reasonings = result.reasoning && !hasReasoning
          ? [...(message.reasonings ?? []), {
              id: `reasoning-${runId}-final`,
              content: result.reasoning,
              sequence: Number.MAX_SAFE_INTEGER - 1,
            }]
          : message.reasonings;
        return {
          ...message,
          content: result.content,
          reasonings,
          messageType: message.toolCalls?.length ? "tool" : "text",
          usage: result.usage,
          modelMessages: result.modelMessages,
          contextSummary: result.contextSummary ?? message.contextSummary,
          approval: undefined,
          approvalState: message.approvalState === "rejected" ? "rejected" : undefined,
          status: "completed",
          updatedAt: completedAt,
          completedAt,
        };
      }, true);
    } catch (reason) {
      if (activeRunRef.current?.runId !== runId) return;
      flushDelta(activeRunRef.current);
      const error = errorDetails(reason);
      if (activeRunRef.current.cancelRequested || error.includes("AI 运行已取消")) {
        const completedAt = Date.now();
        updateAssistant(assistantMessage.id, (message) => ({
          ...message,
          content: message.content || "已停止当前 Agent 运行。",
          messageType: "text",
          status: "cancelled",
          approval: undefined,
          approvalState: undefined,
          updatedAt: completedAt,
          completedAt,
        }), true);
      } else {
        const completedAt = Date.now();
        updateAssistant(assistantMessage.id, (message) => ({
          ...message,
          error: message.error ?? error,
          messageType: "error",
          status: "error",
          approval: undefined,
          approvalState: undefined,
          updatedAt: completedAt,
          completedAt,
        }), true);
      }
    } finally {
      const activeRun = activeRunRef.current;
      if (activeRun?.runId === runId) {
        if (activeRun.cancelRequested) {
          const message = messagesRef.current.find((candidate) => candidate.id === assistantMessage.id);
          if (message && (message.status === "started" || message.status === "running")) {
            const completedAt = Date.now();
            updateAssistant(assistantMessage.id, (current) => ({
              ...current,
              content: current.content || "已停止当前 Agent 运行。",
              messageType: "text",
              status: "cancelled",
              approval: undefined,
              approvalState: undefined,
              updatedAt: completedAt,
              completedAt,
            }), true);
          }
        }
        unlisten?.();
        activeRunRef.current = undefined;
        setResolvingApprovalId(undefined);
        setRunning(false);
        setStopping(false);
        setCompressing(false);
        const lastMessage = messagesRef.current[messagesRef.current.length - 1];
        if (!activeRun.cancelRequested && lastMessage?.id === assistantMessage.id && lastMessage.status === "error") {
          scheduleRetry(assistantMessage.id, input);
        } else {
          drainQueue();
        }
      }
    }
  };
  startRef.current = start;

  const cancel = async (pausePending = true) => {
    cancelRetry();
    if (pausePending) pauseQueue(queueRef.current.length > 0);
    const activeRun = activeRunRef.current;
    if (!activeRun || activeRun.cancelRequested) return;
    flushDelta(activeRun);
    activeRun.cancelRequested = true;
    setStopping(true);
    await invoke("cancel_ai_run", { runId: activeRun.runId }).catch(() => undefined);
  };

  const submit = (input: StartAiAgentInput, mode: AiSendMode = "queue") => {
    const pending: PendingAiMessage = { ...input, id: uid("ai-pending"), mode, config: structuredClone(input.config ?? config) };
    if (mode === "steer") {
      updateQueue([pending, ...queueRef.current]);
      pauseQueue(false);
      cancelRetry();
      if (activeRunRef.current) void cancel(false);
      else drainQueue();
    } else {
      updateQueue([...queueRef.current, pending]);
      if (!activeRunRef.current && !queuePausedRef.current) {
        drainQueue();
      }
    }
  };

  const removePending = (id: string) => {
    updateQueue(queueRef.current.filter((message) => message.id !== id));
    if (!queueRef.current.length) pauseQueue(false);
    drainQueue();
  };

  const beginPendingEdit = (id: string) => {
    if (!queueRef.current.some((message) => message.id === id)) return false;
    updateQueue(queueRef.current.map((message) => message.id === id ? { ...message, editing: true } : message));
    return true;
  };

  const savePendingEdit = (id: string, content: string) => {
    const pending = queueRef.current.find((message) => message.id === id);
    if (!pending?.editing || (!content.trim() && !pending.attachments.length)) return false;
    updateQueue(queueRef.current.map((message) => message.id === id
      ? { ...message, content: content.trim(), editing: false } : message));
    drainQueue();
    return true;
  };

  const cancelPendingEdit = (id: string) => {
    updateQueue(queueRef.current.map((message) => message.id === id ? { ...message, editing: false } : message));
    drainQueue();
  };

  const steerPending = (id: string) => {
    const pending = queueRef.current.find((message) => message.id === id);
    if (!pending || pending.editing) return;
    updateQueue([{ ...pending, mode: "steer" }, ...queueRef.current.filter((message) => message.id !== id)]);
    pauseQueue(false);
    cancelRetry();
    if (activeRunRef.current) void cancel(false);
    else drainQueue();
  };

  const resumeQueue = () => {
    pauseQueue(false);
    cancelRetry();
    drainQueue();
  };

  const cancelCommand = async () => {
    const activeRun = activeRunRef.current;
    if (!activeRun) return;
    await invoke("cancel_ai_command", { runId: activeRun.runId }).catch(() => undefined);
  };

  const resolveApproval = async (
    messageId: string,
    decision: "approve" | "reject",
  ) => {
    const message = messagesRef.current.find((candidate) => candidate.id === messageId);
    const approval = message?.approval;
    if (!approval || message.approvalState !== "pending") return;
    await submitApproval(
      messageId,
      approval,
      decision,
      decision === "approve" ? "你已批准，Agent 正在继续" : "你已拒绝该工具调用",
      "用户拒绝了该工具调用",
    );
  };

  useEffect(() => {
    const pending = pendingRetryRef.current;
    if (pending && messages[messages.length - 1]?.id !== pending.messageId) cancelRetry();
  }, [messages]);

  useEffect(() => {
    if (approvalPolicy !== "reviewer") {
      const messageId = activeRunRef.current?.messageId;
      const message = messagesRef.current.find((candidate) => candidate.id === messageId);
      if (message?.approval && message.approvalState === "pending" && reviewingApprovalsRef.current.has(message.approval.id)) {
        setResolvingApprovalId(undefined);
        updateAssistant(message.id, (current) => ({ ...current, approvalNote: undefined }), true);
      }
    }
    syncApprovalPolicy();
  }, [approvalPolicy]);

  useEffect(() => () => {
    clearRetryTimers();
    queueRef.current = [];
    const activeRun = activeRunRef.current;
    if (!activeRun) return;
    if (activeRun.pendingDelta) clearTimeout(activeRun.pendingDelta.timer);
    activeRun.unlisten?.();
    void invoke("cancel_ai_run", { runId: activeRun.runId }).catch(() => undefined);
    activeRunRef.current = undefined;
  }, []);

  return {
    running,
    stopping,
    compressing,
    retry,
    pendingMessages,
    queuePaused,
    submit,
    clearQueue,
    removePending,
    beginPendingEdit,
    savePendingEdit,
    cancelPendingEdit,
    steerPending,
    resumeQueue,
    cancelRetry: () => { cancelRetry(); pauseQueue(queueRef.current.length > 0); },
    activeMessageId: activeRunRef.current?.messageId,
    resolvingApprovalId,
    start,
    cancel,
    cancelCommand,
    resolveApproval,
  };
}
