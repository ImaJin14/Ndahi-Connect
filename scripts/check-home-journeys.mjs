import assert from "node:assert/strict";
import http from "node:http";
import {randomUUID} from "node:crypto";
import {mkdir} from "node:fs/promises";
import {setDefaultResultOrder} from "node:dns";
import {createStaticServer} from "../static-server.mjs";
import {pairingFixture} from "../test/helpers/wifi-pairing-fixture.mjs";
import {seedCatalogue} from "../lib/catalogue.mjs";
import {hashSecret} from "../lib/security.mjs";
import {homePilotTemplate} from "../lib/home-pilot.mjs";
import {uiV2} from "./admin-nav.mjs";

setDefaultResultOrder("ipv4first");
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||"playwright");
const browser=await chromium.launch({headless:true,...(process.env.PLAN_CHROME_PATH?{executablePath:process.env.PLAN_CHROME_PATH}:{})});
const output=process.env.HOME_QA_DIR||"/tmp/ndahi-home-qa";await mkdir(output,{recursive:true});let checks=0;
const listen=server=>new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const stop=server=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
try{
 for(const width of [320,1280]){
  const website=http.createServer(),adminWebsite=http.createServer();await listen(website);await listen(adminWebsite);
  const portal=`http://localhost:${website.address().port}`,admin=`http://localhost:${adminWebsite.address().port}`,gateway="https://connect.home.test/login";
  const fixturePassword=randomUUID(),proofs=new Set(),meters=new Map();let offline=false,ingress="203.0.113.10";
  const meter=v=>{if(!meters.has(v.id+(v.homeMeterId||v.homeGeneration)))meters.set(v.id+(v.homeMeterId||v.homeGeneration),{bytes:0,epoch:v.homeMeterId||v.homeGeneration,connected:false});return meters.get(v.id+(v.homeMeterId||v.homeGeneration));};
  const f=await pairingFixture({origin:portal,now:new Date(),liveClock:true,env:{NDAHI_HOME_ENABLED:"true",NODE_ENV:"test",PAYMENT_MODE:"mock",ADMIN_APP_URL:admin,ALLOWED_ADMIN_ORIGINS:admin,ADMIN_SESSION_SECRET:"home-admin-fixture",CUSTOMER_SESSION_SECONDS:"86400"},router:{
   async beginHomeEnrollment(ch){return {url:gateway,username:ch.id,password:fixturePassword};},
   async verifyHomeEnrollment(ch){if(!proofs.has(ch.id))throw Error("Local sign-in missing");return {challengeId:ch.id,mac:"AA:BB:CC:DD:EE:90",address:"10.20.0.90",hostId:"*h",sessionId:"*s"};},
   async endHomeEnrollment(){return {confirmed:true};},
   async disconnectVoucher(){if(offline)throw Error("Router offline");return {disconnected:true};},
   async readUsage(){return [{voucherId:"v1",usedBytes:20}];},
   async authorizeHome({voucher:v}){if(offline)throw Error("Router offline");meter(v).connected=true;return {...meter(v),generation:v.homeGeneration,base:v.homeAccounting?.base??v.usedBytes,confirmed:true};},
   async readHome(v){if(offline)throw Error("Router offline");return {...meter(v),generation:v.homeGeneration};},
   async revokeHome(v){if(offline)throw Error("Router offline");const reading={...meter(v),generation:v.homeGeneration};meter(v).connected=false;return {confirmed:true,reading};},
  }});
  f.handler.homeService.wake=()=>{};
  const api=f.api.replace("127.0.0.1","localhost");
  const assets=createStaticServer("customer",{apiUrl:api,hotspotLoginUrl:gateway,production:false}),adminAssets=createStaticServer("admin",{apiUrl:api,production:false});
  website.on("request",(req,res)=>assets.emit("request",req,res));adminWebsite.on("request",(req,res)=>adminAssets.emit("request",req,res));
  const context=await browser.newContext({viewport:{width,height:900}}),errors=[];
  await context.addCookies([{name:"customer_session",value:"main",domain:"localhost",path:"/api/account",httpOnly:true,sameSite:"Lax"}]);
  // The Home WISP router pages exist in the v2 portal only (the earlier v1 linking page is retired, owner 2 Dec),
  // so this journey opens v2 on both UI variants. The cookie is per host, so the admin follows: its check goes by the page shown.
  await context.addCookies([{name:"ndahi_ui",value:"v2",domain:"localhost",path:"/",httpOnly:true,sameSite:"Lax"}]);
  await context.addInitScript(()=>{Object.defineProperty(window,"sessionStorage",{get(){throw new DOMException("Blocked","SecurityError");}});});
  await context.addInitScript(()=>{if(window.SubmitEvent)Object.defineProperty(SubmitEvent.prototype,"submitter",{get(){return undefined;}});});
  await context.route("**/*",async route=>{
   const url=route.request().url();
   if(url===gateway){const input=new URLSearchParams(route.request().postData());assert.equal(input.get("password"),fixturePassword);proofs.add(input.get("username"));return route.fulfill({status:302,headers:{location:input.get("dst")},body:""});}
   if([portal,api,admin].includes(new URL(url).origin))return route.continue({headers:{...route.request().headers(),"cf-connecting-ip":ingress}});
   return route.abort("blockedbyclient");
  });
  const page=await context.newPage();page.on("pageerror",e=>errors.push(e.message));page.setDefaultTimeout(15000);
  try{
   // Only Home WISP Unlimited registers or uses a router (owner, 2 Dec). Without one: what it is and Buy; the API refuses to start.
   await f.store.transaction(s=>{seedCatalogue(s,f.now());s.catalogue.mode="unlimited";for(const v of s.vouchers.filter(v=>v.customerId==="c1"))Object.assign(v,{status:"expired",expiresAt:new Date(+f.now()-60000).toISOString()});});
   await page.goto(portal+"/home-router.html");await page.getByRole("heading",{name:"A home router comes with Home WISP Unlimited",exact:true}).waitFor();
   assert.equal(await page.getByRole("link",{name:"Buy Home WISP Unlimited",exact:true}).getAttribute("href"),"/onboarding.html?plan=home-wisp-30d");
   const refused=await f.call("/api/account/home/enroll",{});assert.deepEqual([refused.status,refused.body.code],[403,"HOME_WISP_REQUIRED"]);checks++;
   // Home WISP bought and waiting: register the router through the local sign-in, then the PIN; it starts on the router.
   await f.store.transaction(s=>{s.vouchers.push({id:"hw1",customerId:"c1",planId:"home-wisp-30d",code:"NC-HOME-0001",status:"available",accessType:"home_wisp_unlimited",deviceSlots:1,deviceLimit:1,quotaBytes:null,usedBytes:0,startsOnFirstConnection:true,validityHours:720,createdAt:f.now().toISOString()});});
   await page.goto(portal+"/home-router.html");await page.getByRole("heading",{name:"Register your home router",exact:true}).waitFor();
   await page.getByRole("button",{name:"I've done this — find my router",exact:true}).click();
   await page.getByRole("heading",{name:"Router found",exact:true}).waitFor();await page.locator("#homeWispPin").fill("2468");
   await page.getByRole("button",{name:"Register this router",exact:true}).click();await page.locator(".home-wisp__status").waitFor();
   let s=await f.store.snapshot();assert.deepEqual([s.vouchers.find(v=>v.id==="hw1").status,s.vouchers.find(v=>v.id==="hw1").accessMode],["active","home"]);checks++;
   await f.handler.homeService.run();await page.reload();await page.locator(".home-wisp__pill").getByText("Online",{exact:true}).waitFor();
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,"Home layout must fit the viewport");
   await page.screenshot({path:`${output}/home-${width}.png`,fullPage:true});checks++;
   // It ends: access stops on the router, which stays registered; the page offers Renew.
   await f.store.transaction(s=>{Object.assign(s.vouchers.find(v=>v.id==="hw1"),{expiresAt:new Date(+f.now()-1000).toISOString()});});
   f.advance(65);await f.handler.homeService.run();s=await f.store.snapshot();
   assert.equal(s.homeConnections.filter(h=>h.status==="linked").length,1,"the router stays registered");assert.ok(["expired","revoked"].includes(s.vouchers.find(v=>v.id==="hw1").homeStatus),"access stopped on the router");
   await page.goto(portal+"/home-router.html");await page.locator(".home-wisp__status--ended").getByText("Sharing stopped",{exact:true}).waitFor();
   await page.getByRole("link",{name:"Renew · 50,000 XAF",exact:true}).waitFor();checks++;
   // Away from NDAHI Wi-Fi, the registered router lets the household renew Home WISP, and nothing else.
   const away={address:"198.51.100.90"};
   const other=await f.call("/api/account/plan/purchase",{planId:"unlimited-24h-1",action:"switch",accessMode:"home",requestKey:randomUUID().replaceAll("-","")},away);assert.deepEqual([other.status,other.body.code],[403,"WIFI_REQUIRED"]);
   const renewal=await f.call("/api/account/plan/purchase",{planId:"home-wisp-30d",action:"switch",requestKey:randomUUID().replaceAll("-","")},away);assert.equal(renewal.status,201,JSON.stringify(renewal.body));
   const confirmed=await context.request.post(api+`/api/payments/${renewal.body.payment.id}/confirm`,{headers:{origin:portal,"cf-connecting-ip":away.address},data:{}});assert.equal(confirmed.status(),200);
   offline=true;await f.handler.homeService.run();s=await f.store.snapshot();assert.equal(s.vouchers.filter(v=>v.paymentId===renewal.body.payment.id).length,1,"one bundle, however the router answers");
   offline=false;f.advance(65);await f.handler.homeService.run();await page.goto(portal+"/home-router.html");await page.locator(".home-wisp__pill").getByText("Online",{exact:true}).waitFor();checks++;
   await f.store.transaction(s=>{s.adminUsers.push({id:"home-owner",username:"owner",role:"owner",active:true});s.adminSessions.push({id:"home-admin",userId:"home-owner",role:"owner",tokenHash:hashSecret("home-admin","home-admin-fixture"),csrfToken:"admin-csrf",expiresAt:new Date(+f.now()+3600000).toISOString()});});
   await context.addCookies([{name:"admin_session",value:"home-admin",domain:"localhost",path:"/api/admin",httpOnly:true,sameSite:"Lax"}]);
   await page.goto(admin+"/home-routers.html");
   // The customer portal's UI cookie is shared by host, so the admin may open in v2 either way: go by the page shown.
   await page.locator("#wispRouters, #homeAdminList").first().waitFor();
   if(uiV2 || await page.locator("#wispRouters").count()){
    // Home WISP routers as drawn (canvas: AdminHomeRouters, #340; owner 26 Nov): the
    // router's MAC masked, Reconcile now with its result, no pilot tools here.
    await page.locator("#wispRouters tbody tr").first().waitFor();
    const table=await page.locator("#wispRouters").textContent();
    assert.equal(table.includes("AA:BB:CC:DD:EE:90"),false);assert.match(table,/••:••:••:DD:EE:90/);checks++;
    await page.locator("#reconcileNow").click();await page.locator("#wispLast").getByText(/^Reconciled just now: \d+ subscriptions and routers checked/).waitFor();
    assert.equal(await page.locator("#homePilotImport, #checkHomeReadiness").count(),0);checks++;
    checks++;
   }else{
   await page.locator("#homeAdminList h2").filter({hasText:"Home router"}).waitFor();assert.equal((await page.locator("#homeAdminList").textContent()).includes("AA:BB:CC:DD:EE:90"),false);checks++;
   await page.locator("#homeQueueAge").waitFor();
   await page.route(api+"/api/admin/home/readiness",route=>route.fulfill({status:503,contentType:"application/json",body:JSON.stringify({error:"Synthetic readiness failure"})}));
   await page.locator("#checkHomeReadiness").focus();await page.keyboard.press("Enter");
   await page.locator("#homeAdminMessage").getByText("Synthetic readiness failure",{exact:true}).waitFor();
   assert.equal(await page.locator("#checkHomeReadiness").isEnabled(),true);
   await page.unroute(api+"/api/admin/home/readiness");
   await page.locator("#checkHomeReadiness").click();await page.locator("#homeReadiness").getByRole("heading",{name:"Readiness checks",exact:true}).waitFor();checks++;
   await page.locator("#homePilotFile").setInputFiles({name:"synthetic-pilot.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify({...homePilotTemplate(),evidenceKind:"synthetic"}))});
   await page.locator("#homePilotReason").fill("Synthetic browser fixture; no physical acceptance");
   await page.locator("#homePilotImport button[type=submit]").click();
   await page.locator("#homePilotStatus").getByText("Incomplete or failed checks",{exact:true}).waitFor();checks++;
   }
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,"Home operations must fit the viewport");
   await page.screenshot({path:`${output}/home-admin-${width}.png`,fullPage:true});
   assert.deepEqual(errors,[]);console.log(`PASS ${width}px Home WISP only: no router without it, register and share, ended keeps the router, off-site renewal of Home WISP only, outage/recovery, masked admin view`);
  }finally{await context.close();await f.close();await stop(website);await stop(adminWebsite);}
 }
 console.log(JSON.stringify({checks,result:"passed",screenshots:output,evidence:"Local browser/API with synthetic gateway and mock payment only; no hardware, production network or charge."}));
}finally{await browser.close();}
