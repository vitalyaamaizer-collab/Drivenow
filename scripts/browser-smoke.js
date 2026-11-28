import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";

async function freePort() {
  const s=net.createServer();
  await new Promise((ok,fail)=>s.listen(0,"127.0.0.1",ok).once("error",fail));
  const port=s.address().port;
  await new Promise(ok=>s.close(ok));
  return port;
}
const dir=await mkdtemp(path.join(tmpdir(),"topavto-browser-"));
const port=await freePort(), base=`http://127.0.0.1:${port}`, databaseFile=path.join(dir,"browser.sqlite");
const adminEmail="browser-admin@example.test", adminPassword="browser-admin-password-123";
const server=spawn(process.execPath,["src/server.js"],{cwd:process.cwd(),env:{
  ...process.env,NODE_ENV:"development",TENANT_ISOLATION_PREFLIGHT_SKIP_FOR_TESTS:"true",PORT:String(port),AUTH_RATE_LIMIT:"100",
  DATABASE_FILE:databaseFile,PRIVATE_UPLOADS_DIR:path.join(dir,"uploads"),
  JWT_SECRET:"browser-test-secret-that-is-longer-than-thirty-two-characters",
  ADMIN_EMAIL:adminEmail,ADMIN_PASSWORD:adminPassword
},stdio:["ignore","pipe","pipe"]});
let output="";
server.stdout.on("data",x=>output+=x.toString());server.stderr.on("data",x=>output+=x.toString());
let browser;
async function assertResponsiveWidths(page,label){
  const widths=[320,360,390,430,768,1024,1365,1920];
  const results=[];
  for(const width of widths){
    await page.setViewportSize({width,height:900});
    await page.waitForTimeout(60);
    const dimensions=await page.evaluate(()=>({
      viewport:innerWidth,
      document:document.documentElement.scrollWidth,
      body:document.body.scrollWidth,
      offenders:[...document.querySelectorAll("body *")].map(el=>({tag:el.tagName.toLowerCase(),id:el.id,className:typeof el.className==="string"?el.className:"",right:Math.round(el.getBoundingClientRect().right),width:Math.round(el.getBoundingClientRect().width),text:(el.textContent||"").trim().slice(0,70)})).filter(el=>el.right>innerWidth+1).slice(0,12)
    }));
    assert.ok(dimensions.document<=dimensions.viewport+1,
      label+" horizontal overflow at "+width+"px: "+JSON.stringify(dimensions));
    results.push(width);
  }
  return results;
}
async function drawCustomerSignature(page){
  const canvas=page.locator("#inspectionSignatureCanvas");
  await canvas.scrollIntoViewIfNeeded();
  const box=await canvas.boundingBox();
  assert.ok(box,"signature canvas must be visible");
  await page.mouse.move(box.x+box.width*0.15,box.y+box.height*0.65);
  await page.mouse.down();
  await page.mouse.move(box.x+box.width*0.32,box.y+box.height*0.35,{steps:4});
  await page.mouse.move(box.x+box.width*0.48,box.y+box.height*0.68,{steps:4});
  await page.mouse.move(box.x+box.width*0.72,box.y+box.height*0.38,{steps:4});
  await page.mouse.up();
}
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
  const errors=[],cspViolations=[];
  const trackCsp=page=>page.addInitScript(()=>{
    window.__cspViolations=[];
    document.addEventListener("securitypolicyviolation",event=>{
      let blockedURI=event.blockedURI||"";
      try{const parsed=new URL(blockedURI);blockedURI=parsed.origin+parsed.pathname;}catch{}
      window.__cspViolations.push({directive:event.effectiveDirective,blockedURI,sourceFile:(event.sourceFile||"").split("?")[0]});
    });
  });
  await trackCsp(mobile);
  mobile.on("pageerror",e=>errors.push(e.message));
  await mobile.goto(base+"/",{waitUntil:"networkidle"});
  await mobile.locator("#cars .car").first().waitFor();
  assert.ok(await mobile.locator("#cars .car").count()>=6);
  const customerResponsiveWidths=await assertResponsiveWidths(mobile,"customer app");
  await mobile.setViewportSize({width:390,height:844});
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
  assert.equal(await mobile.locator("#bookingsPage [data-pay]").count(),0,"payment entry point must be hidden in the pre-launch demo");
  assert.match(await mobile.locator("#bookingsPage").innerText(),/До этого оплата недоступна/);
  const [contractPage]=await Promise.all([mobile.waitForEvent("popup"),mobile.locator('[data-contract]').first().click()]);
  await contractPage.locator("#printContract").waitFor({timeout:10000});
  assert.match(await contractPage.locator(".print-hint").innerText(),/Сохранить в Файлы/);
  assert.ok((await contractPage.locator("link[rel=stylesheet]").getAttribute("href")).includes("contract.css"));
  await contractPage.close();

  const admin=await browser.newPage({viewport:{width:1365,height:900}});
  await trackCsp(admin);
  admin.on("pageerror",e=>errors.push(e.message));
  await admin.goto(base+"/admin.html",{waitUntil:"networkidle"});
  await admin.locator("#email").fill(adminEmail);
  await admin.locator("#password").fill(adminPassword);
  await admin.locator("#loginForm button").click();
  await admin.locator("#app:not(.hidden)").waitFor({timeout:10000});
  await admin.locator("#metrics .metric").first().waitFor();
  assert.match(await admin.locator("#adminEmail").innerText(),/browser-admin@example.test/);
  await admin.goto(base+"/business.html",{waitUntil:"networkidle"});
  await admin.locator("#app:not(.hidden)").waitFor({timeout:10000});
  assert.match(await admin.locator("#welcomeTitle").innerText(),/Добро пожаловать/);
  assert.equal(await admin.locator("#tenantName").innerText(),"TopAvto");
  assert.match(await admin.locator("#accountRole").innerText(),/Владелец автопроката/);
  assert.equal(await admin.locator(".module").count(),6);
  const businessResponsiveWidths=await assertResponsiveWidths(admin,"business workspace");
  await admin.setViewportSize({width:1365,height:900});
  await admin.goto(base+"/admin.html",{waitUntil:"networkidle"});
  await admin.locator("#app:not(.hidden)").waitFor({timeout:10000});
  assert.equal(await admin.locator(".nav-group").count(),7);
  assert.equal(await admin.locator('[data-action="downloadBackup"]').count(),0,"backup action should remain out of the tenant UI while storage is deferred");
  const adminResponsiveWidths=await assertResponsiveWidths(admin,"admin panel");
  await admin.setViewportSize({width:1365,height:900});
  const combinedTabs={rentals:["bookingsTab","calendarTab"],crm:["customersTab","documentsTab","followupsTab"],reports:["financeTab","analyticsTab"]};
  for(const tab of Object.keys(combinedTabs)){
    await admin.locator("[data-tab="+tab+"]").click();
    const visible=await admin.evaluate((ids)=>ids.every(id=>!document.getElementById(id).classList.contains("hidden")),combinedTabs[tab]);
    assert.equal(visible,true,"combined workspace panels must all be visible: "+tab);
    const links=await admin.locator(".workspace-shortcuts a").count();
    assert.ok(links>=2,"workspace shortcuts must be visible: "+tab);
    await assertResponsiveWidths(admin,tab+" workspace");
    await admin.setViewportSize({width:1365,height:900});
  }
  for(const tab of ["overview","finance","calendar","bookings","cars","customers","documents","staff","promos","extras","audit","loyalty"]){
    const button=admin.locator(`[data-tab="${tab}"]`).first();
    if(await button.count()){
      await button.click();
      await admin.waitForTimeout(100);
      const dimensions=await admin.evaluate(()=>({viewport:innerWidth,document:document.documentElement.scrollWidth}));
      assert.ok(dimensions.document<=dimensions.viewport+1,"admin "+tab+" tab horizontal overflow: "+JSON.stringify(dimensions));
    }
  }

  const staffCreated=await admin.evaluate(async()=>{
    const r=await fetch("/api/admin/staff",{method:"POST",headers:{"Content-Type":"application/json","X-TopAvto-Portal":"staff"},body:JSON.stringify({name:"Browser Test Manager",email:"browser-manager@example.test",password:"TopAvto-Manager-Temp-123",staffRole:"manager"})});
    return {status:r.status,body:await r.json()};
  });
  assert.equal(staffCreated.status,201,"admin must be able to provision a manager account");

  const staffContext=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const staff=await staffContext.newPage();
  await trackCsp(staff);
  staff.on("pageerror",e=>errors.push(e.message));
  await staff.goto(base+"/operations.html",{waitUntil:"networkidle"});
  await staff.locator("#staffLoginEmail").fill("browser-manager@example.test");
  await staff.locator("#staffLoginPassword").fill("TopAvto-Manager-Temp-123");
  await Promise.all([staff.waitForNavigation({waitUntil:"networkidle"}),staff.locator("#staffLoginForm button[type=submit]").click()]);
  await staff.locator("#staffPasswordForm").waitFor();
  await staff.locator("#staffCurrentPassword").fill("TopAvto-Manager-Temp-123");
  await staff.locator("#staffNewPassword").fill("TopAvto-Manager-Long-456");
  await staff.locator("#staffConfirmPassword").fill("TopAvto-Manager-Long-456");
  await Promise.all([staff.waitForNavigation({waitUntil:"networkidle"}),staff.locator("#staffPasswordForm button[type=submit]").click()]);
  await staff.locator('[data-tab="operations"]:not(.hidden)').waitFor({timeout:10000});
  const operationsResponsiveWidths=await assertResponsiveWidths(staff,"operations panel");
  await staff.setViewportSize({width:390,height:844});
  const staffDimensions=await staff.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth}));
  assert.ok(staffDimensions.scrollWidth<=staffDimensions.width+1,"staff mobile horizontal overflow: "+JSON.stringify(staffDimensions));
  await staff.locator('[data-tab="operations"]').click();
  await staff.locator("#operationRows").waitFor();
  await staff.waitForTimeout(500);
  console.log("Staff operation list:",await staff.locator("#operationRows").innerText());
  const operationCard=staff.locator("#operationRows .item").filter({hasText:"Browser Test Client"}).first();
  await operationCard.waitFor({timeout:10000});
  await operationCard.getByRole("button",{name:"Оформить выдачу"}).click();
  await staff.locator("#inspectionPhoto").setInputFiles([
    {name:"front.png",mimeType:"image/png",buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0X8AAAAASUVORK5CYII=","base64")},
    {name:"side.png",mimeType:"image/png",buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0X8AAAAASUVORK5CYII=","base64")}
  ]);
  assert.equal(await staff.locator("#inspectionPhotoPreview img").count(),2);
  await staff.locator("#inspectionKm").fill("45000");
  await staff.locator("#inspectionFuel").fill("85");
  await staff.locator("#inspectionSigner").fill("Browser Test Client");
  await staff.locator("#inspectionSignature").fill("Browser Test Client");
  await staff.locator("#damageMap").click({position:{x:110,y:140}});
  assert.equal(await staff.locator("#damageMarkCount").innerText(),"Отметок: 1");
  await drawCustomerSignature(staff);
  await staff.locator("#inspectionSubmit").click();
  try{await staff.locator("#inspectionDialog.open").waitFor({state:"hidden",timeout:10000});}
  catch(error){throw new Error("Inspection was not saved: "+await staff.locator("#inspectionError").innerText());}
  await staff.locator("#operationRows").locator("p.muted").filter({hasText:"Выдача: 45000 км"}).waitFor({timeout:10000});
  const handoverCard=staff.locator("#operationRows .item").filter({hasText:"Browser Test Client"}).first();
  assert.equal(await handoverCard.locator("img.inspection-photo-thumb").count(),2);
  assert.equal(await handoverCard.getByRole("link",{name:"Открыть акт / PDF"}).count(),1);

  const refreshedCard=staff.locator("#operationRows .item").filter({hasText:"Browser Test Client"}).first();
  await refreshedCard.getByRole("button",{name:"Оформить возврат"}).click();
  await staff.locator("#inspectionPhoto").setInputFiles([
    {name:"return.png",mimeType:"image/png",buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0X8AAAAASUVORK5CYII=","base64")}
  ]);
  await staff.locator("#inspectionKm").fill("45020");
  await staff.locator("#inspectionFuel").fill("65");
  await staff.locator("#inspectionSigner").fill("Browser Test Client");
  await staff.locator("#inspectionSignature").fill("Browser Test Client");
  await drawCustomerSignature(staff);
  await staff.locator("#inspectionSubmit").click();
  await staff.locator("#inspectionDialog.open").waitFor({state:"hidden",timeout:10000});
  const completedCard=staff.locator("#operationRows .item").filter({hasText:"Browser Test Client"}).first();
  await completedCard.getByText("completed").waitFor({timeout:10000});
  await completedCard.locator("p.muted").filter({hasText:"Возврат: 45020 км"}).waitFor({timeout:10000});
  assert.equal(await completedCard.locator("img.inspection-photo-thumb").count(),3);
  assert.equal(await completedCard.getByRole("link",{name:"Открыть акт / PDF"}).count(),2);


  await staff.goto(base+"/admin.html",{waitUntil:"networkidle"});
  await staff.locator("#app:not(.hidden)").waitFor({timeout:10000});
  assert.match(await staff.locator("#adminEmail").innerText(),/browser-manager@example.test/);
  await staff.locator("[data-tab=staff]").click();
  await staff.locator("#staffRows").waitFor();
  assert.match(await staff.locator("#staffRows").innerText(),/Browser Test Manager/);
  await staffContext.close();

  // Provision an isolated platform operator with no tenant membership.
  const testDb=new Database(databaseFile);
  const operatorEmail="platform-operator@example.test",operatorPassword="platform-operator-password-123";
  const operatorHash=bcrypt.hashSync(operatorPassword,10);
  const operatorId=Number(testDb.prepare("INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,'customer')").run("Platform Operator",operatorEmail,operatorHash).lastInsertRowid);
  assert.equal(testDb.prepare("SELECT COUNT(*) count FROM tenant_memberships WHERE user_id=?").get(operatorId).count,0);
  testDb.prepare("INSERT INTO platform_admins(user_id,status) VALUES(?,'active')").run(operatorId);
  testDb.close();

  const platform=await browser.newPage({viewport:{width:1365,height:900}});
  await trackCsp(platform);
  platform.on("pageerror",e=>errors.push(e.message));
  await platform.goto(base+"/platform.html",{waitUntil:"networkidle"});
  await platform.locator("#email").fill(operatorEmail);
  await platform.locator("#password").fill(operatorPassword);
  await platform.locator("#loginButton").click();
  await platform.locator("#app:not(.hidden)").waitFor({timeout:10000});
  await platform.locator("#tenantRows .tenant-name").filter({hasText:"TopAvto"}).waitFor();
  await platform.locator("#auditRows").getByText("platform.auth.login").waitFor({timeout:10000});
  const platformResponsiveWidths=await assertResponsiveWidths(platform,"platform console");
  await platform.setViewportSize({width:1365,height:900});
  const tenantCreate=await platform.evaluate(async()=>{
    const r=await fetch("/api/admin/session");
    return r.status;
  });
  assert.equal(tenantCreate,401,"platform session must not authenticate tenant admin endpoints");
  await platform.locator("#tenantName").fill("Browser Test Rental");
  await platform.locator("#tenantSlug").fill("browser-rent");
  const newOwnerEmail="new-platform-owner@example.test";
  await platform.locator("#ownerName").fill("Browser Platform Owner");
  await platform.locator("#ownerEmail").fill(newOwnerEmail);
  await platform.locator("#planCode").selectOption("starter");
  await platform.locator("#createButton").click();
  await platform.locator("#credentialNotice:not(.hidden)").waitFor({timeout:10000});
  const temporaryPassword=await platform.locator("#temporaryPassword").inputValue();
  assert.ok(temporaryPassword.length>=24,"new tenant owner must receive a one-time temporary password");
  const verifyDb=new Database(databaseFile,{readonly:true});
  const newOwner=verifyDb.prepare("SELECT id,must_change_password mustChangePassword FROM users WHERE email=?").get(newOwnerEmail);
  assert.ok(newOwner,"platform onboarding must create the owner account");
  assert.equal(newOwner.mustChangePassword,1,"new owner must change the temporary password");
  const ownerMembership=verifyDb.prepare("SELECT tenant_role tenantRole FROM tenant_memberships WHERE tenant_id=(SELECT id FROM tenants WHERE slug=?) AND user_id=?").get("browser-rent",newOwner.id);
  assert.equal(ownerMembership.tenantRole,"owner");
  verifyDb.close();
  await platform.locator("#tenantRows").getByText("Browser Test Rental").waitFor({timeout:10000});
  const newTenantRow=platform.locator("#tenantRows tr").filter({hasText:"Browser Test Rental"});
  await newTenantRow.locator('[data-status-id]').selectOption("active");
  await newTenantRow.locator(".pill.active").waitFor({timeout:10000});
  await newTenantRow.locator('[data-plan-id]').selectOption("pro");
  await platform.waitForFunction(()=>[...document.querySelectorAll("[data-plan-id]")].some(select=>select.value==="pro"));
  const newTenantId=await newTenantRow.locator('[data-status-id]').getAttribute("data-status-id");

  // Adversarial runtime isolation test: authenticate a second-tenant owner and
  // prove that TopAvto bookings, vehicles and platform APIs are not reachable.
  const isolationDb=new Database(databaseFile,{readonly:true});
  const topAvtoRecord=isolationDb.prepare("SELECT b.id bookingId,b.car_id carId,b.user_id userId,b.tenant_id tenantId,b.customer_name customerName FROM bookings b JOIN tenants t ON t.id=b.tenant_id WHERE t.slug='topavto' ORDER BY b.id DESC LIMIT 1").get();
  const topAvtoAudit=isolationDb.prepare("SELECT action,entity_id entityId FROM audit_logs WHERE tenant_id=? ORDER BY id DESC LIMIT 1").get(topAvtoRecord?.tenantId);
  assert.ok(topAvtoRecord,"TopAvto smoke booking must exist before cross-tenant checks");
  isolationDb.close();

  // Create a real private file and tenant-owned document row for a live route check.
  const storedDocumentName="tenant-isolation-"+topAvtoRecord.bookingId+".pdf";
  await writeFile(path.join(dir,"uploads",storedDocumentName),Buffer.from("%PDF-1.4\n%TopAvto tenant isolation fixture\n"));
  const documentDb=new Database(databaseFile);
  const documentInsert=documentDb.prepare("INSERT INTO documents(tenant_id,booking_id,user_id,document_type,original_name,stored_name,mime_type,status) VALUES(?,?,?,?,?,?,?,?)")
    .run(topAvtoRecord.tenantId,topAvtoRecord.bookingId,topAvtoRecord.userId,"passport","passport.pdf",storedDocumentName,"application/pdf","pending");
  const topAvtoDocumentId=Number(documentInsert.lastInsertRowid);
  documentDb.close();
  const topAvtoDocumentProbe=await admin.evaluate(async id=>{
    const response=await fetch("/api/admin/documents/"+id+"/file",{headers:{"X-TopAvto-Portal":"staff"}});
    return {status:response.status,contentType:response.headers.get("content-type")};
  },topAvtoDocumentId);
  assert.equal(topAvtoDocumentProbe.status,200,"TopAvto admin must be able to access its own private document");
  assert.match(topAvtoDocumentProbe.contentType||"",/application\/pdf/);

  const secondTenantContext=await browser.newContext();
  const secondTenantPage=await secondTenantContext.newPage();
  await secondTenantPage.goto(base+"/",{waitUntil:"domcontentloaded"});
  const secondTenantAuth=await secondTenantPage.evaluate(async({email,password,bookingId,carId,documentId,topAvtoAudit})=>{
    const selector={"X-TopAvto-Tenant":"browser-rent","X-TopAvto-Portal":"staff"};
    const loginResponse=await fetch("/api/auth/login",{method:"POST",headers:{"Content-Type":"application/json",...selector},body:JSON.stringify({email,password,remember:true})});
    const loginBody=await loginResponse.json();
    if(!loginResponse.ok)return {stage:"login",status:loginResponse.status,body:loginBody};
    const changeResponse=await fetch("/api/auth/change-password",{method:"POST",headers:{"Content-Type":"application/json",...selector},body:JSON.stringify({currentPassword:password,newPassword:"Browser-SecondTenant-Owner-456"})});
    const changeBody=await changeResponse.json();
    if(!changeResponse.ok)return {stage:"password-change",status:changeResponse.status,body:changeBody};
    const get=async(url,tenant="browser-rent")=>{
      const response=await fetch(url,{headers:{"X-TopAvto-Tenant":tenant,"X-TopAvto-Portal":"staff"}});
      return {status:response.status,body:await response.json().catch(()=>({}))};
    };
    const getCsv=async(url)=>{
      const response=await fetch(url,{headers:{"X-TopAvto-Tenant":"browser-rent","X-TopAvto-Portal":"staff"}});
      return {status:response.status,body:await response.text()};
    };
    return {
      stage:"complete",
      workspace:await get("/api/business/workspace"),
      bookings:await get("/api/admin/bookings"),
      documents:await get("/api/admin/documents"),
      auditExport:await getCsv("/api/admin/audit/export"),
      financePaymentsExport:await getCsv("/api/admin/finance-export/payments"),
      crossTenantDocumentFile:await get("/api/admin/documents/"+documentId+"/file"),
      crossTenantBookingHistory:await get("/api/admin/bookings/"+bookingId+"/history"),
      crossTenantVehicleHistory:await get("/api/admin/vehicles/"+carId+"/condition-history"),
      platformTenants:await get("/api/platform/tenants"),
      wrongTenantSelection:await get("/api/admin/bookings","topavto")
    };
  },{email:newOwnerEmail,password:temporaryPassword,bookingId:topAvtoRecord.bookingId,carId:topAvtoRecord.carId,documentId:topAvtoDocumentId});
  assert.equal(secondTenantAuth.stage,"complete","second tenant login and first-password change: "+JSON.stringify(secondTenantAuth));
  assert.equal(secondTenantAuth.workspace.status,200);
  assert.equal(secondTenantAuth.workspace.body.organization.slug,"browser-rent");
  assert.equal(secondTenantAuth.bookings.status,200);
  assert.equal(secondTenantAuth.bookings.body.bookings.length,0,"second tenant must not see TopAvto bookings");
  assert.equal(secondTenantAuth.documents.body.documents.length,0,"second tenant must not see TopAvto documents");
  assert.equal(secondTenantAuth.auditExport.status,200,"second tenant audit CSV export must be available to its owner");
  assert.ok(topAvtoAudit,"TopAvto must have an audit event for the export isolation probe");
  assert.ok(!secondTenantAuth.auditExport.body.includes(topAvtoAudit.action),"second tenant audit export must not contain TopAvto audit actions");
  assert.ok(!secondTenantAuth.auditExport.body.includes(String(topAvtoAudit.entityId)),"second tenant audit export must not contain TopAvto audit entity IDs");
  assert.equal(secondTenantAuth.financePaymentsExport.status,200,"second tenant finance CSV export must be available to its owner");
  assert.ok(!secondTenantAuth.financePaymentsExport.body.includes(String(topAvtoRecord.bookingId)),"second tenant finance export must not contain TopAvto booking IDs");
  assert.ok(!secondTenantAuth.financePaymentsExport.body.includes(topAvtoRecord.customerName),"second tenant finance export must not contain TopAvto customer data");
  assert.equal(secondTenantAuth.crossTenantDocumentFile.status,404,"cross-tenant private document file must be hidden");
  assert.equal(secondTenantAuth.crossTenantBookingHistory.status,404,"cross-tenant booking history must be hidden");
  assert.equal(secondTenantAuth.crossTenantVehicleHistory.status,404,"cross-tenant vehicle history must be hidden");
  assert.equal(secondTenantAuth.platformTenants.status,401,"tenant session must not authenticate platform APIs");
  assert.equal(secondTenantAuth.wrongTenantSelection.status,403,"membership must prevent selecting TopAvto from another tenant");
  const secondTenantCookies=await secondTenantContext.cookies(base+"/api");
  const secondTenantStaffCookie=secondTenantCookies.find(cookie=>cookie.name==="drivenow_staff_session");
  assert.ok(secondTenantStaffCookie?.httpOnly,"second-tenant owner cookie must be HttpOnly");
  const csrfProbe=await fetch(base+"/api/profile",{method:"PATCH",headers:{"Content-Type":"application/json","Cookie":"drivenow_staff_session="+secondTenantStaffCookie.value,"Origin":"https://attacker.example"},body:JSON.stringify({name:"CSRF probe",phone:""})});
  assert.equal(csrfProbe.status,403,"cross-origin cookie-authenticated mutation must be rejected");
  const platformLoginProbe=await secondTenantPage.evaluate(async()=>{
    const r=await fetch("/api/platform/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:"new-platform-owner@example.test",password:"Browser-SecondTenant-Owner-456"})});
    return r.status;
  });
  assert.equal(platformLoginProbe,403,"second-tenant owner must be denied platform-operator login");
  await secondTenantContext.close();

  await platform.locator("#domainTenant").selectOption(newTenantId);
  await platform.locator("#domainHostname").fill("browser-rent.example.test");
  await platform.locator("#domainForm button[type=submit],#domainForm button").click();
  const domainRow=platform.locator("#domainRows tr").filter({hasText:"browser-rent.example.test"});
  await domainRow.waitFor({timeout:10000});
  assert.match(await domainRow.innerText(),/_topavto-verification\.browser-rent\.example\.test/);
  assert.match(await domainRow.innerText(),/[a-f0-9]{48}/);
  platform.once("dialog",dialog=>dialog.accept());
  await domainRow.locator('[data-domain-delete]').click();
  await domainRow.getByText("Отключён").waitFor({timeout:10000});
  const oldDomainToken=(await domainRow.innerText()).match(/[a-f0-9]{48}/)?.[0];
  await platform.locator("#domainHostname").fill("browser-rent.example.test");
  await platform.locator("#domainForm button").click();
  await domainRow.getByText("Ожидает DNS").waitFor({timeout:10000});
  const newDomainToken=(await domainRow.innerText()).match(/[a-f0-9]{48}/)?.[0];
  assert.ok(newDomainToken&&newDomainToken!==oldDomainToken,"re-adding a disabled domain must rotate its TXT challenge");
  const platformCookies=await platform.context().cookies(base+"/api/platform");
  const platformCookie=platformCookies.find(cookie=>cookie.name==="drivenow_platform_session");
  assert.ok(platformCookie?.httpOnly,"platform session cookie must be HttpOnly");
  assert.equal(platformCookie.path,"/api/platform","platform cookie must be path-isolated");
  assert.deepEqual(errors,[],"browser JavaScript errors");
  for(const context of browser.contexts())for(const page of context.pages()){
    try{cspViolations.push(...await page.evaluate(()=>window.__cspViolations||[]));}catch{}
  }
  assert.deepEqual(cspViolations,[],"CSP report-only violations must be resolved before enforcement");
  await platform.close();

  const cookies=await admin.context().cookies(base + "/api");
  const adminCookie=cookies.find(c=>c.name==="drivenow_staff_session");
  const customerCookie=(await mobile.context().cookies(base + "/api")).find(c=>c.name==="drivenow_customer_session");
  assert.ok(adminCookie?.httpOnly,"admin cookie must be HttpOnly");
  assert.ok(customerCookie?.httpOnly,"customer cookie must be HttpOnly");
  assert.deepEqual(errors,[],"browser JavaScript errors");
  console.log(JSON.stringify({result:"passed",responsiveWidths:{customer:customerResponsiveWidths,admin:adminResponsiveWidths,operations:operationsResponsiveWidths},mobile:dimensions,customerRegistration:true,sessionSurvivesReload:true,booking:true,adminLogin:true,httpOnlyCookies:true,staffLogin:true,managerPasswordChange:true,mobileStaff:staffDimensions,vehicleHandoverAndReturn:true,managerAdminPanel:true,platformConsole:true,platformSessionWithoutTenant:true,platformTenantCreate:true,platformStatusChange:true,platformPlanChange:true,platformAuditLog:true,platformResponsiveWidths,secondTenantRuntimeIsolation:{workspace:secondTenantAuth.workspace.status,tenantBookings:secondTenantAuth.bookings.body.bookings.length,tenantDocuments:secondTenantAuth.documents.body.documents.length,ownTenantDocumentFile:topAvtoDocumentProbe.status,crossTenantDocumentFile:secondTenantAuth.crossTenantDocumentFile.status,crossTenantBookingHistory:secondTenantAuth.crossTenantBookingHistory.status,crossTenantVehicleHistory:secondTenantAuth.crossTenantVehicleHistory.status,platformApi:secondTenantAuth.platformTenants.status,wrongTenantSelection:secondTenantAuth.wrongTenantSelection.status,csrf:csrfProbe.status,platformLogin:platformLoginProbe,auditExport:secondTenantAuth.auditExport.status,financePaymentsExport:secondTenantAuth.financePaymentsExport.status},cspReportOnly:[...new Map(cspViolations.map(item=>[JSON.stringify(item),item])).values()],pageErrors:errors},null,2));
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
