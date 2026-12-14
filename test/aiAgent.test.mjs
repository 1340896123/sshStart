import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mock, test } from "node:test";
import React from "react";
import renderer, { act } from "react-test-renderer";

const sourceRoot = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(sourceRoot) && specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

let invokeHandler;
let eventListener;
mock.module("@tauri-apps/api/core", { namedExports: { invoke: (...args) => invokeHandler(...args) } });
mock.module("@tauri-apps/api/event", { namedExports: {
  listen: async (_name, handler) => { eventListener = handler; return () => {}; },
} });
const { useAiAgent } = await import("../src/ai/useAiAgent.ts");

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function setup(t, initialPolicy, onInvoke = () => undefined, initialMessages = [], input = { content: "部署应用并重启服务", attachments: [], allowTools: true }) {
  const calls = [];
  const run = deferred();
  const runs = [run];
  let agent, messages, root, runPromise, runId, replaceMessages;
  let activeRun = run;
  let sequence = 0;
  const config = { tools: {}, providers: [], selectedProviderId: "default" };
  invokeHandler = (command, args) => {
    calls.push({ command, args });
    if (command === "run_ai_agent") { runId = args.runId; activeRun = runs.at(-1); return activeRun.promise; }
    if (command === "cancel_ai_run") {
      const result = onInvoke(command, args);
      if (result !== undefined) return result;
      activeRun.reject("AI 运行已取消");
      return Promise.resolve();
    }
    return Promise.resolve(onInvoke(command, args));
  };
  function Harness({ policy }) {
    const [history, setHistory] = React.useState(initialMessages);
    replaceMessages = setHistory;
    messages = history;
    agent = useAiAgent({ config, server: { id: "test" }, messages: history, onMessagesChange: setHistory, approvalPolicy: policy });
    return null;
  }
  await act(async () => { root = renderer.create(React.createElement(Harness, { policy: initialPolicy })); });
  await act(async () => { runPromise = agent.start(input); });
  const emit = (event) => act(async () => {
    eventListener({ payload: { runId, sequence: ++sequence, timestamp: Date.now(), ...event } });
  });
  await emit({ type: "run_started" });
  t.after(async () => {
    await act(async () => { root.unmount(); });
    await runPromise;
  });
  return {
    calls, config, run, emit,
    latest: () => messages.at(-1),
    messages: () => messages,
    agent: () => agent,
    nextRun: () => { const next = deferred(); runs.push(next); return next; },
    replaceMessages: (next) => act(async () => { replaceMessages(next); }),
    unmount: () => act(async () => { root.unmount(); }),
    finish: (result) => act(async () => { run.resolve(result); await runPromise; }),
    setPolicy: (policy) => act(async () => { root.update(React.createElement(Harness, { policy })); }),
  };
}

const approval = {
  type: "approval_required", approvalId: "approval-1", actionId: "action-1", tool: "exec_command",
  command: "systemctl restart app", arguments: { cmd: "systemctl restart app" }, reason: "命令执行工具变更状态",
};

test("manual approval sends only the pending approval ID and decision, never executable arguments", async t => {
  const h = await setup(t, "request");
  await h.emit(approval);
  await act(async () => { await h.agent().resolveApproval(h.latest().id, "approve"); });
  const call = h.calls.find(call => call.command === "resolve_ai_approval");
  assert.equal(call.args.approvalId, approval.approvalId);
  assert.equal(call.args.decision, "approve");
  assert.equal(Object.hasOwn(call.args, "arguments"), false);
});
const started = { ...approval, type: "tool_started", startedAt: 1 };

test("full access is sent to the backend without frontend auto-approval", async (t) => {
  const harness = await setup(t, "full-access");
  assert.equal(harness.calls.find(({ command }) => command === "run_ai_agent").args.approvalPolicy, "full-access");
  await harness.emit(started);
  assert.equal(harness.latest().toolCalls[0].status, "running");
  assert.ok(!harness.calls.some(({ command }) => ["review_ai_approval", "resolve_ai_approval"].includes(command)));
  assert.equal(Object.hasOwn(harness.config.tools, "allowMutatingTools"), false);
});

test("a late reviewer rejection cannot override switching to full access", async (t) => {
  const review = deferred();
  const harness = await setup(t, "reviewer", (command) => command === "review_ai_approval" ? review.promise : undefined);
  await harness.emit(approval);
  assert.equal(harness.agent().resolvingApprovalId, "approval-1");
  await harness.setPolicy("full-access");
  assert.equal(harness.calls.filter(({ command }) => command === "set_ai_approval_policy").at(-1).args.approvalPolicy, "full-access");
  await harness.emit(started);
  await act(async () => { review.resolve({ decision: "reject", reason: "late result" }); });
  assert.equal(harness.latest().approvalState, "approved");
  assert.equal(harness.latest().toolCalls[0].status, "running");
  assert.ok(!harness.calls.some(({ command }) => command === "resolve_ai_approval"));
});

