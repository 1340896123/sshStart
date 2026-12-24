import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSyncServer } from "../src/app.mjs";

const TEST_SECRET = "sshstar-provider-sync-test-signing-secret";

// Match the desktop's AES-256-GCM envelope. Only the test client knows this key.
export function encryptSnapshot(snapshot, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(snapshot), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ version: 1, algorithm: "AES-256-GCM", nonce: nonce.toString("base64"), ciphertext: ciphertext.toString("base64") });
}

export function decryptSnapshot(raw, key) {
  const envelope = JSON.parse(raw);
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.nonce, "base64"));
  decipher.setAuthTag(ciphertext.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).toString("utf8"));
}

export async function startFixture(context) {
  const directory = await mkdtemp(join(tmpdir(), "sshstar-provider-sync-"));
  const databasePath = join(directory, "sync.sqlite");
  let app;
  const fixture = {
    databasePath,
    baseUrl: "",
    async restart() {
      if (app) await app.close();
      app = createSyncServer({ databasePath, tokenSecret: TEST_SECRET });
      await new Promise((resolvePromise) => app.server.listen(0, "127.0.0.1", resolvePromise));
      fixture.baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    },
  };
  context.after(async () => {
    if (app) await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  await fixture.restart();
  return fixture;
}

export async function requestJson(fixture, path, { token, body, method = "GET", headers = {} } = {}) {
  const response = await fetch(`${fixture.baseUrl}${path}`, {
    method,
    headers: {
      ...headers,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { response, body: text ? JSON.parse(text) : undefined };
}
