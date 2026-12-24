import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startFixture, requestJson, encryptSnapshot, decryptSnapshot } from "../test-support/encrypted.mjs";

test("encrypted provider trees preserve every model, selection, key and extension across upgrades and restarts", async (context) => {
  const fixture = await startFixture(context);
  const registration = await requestJson(fixture, "/auth/register", {
    method: "POST", body: { email: "providers@example.com", password: "provider-sync-test-password" },
  });
  assert.equal(registration.response.status, 201);
  const token = registration.body.token;
  const key = randomBytes(32);
  const legacy = { aiConfig: { endpoint: "https://legacy.example/v1", apiKey: "legacy-test-key", model: "shared-model", reasoningEffort: "high" } };
  const legacyCiphertext = encryptSnapshot(legacy, key);

  // Older clients omit expectedUpdatedAt and do not have a providers array.
  const uploadedLegacy = await requestJson(fixture, "/sync/data", {
    method: "PUT", token, body: { ciphertext: legacyCiphertext, updatedAt: 100 },
  });
  assert.equal(uploadedLegacy.response.status, 204);
  const downloadedLegacy = await requestJson(fixture, "/sync/data", { token });
  assert.deepEqual(downloadedLegacy.body, { ciphertext: legacyCiphertext, updatedAt: 100 });
  assert.deepEqual(decryptSnapshot(downloadedLegacy.body.ciphertext, key), legacy);

  const snapshot = {
    servers: [], deletedServerIds: [], savedGroups: [], aiConversations: [], collapsedGroups: [],
    aiConfig: {
      selectedProviderId: "provider-two", apiMode: "responses", endpoint: "https://second.example/v1", model: "shared-model", reasoningEffort: "xhigh",
      providers: [
        { id: "provider-one", name: "第一个提供商", apiMode: "chat-completions", endpoint: "https://first.example/v1", apiKey: "test-provider-one-key", selectedModelId: "fast-model",
          models: [
            { id: "shared-model", reasoningEfforts: ["auto", "none", "low"], defaultReasoningEffort: "none", reasoningEffort: "low" },
            { id: "fast-model", reasoningEfforts: ["auto"], defaultReasoningEffort: "auto", reasoningEffort: "auto" },
          ], futureProviderOption: { enabled: true } },
        { id: "provider-two", name: "Second provider", apiMode: "responses", endpoint: "https://second.example/v1", apiKey: "test-provider-two-key", selectedModelId: "shared-model",
          models: [{ id: "shared-model", reasoningEfforts: ["auto", "high", "xhigh"], defaultReasoningEffort: "high", reasoningEffort: "xhigh", futureReasoningOption: { budgetTokens: 8192 } }] },
      ], futureConfigOption: ["preserve", "unknown", "fields"],
    },
    syncMeta: { deviceId: "test-device", clock: 2, aiConfigRevision: { clock: 2, deviceId: "test-device" } },
    futureSnapshotOption: { keep: true },
  };
  const ciphertext = encryptSnapshot(snapshot, key);
  const uploaded = await requestJson(fixture, "/sync/data", {
    method: "PUT", token, body: { ciphertext, updatedAt: 101, expectedUpdatedAt: 100 },
  });
  assert.equal(uploaded.response.status, 204);
  const downloaded = await requestJson(fixture, "/sync/data", { token });
  assert.deepEqual(downloaded.body, { ciphertext, updatedAt: 101 });
  assert.deepEqual(decryptSnapshot(downloaded.body.ciphertext, key), snapshot);

  const database = new DatabaseSync(fixture.databasePath, { readOnly: true });
  try {
    const stored = database.prepare("SELECT ciphertext FROM sync_snapshots").get();
    assert.equal(stored.ciphertext, ciphertext);
    for (const plaintext of ["test-provider-one-key", "test-provider-two-key", "第一个提供商", "shared-model"]) {
      assert.equal(stored.ciphertext.includes(plaintext), false);
    }
  } finally {
    database.close();
  }

  // A device still based on the older snapshot must not replace the newer tree.
  const stale = await requestJson(fixture, "/sync/data", {
    method: "PUT", token, body: { ciphertext: legacyCiphertext, updatedAt: 102, expectedUpdatedAt: 100 },
  });
  assert.equal(stale.response.status, 409);
  assert.equal(stale.response.headers.get("x-sshstar-current-version"), "101");

  await fixture.restart();
  const restored = await requestJson(fixture, "/sync/data", { token });
  assert.equal(restored.response.status, 200);
  assert.deepEqual(restored.body, downloaded.body);
  assert.deepEqual(decryptSnapshot(restored.body.ciphertext, key), snapshot);
});