test("switching to manual approval releases the reviewer UI immediately", async (t) => {
  const review = deferred();
  const harness = await setup(t, "reviewer", (command) => command === "review_ai_approval" ? review.promise : undefined);
  await harness.emit(approval);
  await harness.setPolicy("request");
  assert.equal(harness.agent().resolvingApprovalId, undefined);
  await act(async () => { review.resolve({ decision: "approve", reason: "late result" }); });
  assert.equal(harness.latest().approvalState, "pending");
  assert.ok(!harness.calls.some(({ command }) => command === "resolve_ai_approval"));
});

test("an IPC approval failure stays pending and remains retryable", async (t) => {
  let fails = true;
  const harness = await setup(t, "request", (command) => {
    if (command === "resolve_ai_approval" && fails) throw new Error("test IPC failure");
  });
  await harness.emit(approval);
  await act(async () => { await harness.agent().resolveApproval(harness.latest().id, "approve"); });
  assert.equal(harness.latest().approvalState, "pending");
  assert.match(harness.latest().approvalNote, /test IPC failure/);
  fails = false;
  await act(async () => { await harness.agent().resolveApproval(harness.latest().id, "approve"); });
  assert.equal(harness.latest().approvalState, "approved");
});

test("cancelling during review clears pending approval and ignores its later result", async (t) => {
  const review = deferred();
  const harness = await setup(t, "reviewer", (command) => command === "review_ai_approval" ? review.promise : undefined);
  await harness.emit(approval);
  await act(async () => { await harness.agent().cancel(); });
  await act(async () => { review.resolve({ decision: "approve", reason: "late result" }); });
  assert.equal(harness.latest().status, "cancelled");
  assert.equal(harness.latest().approval, undefined);
  assert.ok(!harness.calls.some(({ command }) => command === "resolve_ai_approval"));
});

const usage = {
  available: true, inputTokens: 4000, outputTokens: 200, totalTokens: 4200,
  cachedTokens: 3600, reasoningTokens: 40, contextTokens: 2500, requests: 2,
};

test("first nonempty reasoning token timing is retained through tool calls and persistence", async (t) => {
  const h = await setup(t, "request");
  await h.emit({ type: "run_started", timestamp: 1000 });
  await h.emit({ type: "text_delta", delta: "", timestamp: 1500 });
  assert.equal(h.latest().firstTokenAt, undefined);
  await h.emit({ type: "reasoning_delta", delta: "分析中", timestamp: 1800 });
  await h.emit({ ...started, timestamp: 2000, startedAt: 2000 });
  await h.emit({ type: "text_delta", delta: "完成", timestamp: 5500 });
  await h.finish({ content: "完成", usage });
  const saved = JSON.parse(JSON.stringify(h.latest()));
  assert.equal(saved.runStartedAt, 1000);
  assert.equal(saved.firstTokenAt, 1800);
  assert.equal(saved.lastTokenAt, 5500);
});

test("a tool-only first response does not report a later text chunk as the first token", async (t) => {
  const h = await setup(t, "request");
  await h.emit(started);
  await h.emit({ type: "text_delta", delta: "完成" });
  assert.equal(h.latest().firstTokenAt, undefined);
});

test("usage snapshots retain cache hits and the latest context without double counting", async (t) => {
  const harness = await setup(t, "request");
  await harness.emit({ type: "usage", ...usage, inputTokens: 2000, cachedTokens: 1800, requests: 1 });
  await harness.emit({ type: "usage", ...usage });
  assert.deepEqual(harness.latest().usage, usage);
  await harness.finish({ content: "完成", usage });
  assert.deepEqual(harness.latest().usage, usage);
});

test("a provider without usage does not appear to have reported zero tokens", async (t) => {
  const harness = await setup(t, "request");
  const unavailable = Object.fromEntries(Object.keys(usage).map((key) => [key, key === "available" ? false : 0]));
  await harness.emit({ type: "usage", ...unavailable, requests: 1 });
  assert.equal(harness.latest().usage.available, false);
});

test("context breakdown follows the latest request and survives completion", async (t) => {
  const h = await setup(t, "request");
  await h.emit({ type: "usage", ...usage, contextBreakdown: { systemPromptTokens: 100, toolDefinitionTokens: 20, conversationTokens: 2380 } });
  const latest = { ...usage, contextTokens: 5000, contextBreakdown: { systemPromptTokens: 100, toolDefinitionTokens: 20, conversationTokens: 4880 } };
  await h.emit({ type: "usage", ...latest });
  assert.deepEqual(h.latest().usage.contextBreakdown, latest.contextBreakdown);
  await h.finish({ content: "完成", usage: latest });
  assert.deepEqual(JSON.parse(JSON.stringify(h.latest())).usage.contextBreakdown, latest.contextBreakdown);
});

