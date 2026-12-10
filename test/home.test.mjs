import test from "node:test";
import assert from "node:assert/strict";
import { blank, createStore } from "../lib/api/state.mjs";
import { ensureHome, reserveHomeLink, requestHomeMode, homePaymentFields, homeView, applyHomeUsage, queueHome } from "../lib/home.mjs";
import { createRouterCommandProcessor, enqueueRouterCommand } from "../lib/router-queue.mjs";
import { routerVoucherPayload } from "../lib/routeros.mjs";
import { createHomeService } from "../lib/home-service.mjs";
import { reservePurchase } from "../lib/domain/purchases.mjs";
import { createRouterReconciler } from "../lib/router-reconciliation.mjs";
const at=new Date("2030-01-01T12:00:00Z"),mac="AA:BB:CC:DD:EE:99";
// Only Home WISP Unlimited goes through a router (owner, 2 Dec): the router machinery is tested on it,
// with a finite allowance where a test needs quota accounting.
const voucher=(more={})=>({id:"v1",customerId:"c1",planId:"daily",accessType:"home_wisp_unlimited",code:"NC-AAAA-1111",status:"active",quotaBytes:1000,usedBytes:20,deviceLimit:3,activatedAt:at.toISOString(),expiresAt:new Date(+at+86400000).toISOString(),...more});
function state(){const s=blank();s.customers.push({id:"c1",phone:"670050001"},{id:"c2",phone:"670050002"});s.networkSetup={connections:{router:{mode:"live",revision:"r1"}},runtimeRouterEnabled:true};return s;}
function challenge(s,id="ch1",customerId="c1"){ensureHome(s).homeChallenges.push({id,customerId,sessionId:"s1",status:"ready",expiresAt:new Date(+at+120000).toISOString(),routerRevision:"r1"});return {challengeId:id,mac,address:"10.20.0.9",hostId:"*h1",sessionId:"*s1"};}
function link(s){return reserveHomeLink(s,"c1",challenge(s),"ch1","My home",at);}
// A Home WISP Unlimited bundle bought and waiting for its router: what registering a router needs.
function wisp(s,customerId="c1"){s.vouchers.push({id:"w-"+customerId,customerId,planId:"home-wisp-30d",accessType:"home_wisp_unlimited",status:"available",quotaBytes:null,usedBytes:0,startsOnFirstConnection:true});}
async function fixture({fail=false}={}){
 const store=createStore({persistent:false}),calls=[],meter={bytes:0,epoch:null,connected:false};let clock=at,offline=fail;
 await store.transaction(s=>{Object.assign(s,state());s.vouchers.push(voucher());link(s);});
 const router={
  async disconnectVoucher(id){calls.push(["direct.revoke",id]);if(offline)throw Error("offline");return {disconnected:true};},
  async readUsage(){return [{voucherId:"v1",usedBytes:20}];},
  async authorizeHome({voucher:v}){calls.push(["home.authorize",v.homeGeneration]);if(offline)throw Error("offline");if(meter.epoch&&meter.epoch!==(v.homeMeterId||v.homeGeneration))meter.bytes=0;meter.epoch=v.homeMeterId||v.homeGeneration;meter.connected=true;return {...meter,generation:v.homeGeneration,base:v.usedBytes,confirmed:true};},
  async readHome(v){return {...meter,generation:v.homeGeneration};},
  async revokeHome(v){calls.push(["home.revoke",v.homeGeneration]);const reading={...meter,generation:v.homeGeneration};meter.connected=false;return {confirmed:true,reading};},
 };
 const service=createHomeService({store,router,env:{NDAHI_HOME_ENABLED:"true"},now:()=>clock});
 return {store,calls,meter,service,router,setOffline(v){offline=v;},advance(ms=60001){clock=new Date(+clock+ms);}};
}

