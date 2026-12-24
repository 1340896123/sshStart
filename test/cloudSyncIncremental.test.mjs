import "./registerTs.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { startFixture, requestJson, encryptSnapshot, decryptSnapshot } from "../server/test-support/encrypted.mjs";
const { synchronizeCloud, applySyncResult } = await import("../src/cloudSyncEngine.ts");
import { createSyncMetadata, markPendingSyncChange } from "../src/cloudSyncMerge.ts";
import {
  AI_HISTORY_EDITED_EVENT, initializeAiConversations, publishAiConversations, readAiConversations,
} from "../src/aiHistory.ts";

const chat = (id, updatedAt = 1, status = "completed") => ({
  id: String(id), title: "会话 " + id, serverId: "a", serverName: "test",
  messages: [{ role: "assistant", status, content: "private answer " + id }], createdAt: 1, updatedAt,
});
const state = (id, aiConversations = []) => ({
  servers: [{ id: "a", name: "test" }], savedGroups: [], collapsedGroups: [], deletedServerIds: [],
  aiConfig: { model: "default" }, aiConversations, syncMeta: createSyncMetadata(id),
});
const edits = (current, aiConversations) => ({ ...current, aiConversations });
const rename = (current, name) => ({
  ...current, servers: [{ id: "a", name }],
  syncMeta: markPendingSyncChange(current.syncMeta, { serverIds: ["a"] }),
});

async function setup(t) {
  const app = await startFixture(t);
  const { body: { token } } = await requestJson(app, "/auth/register", {
    method: "POST", body: { email: "client@example.com", password: randomBytes(16).toString("hex") },
  });
  const key = randomBytes(32);
  const requests = [];
  const send = async (path, method = "GET", body, generation) => {
    requests.push(method + " " + path.split("?")[0]);
    const headers = generation ? { "x-sshstar-generation": generation } : {};
    return requestJson(app, path, { token, body, method, headers });
  };
  // Real HTTP + SQLite with the same encrypted envelopes used by the desktop.
  const api = {
    async request(r) {
      if (r.kind === "finish") return;
      if (r.kind === "version") return { ...(await send("/sync/version")).body, sessionId: "session", scope: "user" };
      if (r.kind === "changes") return (await send("/sync/conversations/changes?after=" + r.after, "GET", undefined, r.generation)).body;
      const path = "/sync/conversations/" + r.id;
      if (r.kind === "read") {
        const { body } = await send(path, "GET", undefined, r.generation);
        return { revision: body.revision, conversation: decryptSnapshot(body.ciphertext, key) };
      }
      const { response, body } = await send(path, r.conversation ? "PUT" : "DELETE", {
        ciphertext: r.conversation ? encryptSnapshot(r.conversation, key) : undefined, expectedUpdatedAt: r.expected,
      }, r.generation);
      if (response.status === 409) return { conflict: true };
      assert.equal(response.status, 200);
      return body;
    },
    async pull() {
      const { response, body } = await send("/sync/data");
      if (response.status === 404) return { snapshot: null };
      return { snapshot: decryptSnapshot(body.ciphertext, key), updatedAt: body.updatedAt };
    },
    async push(snapshot, expectedUpdatedAt) {
      const { response } = await send("/sync/data", "PUT", {
        ciphertext: encryptSnapshot(snapshot, key), updatedAt: 100, expectedUpdatedAt,
      });
      if (response.status === 409) return null;
      assert.equal(response.status, 204);
      return Number(response.headers.get("x-sshstar-current-version"));
    },
  };
  return { api, requests, app, send, key, token };
}

test("31 conversations stay intact, idle checks transfer no data, and edits upload exactly one category", async t => {
  const { api, requests, app } = await setup(t);
  const chats = Array.from({ length: 31 }, (_, i) => chat(i + 1));
  let a = await synchronizeCloud(state("a", chats), api);
  assert.equal(a.aiConversations.length, 31);
  assert.equal((await api.pull()).snapshot.aiConversations.length, 0);
  await app.restart();
  requests.length = 0;
  for (let i = 0; i < 4; i++) a = await synchronizeCloud(JSON.parse(JSON.stringify(a)), api);
  assert.deepEqual(requests, Array(4).fill("GET /sync/version"));
  requests.length = 0;
  a = await synchronizeCloud(edits(a, a.aiConversations.map(c => c.id === "2" ? chat(2, 3) : c)), api);
  assert.deepEqual(requests, ["GET /sync/version", "PUT /sync/conversations/2"]);
  requests.length = 0;
  a = await synchronizeCloud(rename(a, "new"), api);
  assert.deepEqual(requests, ["GET /sync/version", "PUT /sync/data"]);
  assert.equal(a.syncMeta.checkpoint.dataVersion, 101);
  const config = (await api.pull()).snapshot;
  assert.equal(config.syncMeta.pending, undefined);
  assert.equal(config.syncMeta.checkpoint, undefined);
  const db = new DatabaseSync(app.databasePath, { readOnly: true });
  try {
    const items = db.prepare("SELECT * FROM sync_conversations").all();
    assert.equal(items.length, 31);
    assert.ok(!JSON.stringify(items).includes("private answer"));
  } finally { db.close(); }
});

