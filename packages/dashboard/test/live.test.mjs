import assert from "node:assert/strict";
import { test } from "node:test";
import { backoffDelayMs, createCoalescedRunner, shouldReconnect } from "../src/live.js";

test("backoff doubles from 1s and is capped at 30s (#49)", () => {
  const mid = () => 0.5; // no jitter
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 10].map((a) => backoffDelayMs(a, { random: mid })),
    [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]
  );
  for (let i = 0; i < 50; i++) {
    const d = backoffDelayMs(3);
    assert.ok(d >= 6400 && d <= 9600, String(d));
  }
});

test("no reconnect loop after an auth rejection (1008)", () => {
  assert.equal(shouldReconnect(1008), false);
  assert.equal(shouldReconnect(1006), true);
  assert.equal(shouldReconnect(1011), true);
  assert.equal(shouldReconnect(1000), true);
});

test("a burst of STATE_CHANGED triggers one refresh, a trigger during a run one more", async () => {
  let runs = 0;
  let release;
  const trigger = createCoalescedRunner(
    () => {
      runs += 1;
      return new Promise((r) => (release = r));
    },
    { waitMs: 10 }
  );
  for (let i = 0; i < 20; i++) trigger();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runs, 1);
  trigger();
  trigger();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runs, 1, "no overlapping run");
  release();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(runs, 2, "exactly one follow-up run");
  release();
});
