import type { CloudSyncProgress } from "./storage";

type Worker = (endpoint: string, operationId: string, isCurrent: () => boolean) => Promise<void>;
type Report = (activity?: CloudSyncProgress) => void;
const retryDelays = [5_000, 15_000, 60_000];

export class CloudSyncScheduler {
  private endpoint = "";
  private epoch = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private active?: Promise<void>;
  private queued?: Promise<void>;
  private failures = 0;
  private work: Worker;
  private report: Report;

  constructor(work: Worker, report: Report) {
    this.work = work;
    this.report = report;
  }

  configure(endpoint: string) {
    this.epoch++;
    this.endpoint = endpoint;
    this.failures = 0;
    this.queued = undefined;
    this.cancelTimer();
    this.report();
    if (endpoint) this.schedule(0);
  }

  edited(kind: "conversation" | "config") {
    if (!this.endpoint) return;
    this.failures = 0;
    if (!this.active) this.pending();
    this.schedule(kind === "conversation" ? 3000 : 2000);
  }

  online() {
    if (this.endpoint && !this.active) {
      this.failures = 0;
      this.schedule(0);
    }
  }

  private pending() {
    this.report({ operation: "push", operationId: "pending", phase: "pending", status: "pending", progress: 0, message: "有本地修改待同步" });
  }

  private cancelTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(delay: number) {
    this.cancelTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sync(this.endpoint).catch(() => { /* Failure is reported by execute. */ });
    }, delay);
  }

  sync(endpoint: string): Promise<void> {
    if (!endpoint) return Promise.reject(new Error("请先配置云端同步服务地址"));
    this.cancelTimer();
    const epoch = this.epoch;
    if (this.active) {
      // A single follow-up reads the latest state when it starts, never a queued snapshot.
      this.queued ??= this.active.catch(() => {}).then(() => {
        if (epoch !== this.epoch) return;
        this.queued = undefined;
        return this.sync(endpoint);
      });
      return this.queued;
    }
    this.active = this.execute(endpoint, epoch).finally(() => { this.active = undefined; });
    return this.active;
  }

  private async execute(endpoint: string, epoch: number) {
    const isCurrent = () => epoch === this.epoch;
    const operationId = crypto.randomUUID();
    const base = { operationId, operation: "push" as const };
    this.report({ ...base, status: "running", phase: "sync", progress: 0, message: "正在检查并同步更改" });
    try {
      await this.work(endpoint, operationId, isCurrent);
      if (!isCurrent()) return;
      this.failures = 0;
      if (this.timer !== undefined || this.queued) this.pending();
      else this.report({ ...base, status: "success", phase: "completed", progress: 100, message: "已同步" });
    } catch (error) {
      if (!isCurrent()) return;
      const message = error instanceof Error ? error.message : String(error);
      const delay = retryDelays[this.failures++];
      const retry = this.endpoint === endpoint && delay !== undefined && !this.timer && !this.queued
        && !/登录|解密|密钥|413|格式无效|校验失败/.test(message);
      if (retry) this.schedule(delay);
      this.report({ ...base, status: "error", phase: "failed", progress: 0,
        message: retry ? `${message}，${delay / 1000} 秒后重试` : message });
      throw error;
    }
  }
}
