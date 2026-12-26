import type { TransferTask } from "./types";

const byteUnits = ["B", "KB", "MB", "GB", "TB"] as const;

export function formatBytes(bytes: number | undefined) {
  if (bytes === undefined) return "获取中";
  if (bytes <= 0) return "0 B";
  const unitIndex = Math.min(Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)), byteUnits.length - 1);
  const value = bytes / 1024 ** unitIndex;
  const digits = unitIndex === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${byteUnits[unitIndex]}`;
}

export function speedLabel(task: TransferTask) {
  if (task.status === "queued") return "等待中";
  if (task.status === "paused") return "0 B/s";
  if (task.status !== "running") return "—";
  return task.speedBytesPerSecond > 0 ? `${formatBytes(task.speedBytesPerSecond)}/s` : "计算中";
}

export function remainingLabel(task: TransferTask) {
  if (task.status === "queued") return "等待中";
  if (task.status === "paused") return "已暂停";
  if (task.status === "completed") return "已完成";
  if (task.status !== "running" || task.remainingSeconds === undefined) return task.status === "running" ? "计算中" : "—";
  const seconds = Math.max(0, Math.ceil(task.remainingSeconds));
  if (seconds < 60) return `${Math.max(1, seconds)} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分`;
}

export function progressPercent(task: TransferTask) {
  if (task.status === "completed") return 100;
  if (!task.totalBytes) return 0;
  // Reserve 100% for a successful close and rename of the temporary file.
  return Math.min(99.99, Math.floor(task.transferredBytes / task.totalBytes * 10000) / 100);
}

export function progressLabel(task: TransferTask) {
  if (task.totalBytes === undefined && task.status !== "completed") return "—";
  const percent = progressPercent(task);
  return percent === 0 && task.transferredBytes > 0 ? "<0.01%" : `${percent}%`;
}

export function sessionUploadStatus(transfers: TransferTask[], sessionId: string) {
  const uploads = transfers.filter(task => task.sessionId === sessionId && task.direction === "upload"
    && (task.status === "queued" || task.status === "running" || task.status === "paused"));
  if (!uploads.length) return undefined;
  if (uploads.length > 1) {
    const paused = uploads.filter(task => task.status === "paused").length;
    const speed = uploads.reduce((sum, task) => sum + (task.status === "running" ? task.speedBytesPerSecond : 0), 0);
    return [
      paused < uploads.length && `正在上传 ${uploads.length - paused} 个文件`,
      paused && `已暂停 ${paused} 个`,
      speed > 0 && `${formatBytes(speed)}/s`,
    ].filter(Boolean).join(" · ");
  }

  const task = uploads[0];
  if (task.status === "paused") return `已暂停上传 · ${progressLabel(task)} · ${task.fileName}`;
  if (task.totalBytes === undefined) return `正在连接 SFTP · ${task.fileName}`;
  if (task.transferredBytes === task.totalBytes) return `正在保存远程文件 · ${task.fileName}`;
  return [
    `正在上传 ${progressLabel(task)}`,
    `${formatBytes(task.transferredBytes)} / ${formatBytes(task.totalBytes)}`,
    task.speedBytesPerSecond > 0 && speedLabel(task),
    task.remainingSeconds !== undefined && `剩余 ${remainingLabel(task)}`,
    task.fileName,
  ].filter(Boolean).join(" · ");
}