test("completed transcripts survive persistence and are sent on the next turn", async (t) => {
  const harness = await setup(t, "request");
  const modelMessages = [
    { role: "assistant", content: [{ id: "call-1", function: { name: "exec_command", arguments: { cmd: "cat /etc/app" } } }] },
    { role: "user", content: [{ type: "toolresult", id: "call-1", content: [{ type: "text", text: "配置" }] }] },
    { role: "assistant", content: [{ text: "完成" }] },
  ];
  await harness.finish({ content: "完成", usage, modelMessages });
  assert.deepEqual(JSON.parse(JSON.stringify(harness.latest())).modelMessages, modelMessages);
  await act(async () => { await harness.agent().start({ content: "继续", attachments: [], allowTools: true }); });
  const messages = harness.calls.filter(({ command }) => command === "run_ai_agent").at(-1).args.messages;
  assert.deepEqual(messages[1].modelMessages, modelMessages);
  assert.equal(messages.at(-1).content, "继续");
  const runs = harness.calls.filter(({ command }) => command === "run_ai_agent");
  assert.match(runs[0].args.conversationId, /^ai-user-/);
  assert.equal(runs[0].args.conversationId, runs[1].args.conversationId);
  assert.notEqual(runs[0].args.runId, runs[1].args.runId);
});

test("restored conversations retain their first user identity for cache routing", async (t) => {
  const harness = await setup(t, "request", undefined, [
    { id: "restored-first-user", role: "user", content: "原始任务", status: "completed" },
    { id: "restored-assistant", role: "assistant", content: "完成", status: "completed" },
  ]);
  const run = harness.calls.find(({ command }) => command === "run_ai_agent");
  assert.equal(run.args.conversationId, "restored-first-user");
  assert.notEqual(run.args.conversationId, run.args.runId);
});

test("cancelled replies use their displayed partial text instead of a stale transcript", async (t) => {
  const harness = await setup(t, "request", undefined, [{
    id: "cancelled", role: "assistant", content: "部分回复", status: "cancelled",
    modelMessages: [{ role: "assistant", content: [{ text: "过时内容" }] }],
  }]);
  const messages = harness.calls.find(({ command }) => command === "run_ai_agent").args.messages;
  assert.equal(messages[0].modelMessages, undefined);
  assert.match(messages[0].content, /部分回复/);
});

test("a failed request retains both the streamed reply and the IPC error", async (t) => {
  const harness = await setup(t, "request");
  await harness.emit({ type: "text_delta", delta: "磁盘检查完成，正在检查服务。" });
  await act(async () => { harness.run.reject("HTTP 429: 请求过多，请稍后重试"); });
  assert.equal(harness.latest().status, "error");
  assert.equal(harness.latest().content, "磁盘检查完成，正在检查服务。");
  assert.match(harness.latest().error, /HTTP 429/);
  assert.equal(harness.agent().running, false);
});

test("the specific run failure survives a later IPC error", async (t) => {
  const harness = await setup(t, "request");
  await harness.emit({ type: "text_delta", delta: "部分回复" });
  await harness.emit({ type: "run_failed", error: "API key 无效，请检查配置" });
  await act(async () => { harness.run.reject("IPC channel closed"); });
  assert.equal(harness.latest().content, "部分回复");
  assert.equal(harness.latest().error, "API key 无效，请检查配置");
});

test("a terminal run failure cannot be replaced by a successful IPC result", async (t) => {
  const harness = await setup(t, "request");
  await harness.emit({ type: "run_failed", error: "连接中断" });
  await harness.finish({ content: "" });
  assert.equal(harness.latest().status, "error");
  assert.equal(harness.latest().error, "连接中断");
});

