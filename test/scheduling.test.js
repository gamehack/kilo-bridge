import test from "node:test";
import assert from "node:assert/strict";
import { Bridge } from "../src/bridge.js";

function makeBridge() {
  const calls = { claim: 0, expired: 0, sessions: 0, wakes: 0 };
  const config = { pollIntervalMs: 10000, idlePollIntervalMs: 60000, claimLeaseSeconds: 60, bridgeId: "test" };
  const store = {
    async expiredClaims() { calls.expired++; return []; },
    async claim() { calls.claim++; return null; },
    async sessionsActive() { calls.sessions++; return []; }
  };
  const bridge = new Bridge(config, store, {}, { info(){}, warn(){}, error(){} });
  return { bridge, calls, store };
}

test("idle cadence is slow only with a subscribed Realtime channel", () => {
  const { bridge } = makeBridge();
  assert.equal(bridge.nextPollInterval(), 10000);
  bridge.realtimeReady = true;
  assert.equal(bridge.nextPollInterval(), 60000);
  bridge.activeSessions.add("ses_active");
  assert.equal(bridge.nextPollInterval(), 10000);
  bridge.activeSessions.clear();
  bridge.realtimeReady = false;
  assert.equal(bridge.nextPollInterval(), 10000);
});

test("unrelated or noisy native events do not wake the database", () => {
  const { bridge, calls } = makeBridge();
  bridge.wake = () => calls.wakes++;
  bridge.wakeFromSse({payload:{type:"session.idle",properties:{sessionID:"ses_other"}}});
  bridge.activeSessions.add("ses_active");
  bridge.wakeFromSse({payload:{type:"session.status",properties:{sessionID:"ses_active",status:{type:"busy"}}}});
  assert.equal(calls.wakes, 0);
  bridge.wakeFromSse({payload:{type:"permission.asked",properties:{sessionID:"ses_active"}}});
  bridge.wakeFromSse({payload:{type:"session.idle",properties:{sessionID:"ses_active"}}});
  assert.equal(calls.wakes, 1);
});

test("repeated wake cycles do not repeatedly PATCH expired claims", async () => {
  const { bridge, calls } = makeBridge();
  await bridge.tick();
  await bridge.tick();
  assert.deepEqual(calls, { claim:2, expired:1, sessions:2, wakes:0 });
});

test("active session reconciliation keeps fast polling; terminal sessions do not", async () => {
  const { bridge, store } = makeBridge();
  bridge.realtimeReady = true;
  store.sessionsActive = async () => [{id:"s",kilo_session_id:"ses_active"}];
  bridge.reconcile = async () => true;
  await bridge.tick();
  assert.equal(bridge.nextPollInterval(),10000);
  bridge.reconcile = async () => false;
  await bridge.tick();
  assert.equal(bridge.nextPollInterval(),60000);
});

test("wake during a busy tick is retained", () => {
  const { bridge } = makeBridge();
  bridge.busy = true;
  bridge.wake();
  assert.equal(bridge.pendingWake,true);
});
