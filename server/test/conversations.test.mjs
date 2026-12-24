import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { startFixture, requestJson, encryptSnapshot } from "../test-support/encrypted.mjs";

async function account(app, email) {
  const { body: { token } } = await requestJson(app, "/auth/register", {
    method: "POST", body: { email, password: randomBytes(16).toString("hex") },
  });
  const { body: version } = await requestJson(app, "/sync/version", { token });
  return { token, headers: { "x-sshstar-generation": version.generation } };
}

test("conversation reads, tombstones and version checks are authenticated and scoped to each account", async t => {
  const app = await startFixture(t);
  const one = await account(app, "a@example.com");
  const two = await account(app, "b@example.com");
  const path = "/sync/conversations/chat-1";
  for (const url of [path, "/sync/version", "/sync/conversations/changes"]) {
    assert.equal((await requestJson(app, url)).response.status, 401);
  }
  const write = (expectedUpdatedAt, method = "PUT") => requestJson(app, path, {
    ...one, method, body: { expectedUpdatedAt, ciphertext: encryptSnapshot({ id: "chat-1" }, randomBytes(32)) },
  });
  assert.equal((await write(undefined)).response.status, 400);
  const created = await write(null);
  assert.equal(created.response.status, 200);
  const revision = created.body.revision;
  assert.equal((await write(null)).response.status, 409);
  assert.equal((await requestJson(app, path, two)).response.status, 404);
  assert.equal((await requestJson(app, path, { ...two, headers: one.headers })).response.status, 409);
  assert.deepEqual((await requestJson(app, "/sync/conversations/changes", two)).body.changes, []);
  assert.equal((await requestJson(app, "/sync/conversations/changes?after=-1", one)).response.status, 400);
  const removed = await write(revision, "DELETE");
  assert.ok(removed.body.revision > revision);
  assert.equal((await write(revision)).response.status, 409);
  assert.equal((await write(removed.body.revision)).response.status, 409);
  assert.deepEqual((await requestJson(app, "/sync/conversations/changes?after=" + revision, one)).body.changes,
    [{ id: "chat-1", revision: removed.body.revision, deleted: true }]);
  await app.restart();
  assert.equal((await requestJson(app, path, one)).body.ciphertext, null);
  const clear = await requestJson(app, "/sync/data", {
    ...one, method: "PUT", body: { expectedUpdatedAt: null, updatedAt: 1, ciphertext: "encrypted", clearConversations: true },
  });
  assert.equal(clear.response.status, 204);
  assert.equal((await write(null)).response.status, 409);
  const current = (await requestJson(app, "/sync/version", one)).body;
  assert.equal(current.conversationVersion, 0);
  assert.notEqual(current.generation, one.headers["x-sshstar-generation"]);
  one.headers["x-sshstar-generation"] = current.generation;
  assert.equal((await write(null)).response.status, 200);
  await requestJson(app, "/sync", { ...one, method: "DELETE" });
  const empty = (await requestJson(app, "/sync/version", one)).body;
  assert.equal(empty.dataVersion, null);
  assert.equal(empty.conversationVersion, 0);
});