test("failed requests retry after exactly five seconds with the same messages and attachments", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const attachments = [{ id: "image-1", kind: "image", name: "error.png", remotePath: "/tmp/error.png", mimeType: "image/png", size: 8 }];
  const harness = await setup(t, "request", undefined, [], { content: "检查图片", attachments, allowTools: false });
  const original = harness.calls.find(({ command }) => command === "run_ai_agent").args;
  const assistantId = harness.latest().id;
  await harness.emit({ type: "run_failed", error: "HTTP 503\n{\"error\":\"upstream unavailable\"}" });
  await act(async () => { harness.run.reject("IPC channel closed"); });
  assert.deepEqual(harness.agent().retry, { messageId: assistantId, seconds: 5 });
  assert.match(harness.latest().error, /upstream unavailable/);
  const second = harness.nextRun();
  await act(async () => { t.mock.timers.tick(4_999); });
  assert.equal(harness.agent().retry.seconds, 1);
  assert.equal(harness.calls.filter(({ command }) => command === "run_ai_agent").length, 1);
  await act(async () => { t.mock.timers.tick(1); });
  const retried = harness.calls.filter(({ command }) => command === "run_ai_agent").at(-1).args;
  assert.equal(harness.calls.filter(({ command }) => command === "run_ai_agent").length, 2);
  assert.deepEqual(retried.messages, original.messages);
  assert.equal(retried.conversationId, original.conversationId);
  assert.notEqual(retried.runId, original.runId);
  assert.equal(retried.allowTools, false);
  assert.equal(harness.messages().length, 2);
  assert.equal(harness.latest().id, assistantId);
  assert.equal(harness.latest().error, undefined);
  assert.equal(harness.agent().retry, undefined);
  assert.equal(harness.agent().running, true);
  await act(async () => { second.resolve({ content: "恢复成功", usage }); });
  assert.equal(harness.latest().status, "completed");
  await act(async () => { t.mock.timers.tick(10_000); });
  assert.equal(harness.calls.filter(({ command }) => command === "run_ai_agent").length, 2);
});

test("failed requests resume from the saved model transcript instead of replaying the task", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const harness = await setup(t, "request", undefined, [], {
    content: "检查并修复服务",
    attachments: [],
    allowTools: true,
  });
  const modelMessages = [
    { role: "assistant", content: [{ id: "call-1", function: { name: "exec_command", arguments: { cmd: "systemctl status app" } } }] },
    { role: "user", content: [{ type: "toolresult", id: "call-1", content: [{ type: "text", text: "服务已停止" }] }] },
  ];
  const assistantId = harness.latest().id;
  await harness.emit({ type: "tool_started", actionId: "call-1", tool: "exec_command", command: "systemctl status app", arguments: { cmd: "systemctl status app" }, startedAt: 1 });
  await harness.emit({ type: "run_failed", error: "连接中断", modelMessages });
  await act(async () => { harness.run.reject("IPC channel closed"); });
  const second = harness.nextRun();
  await act(async () => { t.mock.timers.tick(5_000); });
  const retried = harness.calls.filter(({ command }) => command === "run_ai_agent").at(-1).args;
  assert.equal(harness.calls.filter(({ command }) => command === "run_ai_agent").length, 2);
  assert.equal(retried.messages[0].content, "检查并修复服务");
  assert.deepEqual(retried.messages[1].modelMessages, modelMessages);
  assert.equal(retried.messages.at(-1).role, "user");
  assert.match(retried.messages.at(-1).content, /从已保存的工具调用和结果处继续/);
  assert.notEqual(retried.messages.at(-1).content, "检查并修复服务");
  assert.equal(harness.latest().id, assistantId);
  await act(async () => { second.resolve({ content: "已继续完成", usage }); });
});

test("each retry failure starts a new five-second countdown and retains structured errors", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const harness = await setup(t, "request");
  const reason = { status: 429, error: { message: "rate limited", request_id: "req-123" } };
  await act(async () => { harness.run.reject(reason); });
  assert.equal(harness.latest().error, JSON.stringify(reason, null, 2));
  const second = harness.nextRun();
  await harness.setPolicy("full-access");
  await act(async () => { t.mock.timers.tick(5_000); });
  assert.equal(harness.calls.filter(({ command }) => command === "run_ai_agent").at(-1).args.approvalPolicy, "full-access");
  await act(async () => { second.reject(new Error("request failed", { cause: new Error("connection reset") })); });
  assert.equal(harness.latest().error, "request failed\nconnection reset");
  assert.equal(harness.agent().retry.seconds, 5);
  harness.nextRun();
  await act(async () => { t.mock.timers.tick(4_999); });
  assert.equal(harness.calls.filter(({ command }) => command === "run_ai_agent").length, 2);
  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(harness.calls.filter(({ command }) => command === "run_ai_agent").length, 3);
});

test("cancelling a countdown preserves the original failure and prevents more requests", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const harness = await setup(t, "request");
  await act(async () => { harness.run.reject("连接超时"); });
  await act(async () => { harness.agent().cancelRetry(); });
  await act(async () => { t.mock.timers.tick(30_000); });
  assert.equal(harness.agent().retry, undefined);
  assert.equal(harness.latest().error, "连接超时");
  assert.equal(harness.calls.filter(({ command }) => command === "run_ai_agent").length, 1);
});

test("sending a new request replaces the pending retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const harness = await setup(t, "request");
  await act(async () => { harness.run.reject("连接超时"); });
  const second = harness.nextRun();
  await act(async () => { void harness.agent().start({ content: "新请求", attachments: [], allowTools: false }); });
  await act(async () => { second.resolve({ content: "完成", usage }); });
  await act(async () => { t.mock.timers.tick(30_000); });
  assert.equal(harness.agent().retry, undefined);
  const requests = harness.calls.filter(({ command }) => command === "run_ai_agent");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].args.messages.at(-1).content, "新请求");
});

