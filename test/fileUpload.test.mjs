import "./registerTs.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import renderer, { act } from "react-test-renderer";
const { progressLabel, sessionUploadStatus } = await import("../src/transferProgress.ts");
const { TransferPanel } = await import("../src/components/TransferPanel.tsx");

const task = {
  id: "zip", sessionId: "a", direction: "upload", status: "running",
  fileName: "large.zip", createdAt: 1,
  transferredBytes: 0, totalBytes: 50 * 1024 ** 3, speedBytesPerSecond: 0,
};

test("a large upload shows the first confirmed bytes and reserves 100% for completion", () => {
  const status = patch => sessionUploadStatus([{ ...task, ...patch }], "a");
  assert.match(status({ totalBytes: undefined }), /正在连接 SFTP/);
  assert.match(status({ transferredBytes: 30000 }), /<0.01% · 29.3 KB \/ 50.0 GB/);
  assert.match(status({ transferredBytes: task.totalBytes - 1 }), /99.99%/);
  assert.match(status({ transferredBytes: task.totalBytes }), /正在保存远程文件/);
  assert.equal(progressLabel({ ...task, status: "completed" }), "100%");
  for (const value of ["cancelled", "failed", "completed"]) assert.equal(status({ status: value }), undefined);
});

test("file manager and transfer panel agree on progress beyond 4 GiB, speed and remaining time", () => {
  const upload = { ...task, transferredBytes: 25 * 1024 ** 3, speedBytesPerSecond: 25 * 1024 ** 2, remainingSeconds: 1024 };
  const label = sessionUploadStatus([upload, { ...task, sessionId: "b" }, { ...task, direction: "download" }], "a");
  let panel;
  act(() => { panel = renderer.create(React.createElement(TransferPanel, { transfers: [upload] })); });
  const contents = JSON.stringify(panel.toJSON());
  for (const text of ["50%", "25.0 GB", "50.0 GB", "25.0 MB/s", "17 分 4 秒"]) {
    assert.ok(label.includes(text), label);
    assert.ok(contents.includes(text), contents);
  }
  assert.equal(panel.root.findByProps({ role: "progressbar" }).props["aria-valuenow"], 50);
  act(() => panel.unmount());
  const paused = { ...upload, status: "paused" };
  assert.match(sessionUploadStatus([paused], "a"), /已暂停上传 · 50%/);
  assert.match(sessionUploadStatus([paused, upload], "a"), /已暂停 1 个 · 25.0 MB\/s/);
  assert.equal(sessionUploadStatus([upload], "b"), undefined);
});