test("two devices download one change and a deletion cannot be resurrected by an offline device", async t => {
  const { api, requests } = await setup(t);
  let a = await synchronizeCloud(state("a", [chat(1), chat(2)]), api);
  let b = await synchronizeCloud(state("b"), api);
  a = await synchronizeCloud(edits(a, [chat(1, 3), chat(2)]), api);
  requests.length = 0;
  b = await synchronizeCloud(b, api);
  assert.deepEqual(requests, ["GET /sync/version", "GET /sync/conversations/changes", "GET /sync/conversations/1"]);
  assert.equal(b.aiConversations[0].updatedAt, 3);
  a = await synchronizeCloud({ ...edits(a, [chat(2)]), syncMeta: { ...a.syncMeta, deletedConversationIds: ["1"] } }, api);
  requests.length = 0;
  b = await synchronizeCloud(edits(b, [chat(1, 6), chat(2)]), api);
  assert.deepEqual(b.aiConversations.map(c => c.id), ["2"]);
  assert.deepEqual(requests, ["GET /sync/version", "GET /sync/conversations/changes"]);
  assert.deepEqual((await synchronizeCloud(state("third"), api)).aiConversations.map(c => c.id), ["2"]);
});

test("legacy snapshots survive a failed migration, and retry resumes without uploading the first chat twice", async t => {
  const { api, requests } = await setup(t);
  await api.push(state("old", [chat(1), chat(2)]), null);
  const controller = new AbortController();
  const stop = { ...api, async request(r) {
    const value = await api.request(r);
    if (r.kind === "write") controller.abort();
    return value;
  } };
  await assert.rejects(synchronizeCloud(state("a"), stop, () => !controller.signal.aborted), /设置已更改/);
  assert.equal((await api.pull()).snapshot.aiConversations.length, 2);
  requests.length = 0;
  const done = await synchronizeCloud(state("a"), api);
  assert.equal(done.aiConversations.length, 2);
  assert.deepEqual(requests.filter(r => r.startsWith("PUT")), ["PUT /sync/conversations/2", "PUT /sync/data"]);
  assert.equal((await api.pull()).snapshot.aiConversations.length, 0);
});

test("running answers stay local and edits made during a request survive its acknowledgement", async t => {
  const { api, requests } = await setup(t);
  const initial = await synchronizeCloud(state("a", [chat(1)]), api);
  const start = rename(initial, "first");
  requests.length = 0;
  const sent = await synchronizeCloud(start, api);
  const current = edits(rename(start, "second"), [chat(1, 2, "running")]);
  const applied = applySyncResult(start, current, sent);
  assert.equal(applied.servers[0].name, "second");
  assert.deepEqual(applied.syncMeta.pending.serverIds, ["a"]);
  assert.equal(applied.aiConversations[0].updatedAt, 2);
  const confirmed = await synchronizeCloud(applied, api);
  assert.equal(confirmed.syncMeta.pending, undefined);
  assert.deepEqual(requests.filter(r => r.startsWith("PUT")), ["PUT /sync/data", "PUT /sync/data"]);
  const final = await synchronizeCloud(edits(confirmed, [chat(1, 3)]), api);
  assert.equal(final.aiConversations[0].updatedAt, 3);
  assert.equal(requests.at(-1), "PUT /sync/conversations/1");
});

