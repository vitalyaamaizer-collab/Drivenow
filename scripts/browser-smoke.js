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
  const [contractPage]=await Promise.all([mobile.waitForEvent("popup"),mobile.locator('[data-contract]').first().click()]);
  await contractPage.locator("#printContract").waitFor({timeout:10000});
  assert.match(await contractPage.locator(".print-hint").innerText(),/Сохранить в Файлы/);
  assert.ok((await contractPage.locator("link[rel=stylesheet]").getAttribute("href")).includes("contract.css"));
  await contractPage.close();

  const admin=await browser.newPage({viewport:{width:1365,height:900}});
  admin.on("pageerror",e=>errors.push(e.message));
  await admin.goto(base+"/admin.html",{waitUntil:"networkidle"});
  await admin.locator("#email").fill(adminEmail);
  await admin.locator("#password").fill(adminPassword);
  await admin.locator("#loginForm button").click();
  await admin.locator("#app:not(.hidden)").waitFor({timeout:10000});
  await admin.locator("#metrics .metric").first().waitFor();
  assert.match(await admin.locator("#adminEmail").innerText(),/browser-admin@example.test/);

  const staffCreated=await admin.evaluate(async()=>{
    const r=await fetch("/api/admin/staff",{method:"POST",headers:{"Content-Type":"application/json","X-TopAvto-Portal":"staff"},body:JSON.stringify({name:"Browser Test Manager",email:"browser-manager@example.test",password:"TopAvto-Manager-Temp-123",staffRole:"manager"})});
    return {status:r.status,body:await r.json()};
  });
  assert.equal(staffCreated.status,201,"admin must be able to provision a manager account");

  const staffContext=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const staff=await staffContext.newPage();
  staff.on("pageerror",e=>errors.push(e.message));
  await staff.goto(base+"/operations.html",{waitUntil:"networkidle"});
  await staff.locator("#staffLoginEmail").fill("browser-manager@example.test");
  await staff.locator("#staffLoginPassword").fill("TopAvto-Manager-Temp-123");
  await staff.locator("#staffLoginForm button[type=submit]").click();
  await staff.waitForLoadState("networkidle");
  await staff.locator("#staffPasswordForm").waitFor();
  await staff.locator("#staffCurrentPassword").fill("TopAvto-Manager-Temp-123");
  await staff.locator("#staffNewPassword").fill("TopAvto-Manager-Long-456");
  await staff.locator("#staffConfirmPassword").fill("TopAvto-Manager-Long-456");
  await staff.locator("#staffPasswordForm button[type=submit]").click();
  await staff.waitForLoadState("networkidle");
  await staff.locator('[data-tab="operations"]:not(.hidden)').waitFor({timeout:10000});
  const staffDimensions=await staff.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth}));
  assert.ok(staffDimensions.scrollWidth<=staffDimensions.width+1,"staff mobile horizontal overflow: "+JSON.stringify(staffDimensions));
  await staff.locator('[data-tab="operations"]').click();
  await staff.locator("#operationRows").waitFor();
  await staff.waitForTimeout(500);
  console.log("Staff operation list:",await staff.locator("#operationRows").innerText());
  const operationCard=staff.locator("#operationRows .item").filter({hasText:"Browser Test Client"}).first();
  await operationCard.waitFor({timeout:10000});
  await operationCard.getByRole("button",{name:"Оформить выдачу"}).click();
  await staff.locator("#damageType").selectOption("scratch");
  const diagram=await staff.locator("#damageDiagram").boundingBox();
  await staff.mouse.click(diagram.x+diagram.width*0.5,diagram.y+diagram.height*0.2);
  assert.equal(await staff.locator("#damageMarkerList span").count(),1);
  await staff.locator("#inspectionPhoto").setInputFiles([
    {name:"front.png",mimeType:"image/png",buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0X8AAAAASUVORK5CYII=","base64")},
    {name:"side.png",mimeType:"image/png",buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0X8AAAAASUVORK5CYII=","base64")}
  ]);
  assert.equal(await staff.locator("#inspectionPhotoPreview img").count(),2);
  await staff.locator("#inspectionKm").fill("45000");
  await staff.locator("#inspectionFuel").fill("85");
  await staff.locator("#inspectionSigner").fill("Тестовый менеджер");
  await staff.locator("#inspectionSignature").fill("Тестовый менеджер");
  await staff.locator("#inspectionSubmit").click();
  await staff.locator("#inspectionDialog.open").waitFor({state:"hidden",timeout:10000});
  await staff.locator("#operationRows").locator("p.muted").filter({hasText:"handover: 45000 км"}).waitFor({timeout:10000});
  const handoverCard=staff.locator("#operationRows .item").filter({hasText:"Browser Test Client"}).first();
  assert.equal(await handoverCard.locator("img.inspection-photo-thumb").count(),2);
  await mobile.locator('[data-page="bookingsPage"]').click();
  const customerSignature=mobile.locator('canvas[data-signature-event]').first();
  await customerSignature.waitFor({timeout:10000});
  const signatureBounds=await customerSignature.boundingBox();
  await mobile.mouse.move(signatureBounds.x+20,signatureBounds.y+95);
  await mobile.mouse.down();
  await mobile.mouse.move(signatureBounds.x+110,signatureBounds.y+45,{steps:8});
  await mobile.mouse.move(signatureBounds.x+210,signatureBounds.y+85,{steps:8});
  await mobile.mouse.up();
  console.log("Customer signature stroke state:",await mobile.evaluate(()=>[...customerSignatureStrokes.entries()].map(([id,strokes])=>({id,points:strokes.map(stroke=>stroke.length)}))));
  mobile.on("response",response=>{if(response.url().includes("/acknowledge"))console.log("Customer acknowledgement response:",response.status())});
  mobile.once("dialog",dialog=>dialog.accept());
  await mobile.locator('[data-signature-submit]').first().click();
  await mobile.waitForTimeout(1200);
  console.log("Customer inspection card after signing:",await mobile.locator('.inspection-act-card').first().innerText());
  await mobile.locator('.inspection-act-card').filter({hasText:"подтверждён"}).waitFor({timeout:10000});
  await staff.evaluate(()=>loadOperations());
  await staff.locator("#operationRows").getByText("клиент подтвердил").waitFor({timeout:10000});
  const printActLink=staff.locator('a[href*="/act"]').first();
  assert.ok(await printActLink.count());


  const refreshedCard=staff.locator("#operationRows .item").filter({hasText:"Browser Test Client"}).first();
  await refreshedCard.getByRole("button",{name:"Оформить возврат"}).click();
  await staff.locator("#inspectionPhoto").setInputFiles([
    {name:"return.png",mimeType:"image/png",buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0X8AAAAASUVORK5CYII=","base64")}
  ]);
  await staff.locator("#inspectionKm").fill("45020");
  await staff.locator("#inspectionFuel").fill("65");
  await staff.locator("#inspectionSigner").fill("Тестовый менеджер");
  await staff.locator("#inspectionSignature").fill("Тестовый менеджер");
  await staff.locator("#inspectionSubmit").click();
  await staff.locator("#inspectionDialog.open").waitFor({state:"hidden",timeout:10000});
  const completedCard=staff.locator("#operationRows .item").filter({hasText:"Browser Test Client"}).first();
  await completedCard.getByText("completed").waitFor({timeout:10000});
  await completedCard.locator("p.muted").filter({hasText:"return: 45020 км"}).waitFor({timeout:10000});
  assert.equal(await completedCard.locator("img.inspection-photo-thumb").count(),3);


  const accountantCreated=await admin.evaluate(async()=>{
    const r=await fetch("/api/admin/staff",{method:"POST",headers:{"Content-Type":"application/json","X-TopAvto-Portal":"staff"},body:JSON.stringify({name:"Browser Test Accountant",email:"browser-accountant@example.test",password:"TopAvto-Account-Temp-123",staffRole:"accountant"})});
    return {status:r.status};
  });
  assert.equal(accountantCreated.status,201,"admin must be able to provision an accountant account");
  const accountantContext=await browser.newContext();
  const accountant=await accountantContext.newPage();
  await accountant.goto(base+"/operations.html",{waitUntil:"networkidle"});
  await accountant.locator("#staffLoginEmail").fill("browser-accountant@example.test");
  await accountant.locator("#staffLoginPassword").fill("TopAvto-Account-Temp-123");
  await accountant.locator("#staffLoginForm button[type=submit]").click();
  await accountant.waitForLoadState("networkidle");
  await accountant.locator("#staffPasswordForm").waitFor();
  await accountant.locator("#staffCurrentPassword").fill("TopAvto-Account-Temp-123");
  await accountant.locator("#staffNewPassword").fill("TopAvto-Account-Long-456");
  await accountant.locator("#staffConfirmPassword").fill("TopAvto-Account-Long-456");
  await accountant.locator("#staffPasswordForm button[type=submit]").click();
  await accountant.waitForLoadState("networkidle");
  await accountant.evaluate(()=>new Promise(resolve=>setTimeout(resolve,100)));
  const accountantPermissions=await accountant.evaluate(async()=>{
    const operations=await fetch("/api/admin/operations",{headers:{"X-TopAvto-Portal":"staff"}});
    const payments=await fetch("/api/admin/payments",{headers:{"X-TopAvto-Portal":"staff"}});
    return {operations:operations.status,payments:payments.status};
  });
  assert.deepEqual(accountantPermissions,{operations:403,payments:200},"accountant must be denied fleet operations but allowed finance data");
  assert.ok(await accountant.locator('[data-tab="operations"]').evaluate(el=>el.classList.contains("hidden")));
  assert.ok(!(await accountant.locator('[data-tab="payments"]').evaluate(el=>el.classList.contains("hidden"))));
  await accountantContext.close();
  await staffContext.close();

  const cookies=await admin.context().cookies(base + "/api");
  const adminCookie=cookies.find(c=>c.name==="drivenow_staff_session");
  const customerCookie=(await mobile.context().cookies(base + "/api")).find(c=>c.name==="drivenow_customer_session");
  assert.ok(adminCookie?.httpOnly,"admin cookie must be HttpOnly");
  assert.ok(customerCookie?.httpOnly,"customer cookie must be HttpOnly");
  assert.deepEqual(errors,[],"browser JavaScript errors");
  console.log(JSON.stringify({result:"passed",mobile:dimensions,customerRegistration:true,sessionSurvivesReload:true,booking:true,adminLogin:true,httpOnlyCookies:true,staffLogin:true,managerPasswordChange:true,mobileStaff:staffDimensions,vehicleHandoverAndReturn:true,accountantPermissions,pageErrors:errors},null,2));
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
