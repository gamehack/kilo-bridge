import test from "node:test";
import assert from "node:assert/strict";
import { Bridge } from "../src/bridge.js";

function fixture(overrides = {}) {
  const calls = { claim:0, expiry:0, sessions:0, wakes:0 };
  let rows=[];
  const store={
    async expiredClaims(){calls.expiry++;return [];},
    async claim(){calls.claim++;return null;},
    async sessionsActive(){calls.sessions++;return rows;},
    subscribe(){return null;},
    async unsubscribe(){}
  };
  const bridge=new Bridge({brokerUrl:"https://example.test/broker",bridgeId:"test",pollIntervalMs:10000,brokerIdlePollIntervalMs:60000,claimLeaseSeconds:60,...overrides},store,
    {async health(){}, async streamEvents(_,signal){if (!signal.aborted) await new Promise(r=>signal.addEventListener("abort",r,{once:true}));}},
    {warn(){},info(){},error(){}});
  return {bridge,store,calls,setRows:r=>{rows=r;}};
}
test("broker idle poll is slow only with known idle and healthy state",async()=>{
  const {bridge}=fixture();
  assert.equal(bridge.nextPollInterval(),10000);
  await bridge.tick();
  assert.ok(bridge.nextPollInterval()>=59000);
  bridge.activeSessions.add("native");
  assert.equal(bridge.nextPollInterval(),10000);
  bridge.activeSessions.clear();
  bridge.dbHealthy=false;
  assert.equal(bridge.nextPollInterval(),10000);
});
test("direct database mode retains the normal cadence",async()=>{
  const {bridge}=fixture({brokerUrl:null});
  await bridge.tick();
  assert.equal(bridge.nextPollInterval(),10000);
});
test("expired claims are scanned once across repeated ticks",async()=>{
  const {bridge,calls}=fixture();
  await bridge.tick();await bridge.tick();
  assert.deepEqual(calls,{claim:2,expiry:1,sessions:2,wakes:0});
  bridge.lastExpiryScan=Date.now()-61000;
  await bridge.tick();
  assert.equal(calls.expiry,2);
});
test("uncertain history never wakes reconciliation; active work stays fast",async()=>{
  const {bridge,setRows}=fixture();
  let checked=[];
  setRows([{id:"old",status:"needs_reconciliation",kilo_session_id:"old-native"},{id:"current",status:"running",kilo_session_id:"native"}]);
  bridge.reconcile=async row=>{checked.push(row.id);return true;};
  await bridge.tick();
  assert.deepEqual(checked,["current"]);
  assert.equal(bridge.nextPollInterval(),10000);
  setRows([{id:"old",status:"needs_reconciliation",kilo_session_id:"old-native"}]);
  await bridge.tick();
  assert.ok(bridge.nextPollInterval()>=59000);
});
test("a reconciliation error keeps the fast fallback",async()=>{
  const {bridge,setRows}=fixture();
  setRows([{id:"current",status:"running",kilo_session_id:"native"}]);
  bridge.reconcile=async()=>{throw new Error("temporary");};
  await bridge.tick();
  assert.equal(bridge.nextPollInterval(),10000);
});
test("native SSE only wakes for meaningful active-session events",()=>{
  const {bridge,calls}=fixture();
  bridge.activeSessions.add("native");
  bridge.wake=()=>calls.wakes++;
  bridge.wakeFromSse({payload:{type:"session.idle",properties:{sessionID:"unrelated"}}});
  bridge.wakeFromSse({payload:{type:"session.status",properties:{sessionID:"native",status:{type:"busy"}}}});
  assert.equal(calls.wakes,0);
  bridge.wakeFromSse({payload:{type:"permission.asked",properties:{sessionID:"native"}}});
  bridge.wakeFromSse({payload:{type:"session.idle",properties:{sessionID:"native"}}});
  assert.equal(calls.wakes,1);
});
async function eventually(predicate){
  const deadline=Date.now()+2000;
  while(Date.now()<deadline){if(predicate())return;await new Promise(r=>setTimeout(r,5));}
  assert.fail("scheduler condition not reached");
}
test("wakeups while busy are coalesced",async t=>{
  const {bridge,store,calls}=fixture();
  t.after(()=>bridge.stop());
  let release;
  store.claim=async()=>{calls.claim++;if(calls.claim===1)await new Promise(r=>{release=r;});return null;};
  await bridge.start();await eventually(()=>Boolean(release));
  bridge.wake();bridge.wake();assert.equal(bridge.pendingWake,true);
  release();await eventually(()=>!bridge.wakeRunning&&!bridge.pendingWake);
  assert.equal(calls.claim,2);
});