test("switching conversations and unmounting clear pending retries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const harness = await setup(t, "request");
  await act(async () => { harness.run.reject("连接超时"); });
  await harness.replaceMessages([]);
  await act(async () => { t.mock.timers.tick(30_000); });
  assert.equal(harness.agent().retry, undefined);
  const second = harness.nextRun();
  await act(async () => { void harness.agent().start({ content: "新请求", attachments: [], allowTools: false }); });
  await act(async () => { second.reject("服务不可用"); });
  assert.equal(harness.agent().retry.seconds, 5);
  await harness.unmount();
  await act(async () => { t.mock.timers.tick(30_000); });
  assert.equal(harness.calls.filter(({ command }) => command === "run_ai_agent").length, 2);
});

test("a user stop never schedules a retry even when the backend reports a different failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const harness = await setup(t, "request");
  await harness.emit({ type: "run_cancelled" });
  await act(async () => { harness.run.reject("IPC channel closed"); });
  assert.equal(harness.latest().status, "cancelled");
  await act(async () => { t.mock.timers.tick(30_000); });
  assert.equal(harness.agent().retry, undefined);
  assert.equal(harness.calls.filter(({ command }) => command === "run_ai_agent").length, 1);
});

test("submissions default to FIFO queueing and retain attachments, settings, and completed context", async (t) => {
  const h = await setup(t, "request");
  const attachment = { id: "queued-image", name: "state.png", kind: "image", remotePath: "/tmp/state.png" };
  await act(async () => {
    h.agent().submit({ content: "第二条", attachments: [attachment], allowTools: true, config: { ...h.config, model: "model-a", reasoningEffort: "high" } });
    h.agent().submit({ content: "第三条", attachments: [], allowTools: false, config: { ...h.config, model: "model-b", reasoningEffort: "low" } });
  });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 1);
  assert.equal(h.calls.filter(call => call.command === "cancel_ai_run").length, 0);
  assert.deepEqual(h.agent().pendingMessages.map(message => message.content), ["第二条", "第三条"]);
  const second = h.nextRun();
  await h.finish({ content: "第一轮完成", usage });
  let args = h.calls.filter(call => call.command === "run_ai_agent").at(-1).args;
  assert.equal(args.messages.at(-1).content, "第二条");
  assert.equal(args.messages.at(-2).content, "第一轮完成");
  assert.equal(args.messages.at(-1).attachments[0].remotePath, "/tmp/state.png");
  assert.equal(args.config.model, "model-a");
  assert.equal(args.config.reasoningEffort, "high");
  const third = h.nextRun();
  await act(async () => { second.resolve({ content: "第二轮完成", usage }); });
  args = h.calls.filter(call => call.command === "run_ai_agent").at(-1).args;
  assert.equal(args.messages.at(-1).content, "第三条");
  assert.equal(args.config.model, "model-b");
  assert.equal(args.allowTools, false);
  assert.equal(h.agent().pendingMessages.length, 0);
  await act(async () => { third.resolve({ content: "第三轮完成", usage }); });
});