test("additive state defaults to direct without altering existing allowance",()=>{const s=state();s.vouchers.push(voucher());const original=structuredClone(s.vouchers[0]);assert.equal(homeView(s,"c1",at,false).accessMode,"direct");assert.deepEqual(s.vouchers[0],original);});
test("one-use enrollment rejects replay, expired proof and cross-account claims",()=>{
 const s=state(),proof=challenge(s);wisp(s,"c1");wisp(s,"c2");reserveHomeLink(s,"c1",proof,"ch1","Router",at);
 assert.throws(()=>reserveHomeLink(s,"c1",proof,"ch1","Router",at),{code:"HOME_PROOF_REQUIRED"});
 const foreign=challenge(s,"ch2","c2");assert.throws(()=>reserveHomeLink(s,"c2",foreign,"ch2","Router",at),{code:"HOME_ALREADY_LINKED"});
 const late=challenge(s,"ch3","c2");assert.throws(()=>reserveHomeLink(s,"c2",late,"ch3","Router",new Date(+at+121000)),{code:"HOME_PROOF_REQUIRED"});
 assert.equal(s.homeConnections.length,1);
});
test("two concurrent household claims have exactly one winner",async()=>{
 const store=createStore({persistent:false});await store.transaction(s=>{Object.assign(s,state());wisp(s,"c1");wisp(s,"c2");challenge(s,"a","c1");challenge(s,"b","c2");});
 const results=await Promise.allSettled(["c1","c2"].map((id,index)=>store.transaction(s=>reserveHomeLink(s,id,{challengeId:index?"b":"a",mac,address:"10.20.0.9",hostId:"*h",sessionId:"*s"},index?"b":"a","Home",at))));
 assert.equal(results.filter(r=>r.status==="fulfilled").length,1);assert.equal((await store.snapshot()).homeConnections.length,1);
});
test("direct-to-home revokes before activation and preserves used allowance and calendar expiry",async()=>{
 const f=await fixture();const original=(await f.store.snapshot()).vouchers[0];
 await f.store.transaction(s=>requestHomeMode(s,"c1","v1","home",at));
 assert.equal((await f.store.snapshot()).vouchers[0].accessMode,undefined);
 await f.service.run();const s=await f.store.snapshot(),v=s.vouchers[0];
 assert.equal(v.accessMode,"home");assert.equal(v.usedBytes,20);assert.equal(v.quotaBytes,original.quotaBytes);assert.equal(v.expiresAt,original.expiresAt);
 assert.equal(v.homeStatus,"connected");assert.equal(s.homeOperations[0].status,"processed");assert.deepEqual(f.calls.map(c=>c[0]),["direct.revoke","home.authorize"]);
});
test("router outage retains entitlement and retries without authorizing or charging twice",async()=>{
 const f=await fixture({fail:true});await f.store.transaction(s=>requestHomeMode(s,"c1","v1","home",at));
 await f.service.run();let s=await f.store.snapshot();assert.ok(["retry","queued"].includes(s.homeOperations[0].status),"waits to retry (the Home WISP reconcile may queue it again)");assert.equal(s.homeOperations[0].errorCode,"HOME_ROUTER_UNAVAILABLE");assert.equal(s.vouchers[0].usedBytes,20);assert.equal(f.calls.some(c=>c[0]==="home.authorize"),false);
 f.setOffline(false);f.advance();await f.service.run();s=await f.store.snapshot();assert.equal(s.vouchers.length,1);assert.equal(s.vouchers[0].homeStatus,"connected");assert.equal(s.payments.length,0);
});
test("one measured allowance covers household traffic; repeated observations never double-count",async()=>{
 const f=await fixture();await f.store.transaction(s=>requestHomeMode(s,"c1","v1","home",at));await f.service.run();
 f.meter.bytes=120;f.advance(15001);await f.service.run();f.advance(15001);await f.service.run();let s=await f.store.snapshot();assert.equal(s.vouchers[0].usedBytes,140);
 f.meter.bytes=200;f.advance(15001);await f.service.run();s=await f.store.snapshot();assert.equal(s.vouchers[0].usedBytes,220);assert.equal(s.homeUsageObservations.filter(o=>o.type==="usage.high_water").length,1);
 assert.ok(s.homeOperations.length<=2,"refresh reuses a bounded durable job rather than adding a heartbeat row");
});
test("a counter going backwards within one epoch, or another generation's reading, still fails closed without resetting balance",async()=>{
 const f=await fixture();await f.store.transaction(s=>requestHomeMode(s,"c1","v1","home",at));await f.service.run();f.meter.bytes=100;f.advance(15001);await f.service.run();
 f.meter.bytes=0;f.advance(15001);await f.service.run();const s=await f.store.snapshot();assert.equal(s.vouchers[0].usedBytes,120);assert.equal(s.vouchers[0].homeStatus,"accounting_review");assert.equal(f.meter.connected,false);assert.equal(s.homeOperations.at(-1).status,"needs_review");
 assert.equal(s.homeUsageObservations.some(o=>o.type==="accounting.epoch_rebased"),false);
 const t=state(),v=voucher({accessMode:"home",homeGeneration:"g",usedBytes:120,homeAccounting:{base:20,raw:100,epoch:"e"}});t.vouchers.push(v);
 assert.throws(()=>applyHomeUsage(t,v,{bytes:150,epoch:"e",generation:"other"},at),{code:"HOME_ACCOUNTING_REVIEW"});
 assert.throws(()=>applyHomeUsage(t,v,{bytes:150,epoch:null,generation:"other"},at),{code:"HOME_ACCOUNTING_REVIEW"},"a restart never explains another generation");
 assert.deepEqual(v.homeAccounting,{base:20,raw:100,epoch:"e"});assert.equal(v.usedBytes,120);
});
test("a main-router reboot rebases the ledger and the household reconnects by itself (#746)",async()=>{
 const f=await fixture();await f.store.transaction(s=>requestHomeMode(s,"c1","v1","home",at));await f.service.run();
 f.meter.bytes=100;f.advance(15001);await f.service.run();
 let s=await f.store.snapshot();const read=s.vouchers[0].lastUsageSyncAt,expires=s.vouchers[0].expiresAt,meterEpoch=s.vouchers[0].homeMeterId||s.vouchers[0].homeGeneration;
 assert.equal(s.vouchers[0].usedBytes,120);
 // The allowance the router is given when it is authorized again: quota minus the ledger's base.
 const armed=[],authorize=f.router.authorizeHome;f.router.authorizeHome=async(input)=>{armed.push(structuredClone(input.voucher.homeAccounting));return authorize(input);};
 // The reboot: the in-memory epoch is gone, the household's session dropped, and the counters lost what wasn't saved.
 Object.assign(f.meter,{epoch:null,connected:false,bytes:60});f.advance(15001);await f.service.run();
 s=await f.store.snapshot();let v=s.vouchers[0];
 assert.equal(v.usedBytes,120,"recorded usage is kept, never reset");assert.equal(v.homeStatus,"connected");assert.equal(f.meter.connected,true);assert.equal(f.meter.epoch,meterEpoch);
 assert.deepEqual({base:v.homeAccounting.base,raw:v.homeAccounting.raw,epoch:v.homeAccounting.epoch},{base:60,raw:60,epoch:meterEpoch});
 assert.deepEqual(armed.map(l=>[l.base,l.raw,l.epoch]),[[60,60,null]],"authorized again from the rebased ledger: the router allows 1000-60 on a counter at 60, i.e. the 880 left");
 assert.equal(s.homeOperations.some(o=>o.status==="needs_review"),false);assert.equal(s.payments.length,0);assert.equal(v.expiresAt,expires);
 const rebased=s.homeUsageObservations.filter(o=>o.type==="accounting.epoch_rebased");
 assert.equal(rebased.length,1);
 assert.deepEqual({previousEpoch:rebased[0].previousEpoch,epoch:rebased[0].epoch,previousRaw:rebased[0].previousRaw,raw:rebased[0].raw,usedBytes:rebased[0].usedBytes,uncountedFrom:rebased[0].uncountedFrom,countersKept:rebased[0].countersKept,voucherId:rebased[0].voucherId},
  {previousEpoch:meterEpoch,epoch:null,previousRaw:100,raw:60,usedBytes:120,uncountedFrom:read,countersKept:false,voucherId:"v1"});
 // Later usage counts from the rebased reading, once.
 f.meter.bytes=160;f.advance(15001);await f.service.run();f.advance(15001);await f.service.run();
 s=await f.store.snapshot();v=s.vouchers[0];assert.equal(v.usedBytes,220);assert.equal(v.homeStatus,"connected");
 assert.equal(s.homeUsageObservations.filter(o=>o.type==="accounting.epoch_rebased").length,1);
});
test("a restart that kept the counters counts them; NDAHI arming the epoch isn't another restart",()=>{
 const s=state(),v=voucher({accessMode:"home",homeGeneration:"g",usedBytes:120,homeAccounting:{base:20,raw:100,epoch:"g"}});s.vouchers.push(v);
 applyHomeUsage(s,v,{bytes:130,epoch:null,generation:"g"},at);
 assert.equal(v.usedBytes,150);assert.deepEqual([v.homeAccounting.base,v.homeAccounting.raw,v.homeAccounting.epoch],[20,130,null]);
 assert.equal(s.homeUsageObservations.at(-1).countersKept,true);
 // The worker arms this meter's epoch on the same counters.
 applyHomeUsage(s,v,{bytes:140,epoch:"g",generation:"g"},new Date(+at+15000));
 assert.equal(v.usedBytes,160);assert.equal(v.homeAccounting.epoch,"g");
 assert.equal(s.homeUsageObservations.filter(o=>o.type==="accounting.epoch_rebased").length,1);
 // Unarmed, a counter going backwards is not a restart.
 const u=voucher({accessMode:"home",homeGeneration:"g",usedBytes:150,homeAccounting:{base:20,raw:130,epoch:null}});
 assert.throws(()=>applyHomeUsage(s,u,{bytes:0,epoch:null,generation:"g"},at),{code:"HOME_ACCOUNTING_REVIEW"});
});
test("a bundle that ends after a reboot is cut off with its usage, not held for review (#746)",async()=>{
 const f=await fixture();await f.store.transaction(s=>requestHomeMode(s,"c1","v1","home",at));await f.service.run();
 f.meter.bytes=100;f.advance(15001);await f.service.run();
 Object.assign(f.meter,{epoch:null,connected:false,bytes:100});f.advance(86400001);await f.service.run();
 const s=await f.store.snapshot();
 assert.equal(s.vouchers[0].homeStatus,"revoked");assert.equal(s.vouchers[0].usedBytes,120);
 assert.equal(s.homeUsageObservations.filter(o=>o.type==="authorization.cutoff_confirmed" && o.reason==="expired").length,1);
 assert.equal(s.homeOperations.some(o=>o.status==="needs_review"),false);
});
test("only Home WISP Unlimited registers or uses a router; it never leaves the router (owner, 2 Dec)",()=>{
 // No Home WISP: no router can be registered, whatever else the account has, finished or archived bundles included.
 const s=state();s.vouchers.push(voucher({accessType:undefined}),voucher({id:"v2",accessType:"personal_unlimited"}),voucher({id:"v3",status:"expired"}),voucher({id:"v4",status:"archived"}));
 assert.throws(()=>link(s),{code:"HOME_WISP_REQUIRED"});
 // With one waiting, the router registers; other bundles still can't go through it.
 wisp(s);link(s);
 assert.throws(()=>requestHomeMode(s,"c1","v2","home",at),{code:"HOME_BUNDLE_UNAVAILABLE"});
 s.vouchers.find(v=>v.id==="v3").status="active";s.vouchers.find(v=>v.id==="v3").accessType=undefined;
 assert.throws(()=>requestHomeMode(s,"c1","v3","home",at),{code:"HOME_BUNDLE_UNAVAILABLE",message:"Only Home WISP Unlimited works through a home router."});
 s.vouchers.push(voucher({id:"v5"}));assert.throws(()=>requestHomeMode(s,"c1","v5","direct",at),{code:"HOME_BUNDLE_UNAVAILABLE"},"Home WISP stays on its router");
 assert.equal(s.homeOperations.length,0);
});
test("a registered router stays after Home WISP ends; it can't be replaced until the customer renews",()=>{
 const s=state();s.vouchers.push(voucher({expiresAt:new Date(+at-1000).toISOString()}));wisp(s);link(s);
 s.vouchers.splice(s.vouchers.findIndex(v=>v.id==="w-c1"),1);
 const view=homeView(s,"c1",at,true);
 assert.equal(view.link.name,"My home");assert.equal(view.homeWisp,null);assert.equal(view.homeWispEndedAt,new Date(+at-1000).toISOString());
 const proof=challenge(s,"new");proof.mac="AA:BB:CC:DD:EE:88";
 assert.throws(()=>reserveHomeLink(s,"c1",proof,"new","Replacement",at),{code:"HOME_WISP_REQUIRED"});
 wisp(s);assert.equal(reserveHomeLink(s,"c1",proof,"new","Replacement",at).status,"reserved");
});
test("replacement revokes old authorization, retains usage/expiry and binds one new generation",async()=>{
 const f=await fixture();await f.store.transaction(s=>requestHomeMode(s,"c1","v1","home",at));await f.service.run();f.meter.bytes=80;
 let replacement;
 await f.store.transaction(s=>{const proof=challenge(s,"new");proof.mac="AA:BB:CC:DD:EE:88";replacement=reserveHomeLink(s,"c1",proof,"new","Replacement",at);});
 await f.service.run();let s=await f.store.snapshot();assert.equal(s.vouchers[0].usedBytes,100);assert.equal(s.homeConnections.filter(h=>h.status==="linked").length,1);assert.equal(s.customers[0].homeConnectionId,replacement.id);assert.equal(f.meter.connected,true);
 f.meter.bytes=0;f.advance(15001);await f.service.run();s=await f.store.snapshot();assert.equal(s.vouchers[0].usedBytes,100);assert.equal(s.vouchers[0].homeGeneration,replacement.generation);assert.equal(s.vouchers[0].homeStatus,"connected");
});
test("a renewal asked for a router is bought for the customer's own devices; active-with-data stays protected",()=>{
 const s=state();s.vouchers.push(voucher({usedBytes:1000,accessType:undefined}));
 const options={clock:()=>at,provider:"mock",accountCustomerId:"c1",requester:{ip:"198.51.100.2"},homeEnabled:true};
 const first=reservePurchase(s,{planId:"daily",action:"renew",accessMode:"home",requestKey:"a".repeat(32)},options);assert.equal(first.status,201);assert.equal(first.payment.accessMode,"direct","only Home WISP goes through a router");
 const duplicate=reservePurchase(s,{planId:"daily",action:"renew",requestKey:"a".repeat(32)},options);assert.equal(duplicate.status,200);assert.equal(s.payments.length,1);
 const active=state();active.vouchers.push(voucher({accessType:undefined}));assert.equal(reservePurchase(active,{planId:"daily",action:"renew",accessMode:"home"},options).body.code,"ACTIVE_BUNDLE_EXISTS");
});
test("any bundle other than Home WISP is bought for the customer's own devices, even asked for a router",()=>{
 const s=state();assert.deepEqual(homePaymentFields(s,s.customers[0],"home",true),{accessMode:"direct"});wisp(s);link(s);
 assert.deepEqual(homePaymentFields(s,s.customers[0],"home",true),{accessMode:"direct"});assert.throws(()=>homePaymentFields(s,s.customers[0],"router",true),{code:"HOME_INVALID_MODE"});
});
test("legacy reconciliation cannot reenable direct credentials for home or switching entitlements",async()=>{
 const store=createStore({persistent:false});await store.transaction(s=>{s.vouchers.push(voucher({accessMode:"home"}),voucher({id:"v2",accessTransitionId:"pending"}));});
 await createRouterReconciler({store,router:{readState:async()=>({vouchers:[]})},now:()=>at})();assert.equal((await store.snapshot()).routerCommands.length,0);
});
test("finite native-quota observation exhausts without modifying validity; unlimited remains unbounded",()=>{
 const s=state(),v=voucher({accessMode:"home",homeGeneration:"g",homeAccounting:{base:20,raw:0,epoch:"e"}});s.vouchers.push(v);
 applyHomeUsage(s,v,{bytes:980,epoch:"e",generation:"g"},at);assert.equal(v.status,"exhausted");assert.equal(v.usedBytes,1000);assert.equal(v.expiresAt,voucher().expiresAt);
 const u=voucher({quotaBytes:null,homeGeneration:"g",homeAccounting:{base:0,raw:0,epoch:"e"}});applyHomeUsage(s,u,{bytes:1e12,epoch:"e",generation:"g"},at);assert.equal(u.status,"active");
});

