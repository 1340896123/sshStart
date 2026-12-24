import { test } from "node:test";
import assert from "node:assert/strict";
import { CloudSyncScheduler } from "../src/cloudSyncScheduler.ts";

const flush = () => new Promise(resolve => setImmediate(resolve));
test("startup runs once, edits coalesce and a busy queue always uses the latest edit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const values = [], events = [];
  let current = 0;
  let release;
  const q = new CloudSyncScheduler(async () => {
    values.push(current);
    if (current === 2) await new Promise(resolve => { release = resolve; });
  }, event => events.push(event?.status));
  q.configure("one");
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(values, [0]);
  current = 1;
  q.edited("conversation");
  t.mock.timers.tick(2500);
  current = 2;
  q.edited("conversation");
  t.mock.timers.tick(2999);
  assert.deepEqual(values, [0]);
  t.mock.timers.tick(1);
  await flush();
  for (current = 3; current <= 5; current++) {
    q.edited("config");
    t.mock.timers.tick(2000);
  }
  assert.deepEqual(values, [0, 2]);
  release();
  await flush();
  t.mock.timers.tick(100000);
  assert.deepEqual(values, [0, 2, 6]);
  assert.equal(events.at(-1), "success");
});

test("retry is bounded, online and manual sync run immediately, disabling cancels pending work", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let tries = 0;
  const q = new CloudSyncScheduler(async () => {
    if (++tries <= 4) throw new Error("offline");
  }, () => {});
  q.configure("one");
  for (const n of [1, 5000, 15000, 60000, 200000]) {
    t.mock.timers.tick(n);
    await flush();
  }
  assert.equal(tries, 4);
  q.online();
  t.mock.timers.tick(1);
  await flush();
  assert.equal(tries, 5);
  q.edited("config");
  await q.sync("one");
  assert.equal(tries, 6);
  q.edited("conversation");
  q.configure("");
  t.mock.timers.tick(100000);
  assert.equal(tries, 6);
});