test("steering waits for cancellation to settle and runs before the remaining queue with tool facts", async (t) => {
  const cancelled = deferred();
  const h = await setup(t, "request", command => command === "cancel_ai_run" ? cancelled.promise : undefined);
  await h.emit({ type: "text_delta", delta: "已经检查服务" });
  await h.emit({ type: "tool_finished", actionId: "tool-1", tool: "exec_command", command: "systemctl status app", output: "active", status: "completed", exitCode: 0, startedAt: 1, completedAt: 2 });
  await act(async () => {
    h.agent().submit({ content: "稍后检查日志", attachments: [], allowTools: true });
    h.agent().submit({ content: "先检查数据库", attachments: [], allowTools: true }, "steer");
  });
  assert.equal(h.agent().stopping, true);
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 1);
  await act(async () => { cancelled.resolve(); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 1);
  const correction = h.nextRun();
  // A successful response racing with stop must still remain cancelled.
  await h.finish({ content: "late success", usage });
  const args = h.calls.filter(call => call.command === "run_ai_agent").at(-1).args;
  assert.equal(args.messages.at(-1).content, "先检查数据库");
  assert.match(args.messages.at(-2).content, /已经检查服务/);
  assert.match(args.messages.at(-2).content, /systemctl status app\n状态：completed\nactive/);
  assert.equal(h.messages()[1].status, "cancelled");
  assert.deepEqual(h.agent().pendingMessages.map(message => message.content), ["稍后检查日志"]);
  const queued = h.nextRun();
  await act(async () => { correction.resolve({ content: "已检查数据库", usage }); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").at(-1).args.messages.at(-1).content, "稍后检查日志");
  await act(async () => { queued.resolve({ content: "完成", usage }); });
});

test("editing a pending message keeps its ID, position, attachments, and captured settings", async (t) => {
  const h = await setup(t, "request");
  const attachment = { id: "queued-image", name: "log.png", remotePath: "/tmp/log.png", kind: "image", mimeType: "image/png", size: 20 };
  await act(async () => {
    h.agent().submit({ content: "A", attachments: [], allowTools: true });
    h.config.model = "saved-model";
    h.agent().submit({ content: "B", attachments: [attachment], allowTools: true });
    h.agent().submit({ content: "C", attachments: [], allowTools: true });
  });
  const before = h.agent().pendingMessages;
  const id = before[1].id;
  await act(async () => { assert.equal(h.agent().beginPendingEdit(id), true); });
  h.config.model = "different-model";
  await act(async () => { assert.equal(h.agent().savePendingEdit(id, "修改后的 B"), true); });
  assert.deepEqual(h.agent().pendingMessages.map(message => message.id), before.map(message => message.id));
  assert.deepEqual(h.agent().pendingMessages.map(message => message.content), ["A", "修改后的 B", "C"]);
  assert.deepEqual(h.agent().pendingMessages[1].attachments, [attachment]);
  assert.equal(h.agent().pendingMessages[1].config.model, "saved-model");
  assert.equal(h.agent().pendingMessages[1].allowTools, true);
  await act(async () => { h.agent().clearQueue(); });
  await h.finish({ content: "完成", usage });
});

test("a head message being edited waits for saving and never lets later messages overtake it", async (t) => {
  const h = await setup(t, "request");
  await act(async () => {
    h.agent().submit({ content: "原消息", attachments: [], allowTools: true });
    h.agent().submit({ content: "后一项", attachments: [], allowTools: true });
  });
  const id = h.agent().pendingMessages[0].id;
  await act(async () => {
    h.agent().beginPendingEdit(id);
    assert.equal(h.agent().savePendingEdit(id, "   "), false);
    h.agent().steerPending(id);
  });
  assert.equal(h.calls.filter(call => call.command === "cancel_ai_run").length, 0);
  await h.finish({ content: "当前任务完成", usage });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 1);
  assert.equal(h.agent().pendingMessages[0].editing, true);
  const edited = h.nextRun();
  await act(async () => { h.agent().savePendingEdit(id, "修改后的任务"); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").at(-1).args.messages.at(-1).content, "修改后的任务");
  assert.deepEqual(h.agent().pendingMessages.map(message => message.content), ["后一项"]);
  await act(async () => { h.agent().clearQueue(); edited.resolve({ content: "完成", usage }); });
});

test("saving an edit preserves a manual queue pause, and cancelling retains the original text", async (t) => {
  const h = await setup(t, "request");
  await act(async () => {
    h.agent().submit({ content: "保留原文", attachments: [], allowTools: true });
    h.agent().submit({ content: "修改消息", attachments: [], allowTools: true });
  });
  const [first, second] = h.agent().pendingMessages;
  await act(async () => {
    h.agent().beginPendingEdit(first.id);
    h.agent().beginPendingEdit(second.id);
    await h.agent().cancel();
    h.agent().savePendingEdit(second.id, "已修改");
  });
  assert.equal(h.agent().queuePaused, true);
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 1);
  await act(async () => { h.agent().cancelPendingEdit(first.id); });
  assert.equal(h.agent().pendingMessages[0].content, "保留原文");
  assert.equal(h.agent().pendingMessages[0].editing, false);
  assert.equal(h.agent().queuePaused, true);
  const next = h.nextRun();
  await act(async () => { h.agent().resumeQueue(); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").at(-1).args.messages.at(-1).content, "保留原文");
  await act(async () => { h.agent().clearQueue(); next.resolve({ content: "完成", usage }); });
});

test("removing an edited head releases the remaining queue", async (t) => {
  const h = await setup(t, "request");
  await act(async () => {
    h.agent().submit({ content: "编辑后移除", attachments: [], allowTools: true });
    h.agent().submit({ content: "继续下一项", attachments: [], allowTools: true });
  });
  const id = h.agent().pendingMessages[0].id;
  await act(async () => { h.agent().beginPendingEdit(id); });
  await h.finish({ content: "完成", usage });
  const next = h.nextRun();
  await act(async () => { h.agent().removePending(id); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").at(-1).args.messages.at(-1).content, "继续下一项");
  await act(async () => { next.resolve({ content: "完成", usage }); });
});

test("manual stop pauses pending messages until resumed, and removing a message prevents execution", async (t) => {
  const h = await setup(t, "request");
  await act(async () => {
    h.agent().submit({ content: "保留", attachments: [], allowTools: true });
    h.agent().submit({ content: "移除", attachments: [], allowTools: true });
  });
  await act(async () => { await h.agent().cancel(); });
  assert.equal(h.agent().queuePaused, true);
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 1);
  await act(async () => { h.agent().removePending(h.agent().pendingMessages[1].id); });
  const next = h.nextRun();
  await act(async () => { h.agent().resumeQueue(); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").at(-1).args.messages.at(-1).content, "保留");
  await act(async () => { next.resolve({ content: "完成", usage }); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 2);
});

test("promoting a queued message steers exactly once without duplicating it", async (t) => {
  const h = await setup(t, "request");
  await act(async () => {
    h.agent().submit({ content: "排队 A", attachments: [], allowTools: true });
    h.agent().submit({ content: "优先 B", attachments: [], allowTools: true });
  });
  const next = h.nextRun();
  await act(async () => { h.agent().steerPending(h.agent().pendingMessages[1].id); });
  assert.equal(h.calls.filter(call => call.command === "cancel_ai_run").length, 1);
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").at(-1).args.messages.at(-1).content, "优先 B");
  assert.deepEqual(h.agent().pendingMessages.map(message => message.content), ["排队 A"]);
  await act(async () => { h.agent().clearQueue(); next.resolve({ content: "完成", usage }); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 2);
});

test("failures retry the current turn before draining queued messages", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const h = await setup(t, "request");
  await act(async () => { h.agent().submit({ content: "下一项", attachments: [], allowTools: true }); });
  await act(async () => { h.run.reject("连接超时"); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 1);
  const retry = h.nextRun();
  await act(async () => { t.mock.timers.tick(5_000); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").at(-1).args.messages.at(-1).content, "部署应用并重启服务");
  const queued = h.nextRun();
  await act(async () => { retry.resolve({ content: "成功", usage }); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").at(-1).args.messages.at(-1).content, "下一项");
  await act(async () => { queued.resolve({ content: "完成", usage }); });
});

test("clearing a conversation and unmounting never start pending work", async (t) => {
  const h = await setup(t, "request");
  await act(async () => {
    h.agent().submit({ content: "旧会话的任务", attachments: [], allowTools: true });
    h.agent().clearQueue();
  });
  await h.replaceMessages([]);
  await h.finish({ content: "旧回复", usage });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 1);
  assert.deepEqual(h.messages(), []);
  const next = h.nextRun();
  await act(async () => {
    h.agent().submit({ content: "新会话", attachments: [], allowTools: true });
    h.agent().submit({ content: "待发送", attachments: [], allowTools: true });
  });
  await h.unmount();
  await act(async () => { next.resolve({ content: "late", usage }); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 2);
});

test("queueing during a retry countdown keeps the failed turn ahead of new work", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const h = await setup(t, "request");
  await act(async () => { h.run.reject("连接中断"); });
  await act(async () => { h.agent().submit({ content: "等待当前任务", attachments: [], allowTools: true }); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 1);
  assert.equal(h.agent().retry.seconds, 5);
  const retry = h.nextRun();
  await act(async () => { t.mock.timers.tick(5_000); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").at(-1).args.messages.at(-1).content, "部署应用并重启服务");
  const queued = h.nextRun();
  await act(async () => { retry.resolve({ content: "已恢复", usage }); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").at(-1).args.messages.at(-1).content, "等待当前任务");
  await act(async () => { queued.resolve({ content: "完成", usage }); });
});

test("cancelling a retry pauses its queue and settings are captured when submitted", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const h = await setup(t, "request");
  await act(async () => { h.run.reject("连接中断"); });
  h.config.model = "original-model";
  await act(async () => { h.agent().submit({ content: "排队任务", attachments: [], allowTools: true }); });
  h.config.model = "new-model";
  await act(async () => { h.agent().cancelRetry(); t.mock.timers.tick(30_000); });
  assert.equal(h.agent().queuePaused, true);
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").length, 1);
  const queued = h.nextRun();
  await act(async () => { h.agent().resumeQueue(); });
  assert.equal(h.calls.filter(call => call.command === "run_ai_agent").at(-1).args.config.model, "original-model");
  await act(async () => { queued.resolve({ content: "完成", usage }); });
});

test("stream bursts render together and preserve timestamps, order and the final unpublished text", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await setup(t, "request");
  await h.emit({ type: "text_delta", delta: "首", timestamp: 1000 });
  const first = h.latest();
  for (let i = 1; i <= 50; i++) await h.emit({ type: "text_delta", delta: "字", timestamp: 1000 + i });
  assert.equal(h.latest(), first);
  await act(async () => { t.mock.timers.tick(40); });
  assert.equal(h.latest().content, "首" + "字".repeat(50));
  assert.equal(h.latest().firstTokenAt, 1000);
  assert.equal(h.latest().lastTokenAt, 1050);
  await h.emit({ type: "text_delta", delta: "尾" });
  await h.emit({ type: "reasoning_delta", delta: "分析" });
  await h.emit({ type: "reasoning_delta", delta: "完成" });
  await h.emit(approval);
  assert.equal(h.latest().textSegments[0].content, "首" + "字".repeat(50) + "尾");
  assert.equal(h.latest().reasonings[0].content, "分析完成");
  assert.equal(h.latest().approvalState, "pending");
  await h.emit(started);
  await h.emit({ type: "text_delta", delta: "后" });
  await h.emit({ type: "text_delta", delta: "续" });
  await h.finish({ content: "首" + "字".repeat(50) + "尾后续", usage });
  const completed = h.latest();
  assert.equal(completed.textSegments[1].content, "后续");
  assert.ok(completed.textSegments[0].sequence < completed.reasonings[0].sequence);
  assert.ok(completed.reasonings[0].sequence < completed.toolCalls[0].sequence);
  assert.ok(completed.toolCalls[0].sequence < completed.textSegments[1].sequence);
  await act(async () => { t.mock.timers.tick(100); });
  assert.equal(h.latest(), completed);
});

test("stopping or failing before the next render preserves every streamed chunk", async (t) => {
  for (const stop of [true, false]) {
    await t.test(stop ? "stop" : "failure", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
      const h = await setup(t, "request");
      await h.emit({ type: "text_delta", delta: "收到" });
      await h.emit({ type: "text_delta", delta: "的内容" });
      await act(async () => {
        if (stop) await h.agent().cancel();
        else h.run.reject("网络断开");
      });
      await act(async () => { t.mock.timers.tick(100); });
      assert.equal(h.latest().content, "收到的内容");
      assert.equal(h.latest().status, stop ? "cancelled" : "error");
    });
  }
});

test("a saved summary is reused with the latest input count and the complete transcript", async t => {
  const summary = { text: "项目在 /srv/app", covered: 2, digest: "prefix", local: false };
  const input = { content: "继续", attachments: [], allowTools: true, config: { autoCompressContext: true } };
  const prior = [
    { id: "first", role: "user", content: "原始任务", status: "completed" },
    { id: "answer", role: "assistant", content: "第一轮结果", status: "completed", usage },
  ];
  const h = await setup(t, "request", undefined, prior, input);
  await h.emit({ type: "context_compression", running: true });
  assert.equal(h.agent().compressing, true);
  await h.emit({ type: "context_compression", running: false });
  assert.equal(h.agent().compressing, false);
  await h.finish({ content: "完成", usage, contextSummary: summary });
  const persisted = JSON.parse(JSON.stringify(h.messages()));
  assert.deepEqual(persisted.at(-1).contextSummary, summary);
  assert.deepEqual(persisted.slice(0, 2), prior);
  await h.replaceMessages(persisted);
  await act(async () => { await h.agent().start(input); });
  const enabled = h.calls.filter(({ command }) => command === "run_ai_agent").at(-1).args;
  assert.deepEqual(enabled.context, { summary, previousTokens: usage.contextTokens });
  assert.equal(enabled.conversationId, "first");
  assert.equal(enabled.messages[0].content, "原始任务");
  await act(async () => { await h.agent().start({ ...input, config: { autoCompressContext: false } }); });
  const disabled = h.calls.filter(({ command }) => command === "run_ai_agent").at(-1).args;
  assert.equal(disabled.context, undefined);
  assert.equal(disabled.messages[0].content, "原始任务");
});

test("a retry after compression carries the verified summary without reusing a stale token count", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const input = { content: "继续", attachments: [], allowTools: true, config: { autoCompressContext: true } };
  const summary = { text: "已检查磁盘", covered: 2, digest: "prefix", local: false };
  const h = await setup(t, "request", undefined, [
    { id: "first", role: "user", content: "检查磁盘", status: "completed" },
    { id: "response", role: "assistant", content: "已检查", status: "completed", usage },
  ], input);
  await h.emit({ type: "context_compression", running: false, summary });
  await h.emit({ type: "run_failed", error: "连接中断" });
  await act(async () => { h.run.reject("连接中断"); });
  const retry = h.nextRun();
  await act(async () => { t.mock.timers.tick(5000); });
  const args = h.calls.filter(({ command }) => command === "run_ai_agent").at(-1).args;
  assert.deepEqual(args.context, { previousTokens: 0, summary });
  await act(async () => { retry.resolve({ content: "已继续", usage }); });
  assert.deepEqual(h.latest().contextSummary, summary);
});