test("confirmed quota cutoff records final usage once and does not queue terminal households forever", async () => {
 const f=await fixture();await f.store.transaction(s=>requestHomeMode(s,"c1","v1","home",at));await f.service.run();
 const expires=(await f.store.snapshot()).vouchers[0].expiresAt;
 f.meter.bytes=1000;f.advance();await f.service.run();
 let state=await f.store.snapshot();assert.equal(state.vouchers[0].homeStatus,"exhausted");
 assert.equal(state.vouchers[0].usedBytes,1020);assert.equal(state.vouchers[0].expiresAt,expires);
 assert.equal(f.meter.connected,false);
 assert.equal(state.homeUsageObservations.filter(o=>o.type==="authorization.cutoff_confirmed").length,1);
 const operations=state.homeOperations.length;f.advance();await f.service.run();state=await f.store.snapshot();
 assert.equal(state.homeOperations.length,operations);
 assert.equal(state.homeUsageObservations.filter(o=>o.type==="authorization.cutoff_confirmed").length,1);
});

test("an unconfirmed native revocation never becomes a successful cutoff observation", async () => {
 const f=await fixture();await f.store.transaction(s=>requestHomeMode(s,"c1","v1","home",at));await f.service.run();
 f.router.revokeHome=async()=>({confirmed:false});f.meter.bytes=1000;f.advance();await f.service.run();
 const state=await f.store.snapshot();
 assert.equal(state.homeUsageObservations.some(o=>o.type==="authorization.cutoff_confirmed"),false);
 assert.equal(state.vouchers[0].homeStatus,"activation_pending");
 assert.equal(state.homeOperations.some(o=>o.status==="retry"),true);
});

test("direct usage after Home includes the durable offset and ignores obsolete direct readings in Home mode",async()=>{
 const store=createStore({persistent:false});await store.transaction(s=>{s.vouchers.push(voucher({usedBytes:65,directUsageOffset:45}),voucher({id:"v2",accessMode:"home",usedBytes:200}));enqueueRouterCommand(s,{action:"sync_usage"},()=>at);});
 const processor=createRouterCommandProcessor({store,now:()=>at,router:{readUsage:async()=>[{voucherId:"v1",usedBytes:40},{voucherId:"v2",usedBytes:700}]}});
 await processor.process();const s=await store.snapshot();assert.equal(s.vouchers[0].usedBytes,85);assert.equal(s.vouchers[1].usedBytes,200);
});