test("local history events distinguish streaming, final edits, deletion and cloud application", () => {
  globalThis.window = new EventTarget();
  const events = [];
  window.addEventListener(AI_HISTORY_EDITED_EVENT, e => events.push(e.detail));
  initializeAiConversations(Array.from({ length: 31 }, (_, i) => chat(i)));
  assert.equal(readAiConversations().length, 31);
  assert.equal(events.length, 0);
  publishAiConversations([chat(32, 2, "running"), ...readAiConversations()]);
  publishAiConversations([chat(32, 3), ...readAiConversations().slice(1)]);
  publishAiConversations(readAiConversations().slice(1));
  assert.deepEqual(events, [
    { deleted: [], deferred: true }, { deleted: [], deferred: false }, { deleted: ["32"], deferred: false },
  ]);
  initializeAiConversations([]);
  assert.equal(events.length, 3);
});

test("simultaneous writes retry against the new revision without missing another conversation", async t => {
  const { api, requests } = await setup(t);
  const a = await synchronizeCloud(state("a", [chat("shared")]), api);
  const b = await synchronizeCloud(state("b"), api);
  const competing = { ...api, async request(r) {
    if (r.kind === "write" && r.id === "shared" && r.expected === 1) {
      await synchronizeCloud(edits(b, [chat("shared", 2), chat("other", 2)]), api);
    }
    return api.request(r);
  } };
  requests.length = 0;
  const result = await synchronizeCloud(edits(a, [chat("shared", 3)]), competing);
  assert.equal(requests.filter(r => r === "GET /sync/version").length, 3);
  assert.deepEqual(result.aiConversations.map(c => [c.id, c.updatedAt]), [["shared", 3], ["other", 2]]);
  assert.deepEqual((await synchronizeCloud(b, api)).aiConversations, result.aiConversations);
});

test("legacy protocol keeps one encrypted snapshot, including offline deletions and no pending bookkeeping", async t => {
  const { api, requests } = await setup(t);
  const legacy = { ...api, async request(r) {
    assert.equal(r.kind, "version");
    return { protocol: 1, sessionId: "legacy" };
  } };
  const old = await synchronizeCloud(state("a", [chat(1), chat(2)]), legacy);
  const next = await synchronizeCloud({ ...edits(old, [chat(2)]), syncMeta: { ...old.syncMeta, deletedConversationIds: ["1"] } }, legacy);
  assert.deepEqual((await synchronizeCloud(old, legacy)).aiConversations, next.aiConversations);
  requests.length = 0;
  await synchronizeCloud(next, legacy);
  assert.deepEqual(requests, ["GET /sync/data"]);
  await synchronizeCloud(next, api);
  assert.deepEqual((await synchronizeCloud(old, api)).aiConversations.map(c => c.id), ["2"]);
});

test("a concurrent delete is never undone by the result of an earlier upload", async t => {
  const { api } = await setup(t);
  const start = state("a", [chat("deleted")]);
  const sent = await synchronizeCloud(start, api);
  const deleted = { ...start, aiConversations: [], syncMeta: { ...start.syncMeta, deletedConversationIds: ["deleted"] } };
  const applied = applySyncResult(start, deleted, sent);
  assert.deepEqual(applied.aiConversations, []);
  assert.deepEqual(applied.syncMeta.deletedConversationIds, ["deleted"]);
  await synchronizeCloud(applied, api);
  assert.deepEqual((await synchronizeCloud(state("b"), api)).aiConversations, []);
});

test("a gap left by another device between two writes is read before the cursor advances", async t => {
  const { api, requests } = await setup(t);
  let a = await synchronizeCloud(state("a"), api);
  const b = await synchronizeCloud(state("b"), api);
  const interleaved = { ...api, async request(r) {
    const result = await api.request(r);
    if (r.kind === "write" && r.id === "first") await synchronizeCloud(edits(b, [chat("second")]), api);
    return result;
  } };
  a = await synchronizeCloud(edits(a, [chat("first"), chat("third")]), interleaved);
  requests.length = 0;
  a = await synchronizeCloud(a, api);
  assert.deepEqual(a.aiConversations.map(c => c.id), ["first", "second", "third"]);
  assert.deepEqual(requests, ["GET /sync/version", "GET /sync/conversations/changes", "GET /sync/conversations/second"]);
});

test("a settings edit made during upload is published even when only credentials changed", async t => {
  const { api, requests } = await setup(t);
  const start = await synchronizeCloud(state("a"), api);
  const current = rename(start, start.servers[0].name);
  const applied = applySyncResult(start, current, await synchronizeCloud(start, api));
  requests.length = 0;
  const result = await synchronizeCloud(applied, api);
  assert.deepEqual(requests, ["GET /sync/version", "PUT /sync/data"]);
  assert.equal(result.syncMeta.pending, undefined);
});
