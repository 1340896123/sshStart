import assert from "node:assert/strict";
import test from "node:test";
import { keyPathUpdater } from "../src/serverKeyPaths.ts";

const primary = { host: "target", username: "root", port: 22, privateKeyPath: "D:\\keys\\id" };
const jump = { host: "jump", username: "ops", port: 2222, privateKeyPath: "E:\\keys\\id" };
const server = {
  id: "s1", name: "database", authType: "key", ...primary,
  jumpHost: { enabled: true, authType: "key", ...jump },
};
const updates = [
  { serverId: "s1", jumpHost: false, privateKeyPath: "/home/a/.sshStar/target.key", source: primary },
  { serverId: "s1", jumpHost: true, privateKeyPath: "/home/a/.sshStar/jump.key", source: jump },
];

test("login updates the server and independent tab snapshots without changing originals", () => {
  const apply = keyPathUpdater(updates);
  const saved = apply(server);
  assert.equal(saved.privateKeyPath, updates[0].privateKeyPath);
  assert.equal(saved.jumpHost.privateKeyPath, updates[1].privateKeyPath);
  assert.deepEqual(apply(structuredClone(server)), saved);
  assert.equal(server.privateKeyPath, primary.privateKeyPath);
  assert.equal(server.jumpHost.privateKeyPath, jump.privateKeyPath);
  assert.equal(apply(saved), saved);
});

test("a late login cannot replace edited credentials, a disabled jump host or another server", () => {
  const apply = keyPathUpdater(updates);
  for (const edit of [{ username: "other" }, { port: 33 }, { host: "other" }, { authType: "password" }, { privateKeyPath: "/new" }]) {
    const edited = { ...server, ...edit, jumpHost: { ...server.jumpHost, ...edit } };
    assert.equal(apply(edited), edited);
  }
  const copied = { ...server, id: "s2" };
  assert.equal(apply(copied), copied);
  const disabled = { ...server, jumpHost: { ...server.jumpHost, enabled: false } };
  assert.equal(apply(disabled).jumpHost, disabled.jumpHost);
  const moved = { ...server, privateKeyPath: "/new" };
  assert.equal(apply(moved).privateKeyPath, "/new");
  assert.equal(apply(moved).jumpHost.privateKeyPath, updates[1].privateKeyPath);
});

test("existing manual sync updates still work without login metadata", () => {
  const apply = keyPathUpdater([{ serverId: "s1", jumpHost: false, privateKeyPath: "/home/b/.sshStar/target.key" }]);
  assert.equal(apply(server).privateKeyPath, "/home/b/.sshStar/target.key");
  assert.equal(apply(server).jumpHost, server.jumpHost);
});
