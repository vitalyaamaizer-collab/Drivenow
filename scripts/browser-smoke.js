import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import assert from "node:assert/strict";

async function freePort() {
  const s=net.createServer();
  await new Promise((ok,fail)=>s.listen(0,"127.0.0.1",ok).once("error",fail));
  const port=s.address().port;
  await new Promise(ok=>s.close(ok));
  return port;
}
const dir=await mkdtemp(path.join(tmpdir(),"topavto-browser-"));
const port=await freePort(), base=`http://127.0.0.1:${port}`;
const adminEmail="browser-admin@example.test", adminPassword="browser-admin-password-123";
const server=spawn(process.execPath,["src/server.js"],{cwd:process.cwd(),env:{
  ...process.env,NODE_ENV:"development",PORT:String(port),AUTH_RATE_LIMIT:"100",
  DATABASE_FILE:path.join(dir,"browser.sqlite"),PRIVATE_UPLOADS_DIR:path.join(dir,"uploads"),
  JWT_SECRET:"browser-test-secret-that-is-longer-than-thirty-two-characters",
  ADMIN_EMAIL:adminEmail,ADMIN_PASSWORD:adminPassword
},stdio:["ignore","pipe","pipe"]});
let output="";
server.stdout.on("data",x=>output+=x.toString());server.stderr.on("data",x=>output+=x.toString());
let browser;
try {
  let ready=false;
  for(let i=0;i<80;i++){
    if(server.exitCode!==null)break;
    try{if((await fetch(base+"/api/health")).ok){ready=true;break}}catch{}
    await new Promise(r=>setTimeout(r,150));
  }
  assert.ok(ready,"server did not start: "+output);
  browser=await chromium.launch({headless:true});
  const mobile=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:1,isMobile:true,hasTouch:true});
  const errors=[];
  mobile.on("pageerror",e=>errors.push(e.message));
  await mobile.goto(base+"/",{waitUntil:"networkidle"});
  await mobile.locator("#cars .car").first().waitFor();
  assert.ok(await mobile.locator("#cars .car").count()>=6);
  const dimensions=await mobile.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth}));
  assert.ok(dimensions.scrollWidth<=dimensions.width+1,"mobile horizontal overflow: "+JSON.stringify(dimensions));

  await mobile.locator("#accountBtn").click();
  await mobile.locator('[data-auth="register"]').click();
  await mobile.locator("#authName").fill("Browser Test Client");
  await mobile.locator("#authPhone").fill("+79991112233");
  await mobile.locator("#authPassword").fill("browser-customer-password-123");
  await mobile.locator("#authSubmit").click();
  await mobile.waitForFunction(()=>document.querySelector("#accountBtn")?.textContent.includes("Browser"),null,{timeout:10000});
  await mobile.reload({waitUntil:"networkidle"});
  await mobile.waitForFunction(()=>document.querySelector("#accountBtn")?.textContent.includes("Browser"),null,{timeout:10000});
  await mobile.locator('[data-page="profilePage"]').click();
  await mobile.locator("#profileName").waitFor();
  assert.equal(await mobile.locator("#profileName").inputValue(),"Browser Test Client");

  await mobile.locator('[data-page="fleetPage"]').click();
  await mobile.locator("#cars .car").first().locator("[data-car]").click();
  const start=new Date();start.setDate(start.getDate()+10);
  const end=new Date(start);end.setDate(end.getDate()+2);
  const fmt=d=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
  await mobile.locator("#startDate").fill(fmt(start));
  await mobile.locator("#endDate").fill(fmt(end));
  await mobile.locator("#sendBooking").click();
  await mobile.locator("#bookingsPage.active .booking").first().waitFor({timeout:10000});
  assert.match(await mobile.locator("#bookingsPage").innerText(),/Browser Test Client/);

  const admin=await browser.newPage({viewport:{width:1365,height:900}});
  admin.on("pageerror",e=>errors.push(e.message));
  await admin.goto(base+"/admin.html",{waitUntil:"networkidle"});
  await admin.locator("#email").fill(adminEmail);
  await admin.locator("#password").fill(adminPassword);
  await admin.locator("#loginForm button").click();
  await admin.locator("#app:not(.hidden)").waitFor({timeout:10000});
  await admin.locator("#metrics .metric").first().waitFor();
  assert.match(await admin.locator("#adminEmail").innerText(),/browser-admin@example.test/);
  const cookies=await admin.context().cookies(base + "/api");
  const adminCookie=cookies.find(c=>c.name==="drivenow_staff_session");
  const customerCookie=(await mobile.context().cookies(base + "/api")).find(c=>c.name==="drivenow_customer_session");
  assert.ok(adminCookie?.httpOnly,"admin cookie must be HttpOnly");
  assert.ok(customerCookie?.httpOnly,"customer cookie must be HttpOnly");
  assert.deepEqual(errors,[],"browser JavaScript errors");
  console.log(JSON.stringify({result:"passed",mobile:dimensions,customerRegistration:true,sessionSurvivesReload:true,booking:true,adminLogin:true,httpOnlyCookies:true,pageErrors:errors},null,2));
} catch(e) {
  console.error("TopAvto browser smoke failed:",e);
  console.error(output);
  process.exitCode=1;
} finally {
  if(browser)await browser.close();
  server.kill("SIGTERM");
  await new Promise(r=>{if(server.exitCode!==null)r();else server.once("exit",r);setTimeout(r,1500)});
  await rm(dir,{recursive:true,force:true});
}
