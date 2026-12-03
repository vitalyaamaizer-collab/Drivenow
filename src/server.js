import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { resolveTxt } from "node:dns/promises";
import multer from "multer";
import Database from "better-sqlite3";
import { encryptBackupFile } from "./backup-crypto.js";
import { db } from "./db.js";
import { resolveTenantContext, resolvePublicTenant, normalizeTenantHostname, hasTenantDomainTxtProof, TenantContextError } from "./tenancy.js";
import { getTenantIsolationBlockers } from "./tenant-readiness.js";
import { getTenantTelegramConfig } from "./tenant-notifications.js";
import { createPrivateFileResolver } from "./private-file.js";
import { csvCell } from "./csv.js";
import { tbankConfigured, tbankInit, tbankGetState, verifyTbankNotification } from "./tbank.js";

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) throw new Error("JWT_SECRET must be at least 32 characters.");
const app=express(), PORT=Number(process.env.PORT||3000), here=path.dirname(fileURLToPath(import.meta.url));
function tenantRegistryCount(){return db.prepare("SELECT COUNT(*) AS count FROM tenants").get().count;}
function secondTenantIsolationBlockers(){
 if(process.env.NODE_ENV!=="production"&&process.env.TENANT_ISOLATION_PREFLIGHT_SKIP_FOR_TESTS==="true")return [];
 return getTenantIsolationBlockers(db);
}
function tenantIsolationBlockedResponse(res,blockers){
 return res.status(409).json({error:"Подключение второй организации закрыто до завершения проверки изоляции данных.",code:"TENANT_ISOLATION_PREFLIGHT_BLOCKED",blockers:blockers.slice(0,40),totalBlockers:blockers.length});
}
// Render terminates TLS and forwards the original client address through one trusted proxy hop.
app.set("trust proxy",1);
app.use(helmet({
 contentSecurityPolicy:{
  reportOnly:false,
  directives:{
   defaultSrc:["'self'"],
   baseUri:["'self'"],
   connectSrc:["'self'","https:"],
   fontSrc:["'self'","data:","https:"],
   formAction:["'self'"],
   frameAncestors:["'none'"],
   imgSrc:["'self'","data:","blob:","https:"],
   objectSrc:["'none'"],
   scriptSrc:["'self'"],
   styleSrc:["'self'"],
   styleSrcAttr:["'none'"],
   workerSrc:["'self'","blob:"],
   upgradeInsecureRequests:null,
   reportUri:["/api/csp-report"]
  }
 }
}));
const cspReportLimiter=rateLimit({windowMs:60*1000,limit:30,standardHeaders:"draft-7",legacyHeaders:false});
app.post("/api/csp-report",cspReportLimiter,express.raw({type:["application/csp-report","application/reports+json"],limit:"8kb"}),(req,res)=>{
 if(!Buffer.isBuffer(req.body)||req.body.length===0)return res.status(400).end();
 let payload;
 try{payload=JSON.parse(req.body.toString("utf8"));}catch{return res.status(400).end();}
 const reports=Array.isArray(payload)?payload.map(item=>item?.body||{}):[payload?.["csp-report"]||payload];
 let accepted=0;
 for(const report of reports.slice(0,10)){
  const effectiveDirective=String(report.effectiveDirective||report["effective-directive"]||report.violatedDirective||report["violated-directive"]||"").slice(0,100);
  const disposition=String(report.disposition||"report").slice(0,20);
  const statusCode=Number.isInteger(report.statusCode)?report.statusCode:null;
  if(!effectiveDirective)continue;
  console.warn("[CSP_REPORT]",JSON.stringify({effectiveDirective,disposition,statusCode}));
  accepted++;
 }
 if(!accepted)return res.status(400).end();
 res.status(204).end();
});
const allowedCorsOrigins=new Set((process.env.CORS_ORIGIN||"").split(",").map(origin=>origin.trim()).filter(Boolean));
app.use(cors({origin:(origin,callback)=>callback(null,!!origin&&allowedCorsOrigins.has(origin))}));
app.use(express.json({limit:"30kb",verify:(req,res,buf)=>{req.rawBody=Buffer.from(buf);}}));
app.use("/api",(req,res,next)=>{
 const unsafe=!["GET","HEAD","OPTIONS"].includes(req.method),hasCookie=!!(req.headers.cookie||"").match(/(?:^|;\s*)(?:drivenow_customer_session|drivenow_staff_session|drivenow_admin_session|drivenow_platform_session)=/);
 if(!unsafe||!hasCookie)return next();
 const origin=req.get("origin"),host=req.get("host");
 if(!origin||!host){return res.status(403).json({error:"Запрос отклонён: отсутствует проверка источника"});}
 try{if(new URL(origin).host!==host)return res.status(403).json({error:"Запрос отклонён: источник не совпадает"});}catch{return res.status(403).json({error:"Некорректный источник запроса"});}
 if(req.get("sec-fetch-site")==="cross-site")return res.status(403).json({error:"Межсайтовый запрос заблокирован"});
 next();
});
app.use("/api",rateLimit({windowMs:15*60*1000,limit:Number(process.env.API_RATE_LIMIT||300),standardHeaders:"draft-7"}));
app.use("/api/auth",rateLimit({windowMs:15*60*1000,limit:Number(process.env.AUTH_RATE_LIMIT||20),standardHeaders:"draft-7"}));
app.use("/api/platform/auth",rateLimit({windowMs:15*60*1000,limit:Number(process.env.PLATFORM_AUTH_RATE_LIMIT||10),standardHeaders:"draft-7"}));
app.use(express.static(path.resolve(here,"../public")));

const sign=(user,expiresIn="7d")=>jwt.sign({sub:user.id,role:user.role,email:user.email,tokenVersion:user.tokenVersion??0},process.env.JWT_SECRET,{expiresIn,issuer:"drivenow-api"});
function cookieValue(req,name){
 const prefix=name+"=";
 for(const part of (req.headers.cookie||"").split(";")){
  const item=part.trim();
  if(item.startsWith(prefix))return decodeURIComponent(item.slice(prefix.length));
 }
 return "";
}
function setSessionCookie(res,token,remember=false,staff=false){
 const options={httpOnly:true,secure:process.env.NODE_ENV!=="development",sameSite:"strict",path:"/api"};
 if(remember)options.maxAge=30*24*60*60*1000;
 res.cookie(staff?"drivenow_staff_session":"drivenow_customer_session",token,options);
}
function tenantSelectorForRequest(req){
 const explicit=String(req.get("x-topavto-tenant")||"").trim();
 if(explicit)return explicit;
 try {
  // A verified custom hostname selects its tenant during login as well as signup.
  return resolvePublicTenant(db,req.hostname).slug;
 } catch(error) {
  if(error instanceof TenantContextError && error.code==="TENANT_DOMAIN_MAPPING_REQUIRED")return "";
  if(error instanceof TenantContextError && error.code==="TENANT_HOST_REQUIRED" && process.env.NODE_ENV!=="production")return "";
  throw error;
 }
}
function auth(req,res,next){
 const staffPortal=req.get("x-topavto-portal")==="staff";
 const token=cookieValue(req,staffPortal?"drivenow_staff_session":"drivenow_customer_session")||cookieValue(req,"drivenow_admin_session");
 if(!token)return res.status(401).json({error:"Войдите в аккаунт, чтобы продолжить"});
 try{
  const p=jwt.verify(token,process.env.JWT_SECRET,{issuer:"drivenow-api"});
  const u=db.prepare("SELECT id,name,email,phone,phone_e164,role,COALESCE(staff_position,staff_role) staffRole,token_version tokenVersion,must_change_password mustChangePassword,is_active isActive FROM users WHERE id=?").get(p.sub);
  if(!u)return res.status(401).json({error:"Пользователь не найден"});
  if(!u.isActive)return res.status(403).json({error:"Учётная запись отключена. Обратитесь к администратору"});
  if((p.tokenVersion??0)!==u.tokenVersion)return res.status(401).json({error:"Сессия отозвана. Войдите снова"});
  u.isActive=!!u.isActive;
  if(u.mustChangePassword&&!["/api/auth/me","/api/auth/change-password"].includes(req.path))return res.status(403).json({error:"Сначала замените временный пароль на постоянный"});
  u.mustChangePassword=!!u.mustChangePassword;
  try {
   // The optional selector only chooses among verified memberships; it never grants access.
   req.tenant=resolveTenantContext(db,u.id,tenantSelectorForRequest(req));
   if(req.tenant.tenantSlug!=="topavto" && tenantRegistryCount()>1){
    const blockers=secondTenantIsolationBlockers();
    if(blockers.length)return tenantIsolationBlockedResponse(res,blockers);
   }
   u.tenantId=req.tenant.tenantId;
   u.tenantSlug=req.tenant.tenantSlug;
   u.tenantName=req.tenant.tenantName;
   u.tenantRole=req.tenant.tenantRole;
  } catch(error) {
   if(error instanceof TenantContextError) return res.status(error.status).json({error:error.message,code:error.code});
   throw error;
  }
  req.user=u;next();
 }catch{return res.status(401).json({error:"Сессия истекла. Войдите снова"});}
}
const hasFullStaffAccess=req=>["owner","manager"].includes(req?.tenant?.tenantRole);
const admin=(req,res,next)=>hasFullStaffAccess(req)?next():res.status(403).json({error:"Недостаточно прав"});
const requireStaff=(...roles)=>(req,res,next)=>{
 const role=req.tenant?.tenantRole;
 if(role==="owner"||role==="manager"||roles.includes(role))return next();
 return res.status(403).json({error:"Недостаточно прав для этой операции"});
};
const operationsAccess=requireStaff("manager");
const financeAccess=requireStaff("manager");
const fleetAccess=requireStaff("manager");
const fleetReadAccess=requireStaff("manager");
const writeAudit=(req,action,entityType,entityId,details={})=>{
 if(!Number.isSafeInteger(Number(req?.tenant?.tenantId))||Number(req.tenant.tenantId)<=0)return;
 try{
  const actor=req?.user||null,actorRole=actor?(req?.tenant?.tenantRole||actor.role):"system";
  db.prepare("INSERT INTO audit_logs(tenant_id,actor_user_id,actor_role,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?,?,?)")
   .run(req.tenant.tenantId,actor?.id??null,actorRole,action,entityType,String(entityId??""),JSON.stringify(details||{}));
  if(req)req.auditLogged=true;
 }catch(error){console.error("Audit log write failed:",error.message)}
};

// Capture successful staff-side writes that do not already have a dedicated audit event.
app.use("/api/admin",(req,res,next)=>{
 if(["GET","HEAD","OPTIONS"].includes(req.method))return next();
 res.once("finish",()=>{
  if(res.statusCode<200||res.statusCode>=300||req.auditLogged)return;
  writeAudit(req,"api.mutation","api_endpoint",req.route?.path||req.path,{method:req.method,statusCode:res.statusCode});
 });
 next();
});

const writePlatformAudit=(req,action,entityType,entityId,details={})=>{
 try{
  const actor=req?.user||null,actorType=actor?"operator":"service";
  db.prepare("INSERT INTO platform_audit_logs(actor_user_id,actor_type,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?,?)")
   .run(actor?.id??null,actorType,action,entityType,String(entityId??""),JSON.stringify(details||{}));
 }catch(error){console.error("Platform audit log write failed:",error.message)}
};
function platformAuth(req,res,next){
 const token=cookieValue(req,"drivenow_platform_session");
 if(!token)return res.status(401).json({error:"Войдите в кабинет оператора платформы"});
 try{
  const p=jwt.verify(token,process.env.JWT_SECRET,{issuer:"drivenow-api"});
  if(p.scope!=="platform")return res.status(401).json({error:"Недействительная сессия оператора"});
  const user=db.prepare("SELECT id,name,email,phone,role,token_version tokenVersion,is_active isActive,must_change_password mustChangePassword FROM users WHERE id=?").get(p.sub);
  if(!user||!user.isActive||(p.tokenVersion??0)!==user.tokenVersion)return res.status(401).json({error:"Сессия оператора недействительна"});
  const access=db.prepare("SELECT 1 FROM platform_admins WHERE user_id=? AND status='active'").get(user.id);
  if(!access)return res.status(403).json({error:"Доступ оператора отозван"});
  req.user=user;next();
 }catch{return res.status(401).json({error:"Сессия оператора истекла"});}
}
app.post("/api/platform/auth/login",(req,res)=>{
 const phone=normalizeRuPhone(req.body?.phone ?? req.body?.email ?? req.body?.login);
 if(!phone)return res.status(400).json({error:"Введите номер телефона и пароль"});
 const p=z.object({phone:z.string().min(10).max(30),password:z.string().min(1).max(100)}).safeParse({...req.body,phone});
 if(!p.success)return res.status(400).json({error:"Введите номер телефона и пароль"});
 const user=db.prepare("SELECT id,name,email,phone,role,password_hash,token_version tokenVersion,is_active isActive,must_change_password mustChangePassword FROM users WHERE phone_e164=?").get(phone);
 if(!user||!user.isActive||!bcrypt.compareSync(p.data.password,user.password_hash))return res.status(401).json({error:"Неверные учётные данные"});
 if(!db.prepare("SELECT 1 FROM platform_admins WHERE user_id=? AND status='active'").get(user.id))return res.status(403).json({error:"У аккаунта нет полномочий оператора платформы"});
 const token=jwt.sign({sub:user.id,scope:"platform",tokenVersion:user.tokenVersion??0},process.env.JWT_SECRET,{expiresIn:"8h",issuer:"drivenow-api"});
 res.cookie("drivenow_platform_session",token,{httpOnly:true,secure:process.env.NODE_ENV!=="development",sameSite:"strict",path:"/api/platform",maxAge:8*60*60*1000});
 writePlatformAudit({user},"platform.auth.login","user",user.id);
 res.json({user:{id:user.id,name:user.name,email:user.email,phone:user.phone,role:"platform_admin",mustChangePassword:!!user.mustChangePassword}});
});
app.post("/api/platform/auth/logout",platformAuth,(req,res)=>{
 writePlatformAudit(req,"platform.auth.logout","user",req.user.id);
 db.prepare("UPDATE users SET token_version=token_version+1 WHERE id=?").run(req.user.id);
 res.clearCookie("drivenow_platform_session",{httpOnly:true,secure:process.env.NODE_ENV!=="development",sameSite:"strict",path:"/api/platform"});
 res.json({ok:true});
});

app.post("/api/platform/auth/change-password",platformAuth,(req,res)=>{
 const p=z.object({currentPassword:z.string().min(8).max(100),newPassword:z.string().min(12).max(100)}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Новый пароль должен содержать не менее 12 символов"});
 const row=db.prepare("SELECT password_hash,token_version FROM users WHERE id=?").get(req.user.id);
 if(!row||!bcrypt.compareSync(p.data.currentPassword,row.password_hash))return res.status(400).json({error:"Текущий пароль указан неверно"});
 if(p.data.currentPassword===p.data.newPassword)return res.status(400).json({error:"Новый пароль должен отличаться от текущего"});
 const nextVersion=row.token_version+1;
 db.prepare("UPDATE users SET password_hash=?,token_version=?,must_change_password=0 WHERE id=?").run(bcrypt.hashSync(p.data.newPassword,12),nextVersion,req.user.id);
 writePlatformAudit(req,"platform.auth.password.change","user",req.user.id);
 const token=jwt.sign({sub:req.user.id,scope:"platform",tokenVersion:nextVersion},process.env.JWT_SECRET,{expiresIn:"8h",issuer:"drivenow-api"});
 res.cookie("drivenow_platform_session",token,{httpOnly:true,secure:process.env.NODE_ENV!=="development",sameSite:"strict",path:"/api/platform",maxAge:8*60*60*1000});
 res.json({ok:true});
});
app.get("/api/platform/auth/me",platformAuth,(req,res)=>res.json({user:{id:req.user.id,name:req.user.name,email:req.user.email,phone:req.user.phone,role:"platform_admin",mustChangePassword:!!req.user.mustChangePassword}}));
const platformAdmin=(req,res,next)=>{
 if(req.user.mustChangePassword)return res.status(403).json({error:"Сначала смените временный пароль"});
 const access=db.prepare("SELECT 1 FROM platform_admins WHERE user_id=? AND status='active'").get(req.user.id);
 return access?next():res.status(403).json({error:"Доступ только оператору платформы"});
};
app.get("/api/platform/audit",platformAuth,platformAdmin,(req,res)=>{
 const p=z.object({limit:z.coerce.number().int().min(1).max(200).optional().default(100)}).safeParse(req.query);
 if(!p.success)return res.status(400).json({error:"Некорректный лимит журнала"});
 const events=db.prepare("SELECT l.id,l.actor_type actorType,l.action,l.entity_type entityType,l.entity_id entityId,l.details_json detailsJson,l.created_at createdAt,u.name actorName,u.email actorEmail FROM platform_audit_logs l LEFT JOIN users u ON u.id=l.actor_user_id ORDER BY l.id DESC LIMIT ?").all(p.data.limit);
 res.json({events:events.map(event=>({...event,details:(()=>{try{return JSON.parse(event.detailsJson)}catch{return {}}})()}))});
});
app.get("/api/platform/domains",platformAuth,platformAdmin,(req,res)=>{
 const domains=db.prepare("SELECT d.id,d.tenant_id tenantId,t.name tenantName,t.slug tenantSlug,d.hostname,d.verification_token verificationToken,d.status,d.created_at createdAt,d.verified_at verifiedAt FROM tenant_domains d JOIN tenants t ON t.id=d.tenant_id ORDER BY d.id DESC").all();
 res.json({domains:domains.map(domain=>({...domain,txtRecordName:"_topavto-verification."+domain.hostname}))});
});
app.post("/api/platform/tenants/:id/domains",platformAuth,platformAdmin,(req,res)=>{
 const tenantId=Number(req.params.id),p=z.object({hostname:z.string().trim().min(1).max(253)}).safeParse(req.body);
 if(!Number.isSafeInteger(tenantId)||tenantId<=0||!p.success)return res.status(400).json({error:"Укажите корректную организацию и домен"});
 const hostname=normalizeTenantHostname(p.data.hostname);
 if(!hostname)return res.status(400).json({error:"Введите домен без протокола, пути и порта, например rent.example.ru"});
 const tenant=db.prepare("SELECT id,slug,status FROM tenants WHERE id=?").get(tenantId);
 if(!tenant)return res.status(404).json({error:"Организация не найдена"});
 if(String(process.env.TENANT_DOMAIN_MAP||"").trim()){
  let map;
  try{map=JSON.parse(process.env.TENANT_DOMAIN_MAP)}catch{return res.status(503).json({error:"Сначала исправьте TENANT_DOMAIN_MAP на сервере"})}
  const configured=Object.entries(map||{}).find(([domain])=>normalizeTenantHostname(domain)===hostname);
  if(configured)return res.status(409).json({error:"Этот домен уже задан в TENANT_DOMAIN_MAP. Удалите старую запись перед подключением через кабинет"});
 }
 const token=crypto.randomBytes(24).toString("hex");
 try{
  const existing=db.prepare("SELECT id,status FROM tenant_domains WHERE hostname=? COLLATE NOCASE").get(hostname);
  let id;
  if(existing){
   if(existing.status!=="disabled")return res.status(409).json({error:"Этот домен уже подключён или ожидает проверки"});
   db.prepare("UPDATE tenant_domains SET tenant_id=?,verification_token=?,status='pending',created_at=CURRENT_TIMESTAMP,verified_at=NULL WHERE id=?").run(tenantId,token,existing.id);
   id=existing.id;
  }else{
   const result=db.prepare("INSERT INTO tenant_domains(tenant_id,hostname,verification_token,status) VALUES(?,?,?,'pending')").run(tenantId,hostname,token);
   id=Number(result.lastInsertRowid);
  }
  writePlatformAudit(req,"platform.domain.add","tenant_domain",id,{tenantId,hostname});
  res.status(201).json({domain:{id,tenantId,hostname,status:"pending",verificationToken:token,txtRecordName:"_topavto-verification."+hostname}});
 }catch(error){
  if(String(error.code||"").includes("CONSTRAINT"))return res.status(409).json({error:"Этот домен уже подключён или ожидает проверки"});
  throw error;
 }
});
app.post("/api/platform/domains/:id/verify",platformAuth,platformAdmin,async(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({error:"Некорректный идентификатор домена"});
 const domain=db.prepare("SELECT id,tenant_id tenantId,hostname,verification_token verificationToken,status FROM tenant_domains WHERE id=?").get(id);
 if(!domain)return res.status(404).json({error:"Домен не найден"});
 if(domain.status==="active")return res.json({ok:true,id,status:"active"});
 if(tenantRegistryCount()>1){
  const blockers=secondTenantIsolationBlockers();
  if(blockers.length)return tenantIsolationBlockedResponse(res,blockers);
 }
 let records;
 try{records=await resolveTxt("_topavto-verification."+domain.hostname)}catch(error){
  const missing=["ENODATA","ENOTFOUND"].includes(error.code);
  return res.status(missing?400:503).json({error:missing?"TXT-запись пока не найдена. Проверьте DNS и повторите проверку позже":"DNS-проверка временно недоступна. Повторите попытку позже"});
 }
 if(!hasTenantDomainTxtProof(records,domain.verificationToken))return res.status(400).json({error:"TXT-запись найдена, но код подтверждения не совпадает"});
 db.prepare("UPDATE tenant_domains SET status='active',verified_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").run(id);
 writePlatformAudit(req,"platform.domain.verify","tenant_domain",id,{tenantId:domain.tenantId,hostname:domain.hostname});
 res.json({ok:true,id,status:"active",hostname:domain.hostname});
});
app.delete("/api/platform/domains/:id",platformAuth,platformAdmin,(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({error:"Некорректный идентификатор домена"});
 const domain=db.prepare("SELECT id,tenant_id tenantId,hostname,status FROM tenant_domains WHERE id=?").get(id);
 if(!domain)return res.status(404).json({error:"Домен не найден"});
 db.prepare("UPDATE tenant_domains SET status='disabled',verified_at=NULL WHERE id=?").run(id);
 writePlatformAudit(req,"platform.domain.remove","tenant_domain",id,{tenantId:domain.tenantId,hostname:domain.hostname,status:domain.status});
 res.json({ok:true,id});
});
app.get("/api/platform/readiness",platformAuth,platformAdmin,(req,res)=>{
 const blockers=getTenantIsolationBlockers(db);
 res.json({ready:blockers.length===0,blockers,tenantCount:tenantRegistryCount(),checkedAt:new Date().toISOString()});
});
app.get("/api/platform/overview",platformAuth,platformAdmin,(req,res)=>{
 const totals=db.prepare(`SELECT
  COUNT(*) total,
  SUM(status='active') active,
  SUM(status='trial') trial,
  SUM(status='suspended') suspended
  FROM tenants`).get();
 const cars=db.prepare("SELECT COUNT(*) total FROM cars").get().total;
 const bookings=db.prepare("SELECT COUNT(*) total,SUM(status='pending_review') pending,SUM(status='confirmed') confirmed FROM bookings").get();
 const members=db.prepare("SELECT COUNT(DISTINCT user_id) total FROM tenant_memberships WHERE status='active'").get().total;
 const recent=db.prepare(`SELECT t.id,t.name,t.slug,t.status,t.plan_code planCode,t.created_at createdAt,
  (SELECT COUNT(*) FROM tenant_memberships m WHERE m.tenant_id=t.id AND m.status='active') activeMembers,
  (SELECT COUNT(*) FROM cars c WHERE c.tenant_id=t.id) cars,
  (SELECT COUNT(*) FROM bookings b WHERE b.tenant_id=t.id) bookings,
  (SELECT COUNT(*) FROM bookings b WHERE b.tenant_id=t.id AND b.status='pending_review') pendingBookings
  FROM tenants t ORDER BY t.id DESC`).all();
 res.json({organizations:{total:Number(totals.total||0),active:Number(totals.active||0),trial:Number(totals.trial||0),suspended:Number(totals.suspended||0)},usage:{cars:Number(cars||0),bookings:Number(bookings.total||0),pendingBookings:Number(bookings.pending||0),confirmedBookings:Number(bookings.confirmed||0),members:Number(members||0)},billing:{enabled:false,message:"Биллинг подписок пока не подключён"},recent});
});
app.get("/api/platform/tenants",platformAuth,platformAdmin,(req,res)=>{
 const tenants=db.prepare("SELECT t.id,t.name,t.slug,t.status,t.plan_code planCode,t.created_at createdAt,(SELECT COUNT(*) FROM tenant_memberships m WHERE m.tenant_id=t.id AND m.status='active') activeMembers FROM tenants t ORDER BY t.id").all();
 res.json({tenants});
});
app.post("/api/platform/tenants",platformAuth,platformAdmin,(req,res)=>{
 const p=z.object({
  name:z.string().trim().min(2).max(120),
  slug:z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/),
  ownerName:z.string().trim().min(2).max(80),
  ownerPhone:z.string().trim().min(10).max(30),
  planCode:z.enum(["starter","business","pro","founding"]).optional().default("starter")
 }).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Укажите название автопроката, адресный идентификатор, имя и телефон владельца"});
 const ownerPhone=normalizeRuPhone(p.data.ownerPhone);
 if(!ownerPhone)return res.status(400).json({error:"Введите корректный российский номер телефона владельца"});
 const readinessBlockers=secondTenantIsolationBlockers();
 if(readinessBlockers.length)return tenantIsolationBlockedResponse(res,readinessBlockers);
 const create=db.transaction(()=>{
  if(db.prepare("SELECT 1 FROM tenants WHERE slug=? COLLATE NOCASE").get(p.data.slug))throw Object.assign(new Error("Такой адресный идентификатор уже занят"),{status:409});
  let owner=db.prepare("SELECT id,name,email,phone,role,is_active FROM users WHERE phone_e164=?").get(ownerPhone),temporaryPassword=null;
  if(owner){
   if(owner.role!=="customer"||!owner.is_active)throw Object.assign(new Error("Этот телефон уже принадлежит неактивному аккаунту или аккаунту другого типа"),{status:409});
  }else{
   temporaryPassword=crypto.randomBytes(24).toString("base64url");
   const syntheticEmail="phone+"+ownerPhone.replace(/\D/g,"")+"@topavto.local";
   const ownerId=Number(db.prepare("INSERT INTO users(name,email,phone,phone_e164,password_hash,role,is_active,must_change_password) VALUES(?,?,?,?,?,'customer',1,1)")
    .run(p.data.ownerName,syntheticEmail,ownerPhone,ownerPhone,bcrypt.hashSync(temporaryPassword,12)).lastInsertRowid);
   owner={id:ownerId,name:p.data.ownerName,email:syntheticEmail,phone:ownerPhone,role:"customer",is_active:1};
  }
  const result=db.prepare("INSERT INTO tenants(name,slug,status,plan_code) VALUES(?,?, 'trial', ?)").run(p.data.name,p.data.slug,p.data.planCode);
  const tenantId=Number(result.lastInsertRowid);
  db.prepare("INSERT INTO tenant_memberships(tenant_id,user_id,tenant_role,status) VALUES(?,?,'owner','active')").run(tenantId,owner.id);
  return {tenantId,owner,temporaryPassword,ownerCreated:!!temporaryPassword};
 });
 let created;
 try{created=create()}catch(error){return res.status(error.status||500).json({error:error.message||"Не удалось подключить организацию"});}
 writePlatformAudit(req,"platform.tenant.create","tenant",created.tenantId,{slug:p.data.slug,planCode:p.data.planCode,ownerId:created.owner.id,ownerCreated:created.ownerCreated});
 res.status(201).json({tenant:{id:created.tenantId,name:p.data.name,slug:p.data.slug,status:"trial",planCode:p.data.planCode,owner:{id:created.owner.id,name:created.owner.name,phone:created.owner.phone,created:created.ownerCreated}},temporaryPassword:created.temporaryPassword,domainSetupRequired:true});
});
app.patch("/api/platform/tenants/:id/plan",platformAuth,platformAdmin,(req,res)=>{
 const p=z.object({planCode:z.enum(["starter","business","pro","founding"])}).safeParse(req.body);
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<=0||!p.success)return res.status(400).json({error:"Некорректная организация или тариф"});
 const tenant=db.prepare("SELECT id FROM tenants WHERE id=?").get(id);
 if(!tenant)return res.status(404).json({error:"Организация не найдена"});
 db.prepare("UPDATE tenants SET plan_code=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(p.data.planCode,id);
 writePlatformAudit(req,"platform.tenant.plan.update","tenant",id,{planCode:p.data.planCode});
 res.json({ok:true,id,planCode:p.data.planCode,billingRequired:true});
});
app.patch("/api/platform/tenants/:id/status",platformAuth,platformAdmin,(req,res)=>{
 const p=z.object({status:z.enum(["trial","active","suspended"])}).safeParse(req.body);
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<=0||!p.success)return res.status(400).json({error:"Некорректная организация или статус"});
 if(db.prepare("SELECT id FROM tenants WHERE id=?").get(id)===undefined)return res.status(404).json({error:"Организация не найдена"});
 if(["active","trial"].includes(p.data.status) && tenantRegistryCount()>1){
  const blockers=secondTenantIsolationBlockers();
  if(blockers.length)return tenantIsolationBlockedResponse(res,blockers);
 }
 db.prepare("UPDATE tenants SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(p.data.status,id);
 writePlatformAudit(req,"platform.tenant.status.update","tenant",id,{status:p.data.status});
 res.json({ok:true,id,status:p.data.status});
});
app.get("/api/business/workspace",auth,admin,(req,res)=>{
 const tenant=db.prepare("SELECT id,name,slug,status,plan_code,created_at createdAt FROM tenants WHERE id=?").get(req.tenant.tenantId);
 if(!tenant)return res.status(404).json({error:"Организация не найдена"});
 const tenantId=req.tenant.tenantId;
 const team=db.prepare("SELECT COUNT(*) count FROM tenant_memberships WHERE tenant_id=? AND tenant_role IN ('owner','manager') AND status='active'").get(tenantId).count;
 const customers=db.prepare("SELECT COUNT(*) count FROM tenant_memberships WHERE tenant_id=? AND tenant_role='customer' AND status='active'").get(tenantId).count;
 const cars=db.prepare("SELECT COUNT(*) total,SUM(active=1) active FROM cars WHERE tenant_id=?").get(tenantId);
 const bookings=db.prepare("SELECT COUNT(*) total,SUM(status='pending_review') pending,SUM(status='confirmed') confirmed FROM bookings WHERE tenant_id=?").get(tenantId);
 const domains=db.prepare("SELECT hostname,status,created_at createdAt,verified_at verifiedAt FROM tenant_domains WHERE tenant_id=? ORDER BY id DESC").all(tenantId);
 res.json({
  organization:{...tenant,planCode:tenant.plan_code,createdAt:tenant.createdAt},
  account:{id:req.user.id,name:req.user.name,email:req.user.email,phone:req.user.phone,role:req.tenant.tenantRole},
  metrics:{team,customers,cars:{total:Number(cars.total||0),active:Number(cars.active||0)},bookings:{total:Number(bookings.total||0),pending:Number(bookings.pending||0),confirmed:Number(bookings.confirmed||0)}},
  domains
 });
});
app.get("/api/admin/session",auth,admin,(req,res)=>res.json({user:req.user}));
app.get("/api/admin/loyalty/settings",auth,admin,(req,res)=>res.json({settings:getLoyaltySettings(req.tenant.tenantId)}));
app.put("/api/admin/loyalty/settings",auth,admin,(req,res)=>{
 const p=z.object({earnPercent:z.number().int().min(0).max(20),maxRedeemPercent:z.number().int().min(0).max(50)}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Кэшбэк должен быть 0–20%, списание — 0–50%"});
 const updateSetting=db.prepare("INSERT INTO tenant_settings(tenant_id,key,value) VALUES(?,?,?) ON CONFLICT(tenant_id,key) DO UPDATE SET value=excluded.value");
 updateSetting.run(req.tenant.tenantId,"loyalty_earn_percent",String(p.data.earnPercent));
 updateSetting.run(req.tenant.tenantId,"loyalty_max_redeem_percent",String(p.data.maxRedeemPercent));
 writeAudit(req,"loyalty.settings.update","loyalty_settings","1",p.data);
 res.json({ok:true,settings:getLoyaltySettings(req.tenant.tenantId)});
});
app.get("/api/admin/extras",auth,admin,(req,res)=>{
 const extras=db.prepare("SELECT id,code,name,description,price_type priceType,price,active,created_at createdAt FROM extra_services WHERE tenant_id=? ORDER BY name").all(req.tenant.tenantId).map(x=>({...x,active:!!x.active}));
 res.json({extras});
});
app.post("/api/admin/extras",auth,admin,(req,res)=>{
 const p=z.object({
  code:z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{2,32}$/),
  name:z.string().trim().min(2).max(80),
  description:z.string().trim().max(300).optional().default(""),
  priceType:z.enum(["daily","fixed"]),
  price:z.number().int().min(0).max(1000000),
  active:z.boolean().optional().default(true)
 }).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Проверьте код, название, тип тарифа и стоимость"});
 if(db.prepare("SELECT id FROM extra_services WHERE tenant_id=? AND code=? COLLATE NOCASE").get(req.tenant.tenantId,p.data.code))return res.status(409).json({error:"Услуга с таким кодом уже существует"});
 const r=db.prepare("INSERT INTO extra_services(tenant_id,code,name,description,price_type,price,active) VALUES(?,?,?,?,?,?,?)")
  .run(req.tenant.tenantId,p.data.code,p.data.name,p.data.description,p.data.priceType,p.data.price,p.data.active?1:0);
 const extraId=Number(r.lastInsertRowid);writeAudit(req,"extra.create","extra_service",extraId,{code:p.data.code,priceType:p.data.priceType,price:p.data.price});
 res.status(201).json({id:extraId,code:p.data.code});
});
app.patch("/api/admin/extras/:id",auth,admin,(req,res)=>{
 const p=z.object({active:z.boolean()}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Укажите статус услуги"});
 const r=db.prepare("UPDATE extra_services SET active=? WHERE id=? AND tenant_id=?").run(p.data.active?1:0,Number(req.params.id),req.tenant.tenantId);
 if(!r.changes)return res.status(404).json({error:"Услуга не найдена"});
 writeAudit(req,"extra.active.update","extra_service",req.params.id,{active:p.data.active});
 res.json({ok:true,active:p.data.active});
});
app.get("/api/admin/promos",auth,admin,(req,res)=>{
 const promos=db.prepare("SELECT id,code,discount_type discountType,discount_value discountValue,max_uses maxUses,used_count usedCount,starts_at startsAt,ends_at endsAt,active,created_at createdAt FROM promo_codes WHERE tenant_id=? ORDER BY created_at DESC").all(req.tenant.tenantId);
 res.json({promos:promos.map(p=>({...p,active:!!p.active}))});
});
app.post("/api/admin/promos",auth,admin,(req,res)=>{
 const p=z.object({
  code:z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,32}$/),
  discountType:z.enum(["percent","fixed"]),
  discountValue:z.number().int().positive().max(1000000),
  maxUses:z.number().int().positive().nullable().optional().default(null),
  startsAt:z.string().nullable().optional().default(null),
  endsAt:z.string().nullable().optional().default(null),
  active:z.boolean().optional().default(true)
 }).safeParse(req.body);
 if(!p.success|| (p.data.discountType==="percent"&&p.data.discountValue>100) || (p.data.startsAt&&!isDateOnly(p.data.startsAt)) || (p.data.endsAt&&!isDateOnly(p.data.endsAt)) || (p.data.startsAt&&p.data.endsAt&&p.data.startsAt>p.data.endsAt))return res.status(400).json({error:"Проверьте код, скидку, лимит и даты действия"});
 if(db.prepare("SELECT id FROM promo_codes WHERE tenant_id=? AND code=? COLLATE NOCASE").get(req.tenant.tenantId,p.data.code))return res.status(409).json({error:"Такой промокод уже существует"});
 const r=db.prepare("INSERT INTO promo_codes(tenant_id,code,discount_type,discount_value,max_uses,starts_at,ends_at,active) VALUES(?,?,?,?,?,?,?,?)")
  .run(req.tenant.tenantId,p.data.code,p.data.discountType,p.data.discountValue,p.data.maxUses,p.data.startsAt,p.data.endsAt,p.data.active?1:0);
 const promoId=Number(r.lastInsertRowid);writeAudit(req,"promo.create","promo",promoId,{code:p.data.code,discountType:p.data.discountType,discountValue:p.data.discountValue,maxUses:p.data.maxUses});
 res.status(201).json({id:promoId,code:p.data.code});
});
app.patch("/api/admin/promos/:id",auth,admin,(req,res)=>{
 const p=z.object({active:z.boolean()}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Укажите статус промокода"});
 const r=db.prepare("UPDATE promo_codes SET active=? WHERE id=? AND tenant_id=?").run(p.data.active?1:0,Number(req.params.id),req.tenant.tenantId);
 if(!r.changes)return res.status(404).json({error:"Промокод не найден"});
 writeAudit(req,"promo.active.update","promo",req.params.id,{active:p.data.active});
 res.json({ok:true,active:p.data.active});
});
const backupJobAuth=(req,res,next)=>{
 const expected=process.env.BACKUP_JOB_TOKEN||"";
 const provided=(req.get("authorization")||"").replace(/^Bearer\s+/i,"");
 if(expected.length<32)return res.status(503).json({error:"Автоматическое резервирование не настроено"});
 const supplied=Buffer.from(provided),configured=Buffer.from(expected);
 if(supplied.length!==configured.length||!crypto.timingSafeEqual(supplied,configured))return res.status(401).json({error:"Недействительный токен резервного копирования"});
 next();
};
const createEncryptedBackup=async(req,res)=>{
 if(!process.env.BACKUP_ENCRYPTION_KEY)return res.status(503).json({error:"Шифрование резервных копий не настроено"});
 const tempDir=fs.mkdtempSync(path.join(os.tmpdir(),"topavto-backup-"));
 const databasePath=path.join(tempDir,"database.sqlite"),archivePath=path.join(tempDir,"topavto-backup.tar.gz"),encryptedPath=path.join(tempDir,"topavto-backup.tavbak");
 const cleanup=()=>{try{fs.rmSync(tempDir,{recursive:true,force:true})}catch{}};
 try{
  await db.backup(databasePath);
  const backupDatabase=new Database(databasePath,{readonly:true,fileMustExist:true});
  try{
   const integrity=backupDatabase.pragma("integrity_check");
   if(integrity.length!==1||integrity[0].integrity_check!=="ok")throw new Error("Резервная копия базы не прошла integrity_check");
   const foreignKeys=backupDatabase.pragma("foreign_key_check");
   if(foreignKeys.length)throw new Error("В резервной копии обнаружены нарушения внешних ключей");
  }finally{backupDatabase.close();}
  const uploadFiles=[];
  const collectUploads=(directory,relative="")=>{
   for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
    const fullPath=path.join(directory,entry.name),relativePath=relative?path.posix.join(relative,entry.name):entry.name;
    const stat=fs.lstatSync(fullPath);
    if(stat.isSymbolicLink())throw new Error("Резервная копия не поддерживает символические ссылки");
    if(stat.isDirectory())collectUploads(fullPath,relativePath);
    else if(stat.isFile())uploadFiles.push({path:relativePath,size:stat.size,sha256:crypto.createHash("sha256").update(fs.readFileSync(fullPath)).digest("hex")});
    else throw new Error("Обнаружен неподдерживаемый тип файла в каталоге документов");
   }
  };
  collectUploads(privateDir);
  uploadFiles.sort((a,b)=>a.path.localeCompare(b.path));
  const manifest={format:"topavto-backup",version:1,createdAt:new Date().toISOString(),database:{file:"database.sqlite",size:fs.statSync(databasePath).size,sha256:crypto.createHash("sha256").update(fs.readFileSync(databasePath)).digest("hex")},uploads:{directory:path.basename(privateDir),files:uploadFiles}};
  fs.writeFileSync(path.join(tempDir,"manifest.json"),JSON.stringify(manifest,null,2),{mode:0o600});
  await new Promise((resolve,reject)=>{
   const tar=spawn("tar",["-czf",archivePath,"-C",tempDir,"manifest.json","database.sqlite","-C",path.dirname(privateDir),path.basename(privateDir)]);
   let errorText="";
   tar.stderr.on("data",chunk=>{errorText+=chunk.toString()});
   tar.once("error",reject);
   tar.once("close",code=>code===0?resolve():reject(new Error(errorText||"Не удалось собрать архив")));
  });
  await encryptBackupFile(archivePath,encryptedPath,process.env.BACKUP_ENCRYPTION_KEY);
  const stamp=new Date().toISOString().slice(0,10);
  writePlatformAudit(req,"backup.encrypted.create","backup",stamp,{encrypted:true,includesDatabase:true,includesPrivateUploads:true,delivery:"internal-job"});
  res.setHeader("Cache-Control","private, no-store");
  res.setHeader("Pragma","no-cache");
  res.setHeader("X-Content-Type-Options","nosniff");
  res.setHeader("Content-Type","application/octet-stream");
  res.download(encryptedPath,"topavto-backup-"+stamp+".tavbak",cleanup);
 }catch(error){
  cleanup();
  console.error("[BACKUP_CREATE_FAILED]",error.message);
  if(!res.headersSent)res.status(500).json({error:"Не удалось создать зашифрованную резервную копию"});
 }
};
app.get("/api/admin/backup",auth,admin,(req,res)=>res.status(501).json({error:"Резервная копия всей платформы доступна только оператору платформы. Экспорт данных отдельной организации будет добавлен отдельно."}));
app.get("/api/internal/backup",backupJobAuth,rateLimit({windowMs:60*60*1000,limit:2,standardHeaders:"draft-7"}),createEncryptedBackup);

const auditQuery=z.object({
 from:z.string().optional(),to:z.string().optional(),
 actorRole:z.enum(["owner","manager","admin","operator","mechanic","accountant","customer","system"]).optional(),
 action:z.string().trim().min(1).max(100).optional(),
 entityType:z.string().trim().min(1).max(100).optional(),
 search:z.string().trim().max(120).optional(),
 limit:z.coerce.number().int().min(1).max(500).optional().default(200),
 offset:z.coerce.number().int().min(0).max(100000).optional().default(0)
});
const buildAuditWhere=query=>{
 const clauses=[],values=[];
 if(query.from) {clauses.push("date(created_at)>=date(?)");values.push(query.from);}
 if(query.to) {clauses.push("date(created_at)<=date(?)");values.push(query.to);}
 if(query.actorRole){clauses.push("actor_role=?");values.push(query.actorRole);}
 if(query.action){clauses.push("action=?");values.push(query.action);}
 if(query.entityType){clauses.push("entity_type=?");values.push(query.entityType);}
 if(query.search){clauses.push("(action LIKE ? OR entity_type LIKE ? OR entity_id LIKE ? OR details_json LIKE ?)");const term="%"+query.search+"%";values.push(term,term,term,term);}
 return {where:clauses.length?" WHERE "+clauses.join(" AND "):"",values};
};
app.get("/api/admin/audit",auth,admin,(req,res)=>{
 const p=auditQuery.safeParse(req.query);
 if(!p.success|| (p.data.from&&!isDateOnly(p.data.from)) || (p.data.to&&!isDateOnly(p.data.to)) || (p.data.from&&p.data.to&&p.data.from>p.data.to))return res.status(400).json({error:"Проверьте фильтры журнала аудита"});
 const {where,values}=buildAuditWhere(p.data);
 const scopedWhere=(where?" AND ":" WHERE ")+"a.tenant_id=?";
 const total=db.prepare("SELECT COUNT(*) total FROM audit_logs a"+where+scopedWhere).get(...values,req.tenant.tenantId).total;
 const events=db.prepare("SELECT a.id,a.actor_user_id actorUserId,COALESCE((SELECT name FROM users u WHERE u.id=a.actor_user_id),'') actorName,a.actor_role actorRole,a.action,a.entity_type entityType,a.entity_id entityId,a.details_json detailsJson,a.created_at createdAt FROM audit_logs a"+where+scopedWhere+" ORDER BY a.id DESC LIMIT ? OFFSET ?").all(...values,req.tenant.tenantId,p.data.limit,p.data.offset);
 res.json({events:events.map(e=>({...e,details:JSON.parse(e.detailsJson||"{}"),detailsJson:undefined})),total,limit:p.data.limit,offset:p.data.offset});
});
app.get("/api/admin/audit/export",auth,admin,(req,res)=>{
 const p=auditQuery.omit({limit:true,offset:true}).safeParse(req.query);
 if(!p.success|| (p.data.from&&!isDateOnly(p.data.from)) || (p.data.to&&!isDateOnly(p.data.to)) || (p.data.from&&p.data.to&&p.data.from>p.data.to))return res.status(400).json({error:"Проверьте фильтры журнала аудита"});
 const {where,values}=buildAuditWhere(p.data);
 const scopedWhere=(where?" AND ":" WHERE ")+"a.tenant_id=?";
 const events=db.prepare("SELECT a.actor_user_id actorUserId,COALESCE((SELECT name FROM users u WHERE u.id=a.actor_user_id),'') actorName,a.actor_role actorRole,a.action,a.entity_type entityType,a.entity_id entityId,a.details_json detailsJson,a.created_at createdAt FROM audit_logs a"+where+scopedWhere+" ORDER BY a.id DESC LIMIT 5000").all(...values,req.tenant.tenantId);
 const cell=csvCell;
 const lines=[["Дата","ID сотрудника","Сотрудник","Роль","Действие","Тип объекта","ID объекта","Детали"],...events.map(e=>[e.createdAt,e.actorUserId,e.actorName,e.actorRole,e.action,e.entityType,e.entityId,e.detailsJson||"{}"])]
  .map(row=>row.map(cell).join(";"));
 res.setHeader("Content-Type","text/csv; charset=utf-8");
 res.setHeader("Content-Disposition",'attachment; filename="topavto-audit.csv"');
 res.send("\uFEFF"+lines.join("\r\n"));
});
app.get("/api/admin/staff",auth,admin,(req,res)=>{
 const staff=db.prepare("SELECT u.id,u.name,u.email,u.phone,tm.tenant_role staffRole,CASE WHEN tm.status='active' AND u.is_active=1 THEN 1 ELSE 0 END isActive,u.created_at createdAt,(u.role='admin') isProtected FROM tenant_memberships tm JOIN users u ON u.id=tm.user_id WHERE tm.tenant_id=? AND tm.tenant_role IN ('owner','manager') ORDER BY CASE WHEN tm.tenant_role='owner' THEN 0 ELSE 1 END,u.name")
  .all(req.tenant.tenantId).map(user=>({...user,isActive:!!user.isActive,isProtected:!!user.isProtected}));
 res.json({staff});
});
app.post("/api/admin/staff",auth,admin,(req,res)=>{
 const p=z.object({
  name:z.string().trim().min(2).max(80),
  email:z.string().trim().email().max(160),
  password:z.string().min(12).max(100),
  phone:z.string().trim().max(30).optional().default(""),
  staffRole:z.enum(["owner","manager"])
 }).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Проверьте имя, email, пароль (не менее 12 символов) и тип аккаунта"});
 if(db.prepare("SELECT id FROM users WHERE email=?").get(p.data.email))return res.status(409).json({error:"Пользователь с таким email уже существует"});
 const createStaff=db.transaction(()=>{
  const r=db.prepare("INSERT INTO users(name,email,phone,password_hash,role,staff_role,staff_position,must_change_password) VALUES(?,?,?,?, 'customer', 'manager', ?, 1)").run(p.data.name,p.data.email,p.data.phone,bcrypt.hashSync(p.data.password,12),p.data.staffRole);
  const id=Number(r.lastInsertRowid);
  db.prepare("INSERT INTO tenant_memberships(tenant_id,user_id,tenant_role,status) VALUES(?,?,?,'active')").run(req.tenant.tenantId,id,p.data.staffRole);
  return id;
 });
 const staffId=createStaff();writeAudit(req,"staff.create","staff",staffId,{staffRole:p.data.staffRole,tenantId:req.tenant.tenantId});
 res.status(201).json({staff:{id:staffId,name:p.data.name,email:p.data.email,phone:p.data.phone,staffRole:p.data.staffRole}});
});
app.post("/api/admin/staff/link",auth,admin,(req,res)=>{
 const p=z.object({
  email:z.string().trim().email().max(160),
  staffRole:z.enum(["owner","manager"])
 }).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Укажите корректный email и роль сотрудника"});
 const target=db.prepare("SELECT id,name,email,phone,role,is_active FROM users WHERE email=? COLLATE NOCASE").get(p.data.email);
 if(!target||target.role!=="customer"||!target.is_active)return res.status(404).json({error:"Активный пользователь не найден"});
 if(db.prepare("SELECT 1 FROM tenant_memberships WHERE tenant_id=? AND user_id=?").get(req.tenant.tenantId,target.id))return res.status(409).json({error:"Пользователь уже подключён к этой организации"});
 db.prepare("INSERT INTO tenant_memberships(tenant_id,user_id,tenant_role,status) VALUES(?,?,?,'active')").run(req.tenant.tenantId,target.id,p.data.staffRole);
 writeAudit(req,"staff.link","staff",target.id,{staffRole:p.data.staffRole,tenantId:req.tenant.tenantId});
 res.status(201).json({staff:{id:target.id,name:target.name,email:target.email,phone:target.phone,staffRole:p.data.staffRole}});
});
app.patch("/api/admin/staff/:id/role",auth,admin,(req,res)=>{
 const p=z.object({staffRole:z.enum(["owner","manager"])}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Допустимые типы аккаунта: владелец или управляющий"});
 const r=db.prepare("UPDATE tenant_memberships SET tenant_role=? WHERE tenant_id=? AND user_id=? AND tenant_role IN ('owner','manager') AND EXISTS (SELECT 1 FROM users u WHERE u.id=tenant_memberships.user_id AND u.role='customer')").run(p.data.staffRole,req.tenant.tenantId,Number(req.params.id));
 if(!r.changes)return res.status(404).json({error:"Рабочий аккаунт не найден"});
 db.prepare("UPDATE users SET token_version=token_version+1 WHERE id=?").run(Number(req.params.id));
 writeAudit(req,"staff.role.update","staff",req.params.id,{staffRole:p.data.staffRole,sessionsRevoked:true,tenantId:req.tenant.tenantId,revocationScope:"all_user_sessions"});
 res.json({ok:true,staffRole:p.data.staffRole,sessionsRevoked:true,revocationScope:"all_user_sessions"});
});
app.patch("/api/admin/staff/:id/status",auth,admin,(req,res)=>{
 const p=z.object({active:z.boolean()}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Укажите корректный статус учётной записи"});
 const id=Number(req.params.id),staff=db.prepare("SELECT tm.status FROM tenant_memberships tm JOIN users u ON u.id=tm.user_id WHERE tm.tenant_id=? AND tm.user_id=? AND tm.tenant_role IN ('owner','manager') AND u.role='customer'").get(req.tenant.tenantId,id);
 if(!staff)return res.status(404).json({error:"Рабочий аккаунт не найден"});
 const currentActive=staff.status==="active";
 if(currentActive===p.data.active)return res.json({ok:true,active:p.data.active,unchanged:true});
 db.prepare("UPDATE tenant_memberships SET status=? WHERE tenant_id=? AND user_id=? AND tenant_role IN ('owner','manager') AND EXISTS (SELECT 1 FROM users u WHERE u.id=tenant_memberships.user_id AND u.role='customer')").run(p.data.active?"active":"suspended",req.tenant.tenantId,id);
 db.prepare("UPDATE users SET token_version=token_version+1 WHERE id=?").run(id);
 writeAudit(req,"staff.status.update","staff",id,{active:p.data.active,sessionsRevoked:true,tenantId:req.tenant.tenantId,revocationScope:"all_user_sessions"});
 res.json({ok:true,active:p.data.active,sessionsRevoked:true,revocationScope:"all_user_sessions"});
});

const normalizeRuPhone=value=>{let d=String(value||"").replace(/\D/g,"");if(d.length===11&&d[0]==="8")d="7"+d.slice(1);if(d.length===10)d="7"+d;return /^7\d{10}$/.test(d)?"+"+d:null;};
const booking=z.object({carId:z.number().int().positive(),startDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),endDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),customerName:z.string().trim().min(2).max(80),customerPhone:z.string().trim().min(7).max(30),promoCode:z.string().trim().max(32).optional().default(""),extras:z.array(z.object({serviceId:z.number().int().positive(),quantity:z.number().int().min(1).max(10).optional().default(1)})).max(10).optional().default([]),loyaltyPoints:z.number().int().min(0).max(1000000).optional().default(0)});
const isDateOnly=s=>{if(typeof s!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(s))return false;const d=new Date(s+"T00:00:00Z");return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===s;};
const diff=(a,b)=>Math.round((Date.parse(b+"T00:00:00Z")-Date.parse(a+"T00:00:00Z"))/86400000);
const getActivePromo=(code,tenantId)=>{
 const promo=db.prepare("SELECT * FROM promo_codes WHERE tenant_id=? AND code=? COLLATE NOCASE AND active=1").get(tenantId,String(code||"").trim().toUpperCase());
 const today=new Date().toISOString().slice(0,10);
 if(!promo|| (promo.starts_at&&today<promo.starts_at) || (promo.ends_at&&today>promo.ends_at) || (promo.max_uses!==null&&promo.used_count>=promo.max_uses))return null;
 return promo;
};
const calculatePromoDiscount=(promo,subtotal)=>!promo?0:Math.min(subtotal,promo.discount_type==="percent"?Math.round(subtotal*promo.discount_value/100):promo.discount_value);
const getLongRentalDiscount=()=>0; // Legacy percentage rules are retained for data compatibility but no longer affect prices.
const releasePromoRedemption=db.transaction((bookingId,tenantId)=>{
 const booking=db.prepare("SELECT tenant_id FROM bookings WHERE id=? AND tenant_id=?").get(bookingId,tenantId);
 if(!booking)return;
 // The supplied tenantId was verified by the booking lookup above.
 if(db.prepare("SELECT id FROM payments WHERE tenant_id=? AND booking_id=? AND status='paid' LIMIT 1").get(tenantId,bookingId))return;
 const redemption=db.prepare("SELECT promo_code_id FROM promo_redemptions WHERE tenant_id=? AND booking_id=?").get(tenantId,bookingId);
 if(!redemption)return;
 db.prepare("DELETE FROM promo_redemptions WHERE tenant_id=? AND booking_id=?").run(tenantId,bookingId);
 db.prepare("UPDATE promo_codes SET used_count=MAX(0,used_count-1) WHERE tenant_id=? AND id=?").run(tenantId,redemption.promo_code_id);
});
const getLoyaltySettings=tenantId=>{
 const rows=db.prepare("SELECT key,value FROM tenant_settings WHERE tenant_id=? AND key IN ('loyalty_earn_percent','loyalty_max_redeem_percent')").all(tenantId);
 const values=Object.fromEntries(rows.map(row=>[row.key,Number(row.value)||0]));
 return {earnPercent:values.loyalty_earn_percent||0,maxRedeemPercent:values.loyalty_max_redeem_percent||0};
};
const requireApprovedDocuments=tenantId=>db.prepare("SELECT value FROM tenant_settings WHERE tenant_id=? AND key='require_approved_documents'").get(tenantId)?.value==="true";
const missingApprovedDocuments=(bookingId,tenantId)=>{
 const rows=db.prepare("SELECT document_type documentType,status FROM documents WHERE tenant_id=? AND booking_id=?").all(tenantId,bookingId);
 return ["passport","driver_license"].filter(type=>!rows.some(doc=>doc.documentType===type&&doc.status==="approved"));
};
const restoreLoyaltyForBooking=db.transaction((bookingId,tenantId)=>{
 const booking=db.prepare("SELECT tenant_id FROM bookings WHERE id=? AND tenant_id=?").get(bookingId,tenantId);
 if(!booking)return 0;
 // The supplied tenantId was verified by the booking lookup above.
 if(db.prepare("SELECT id FROM payments WHERE tenant_id=? AND booking_id=? AND status='paid' LIMIT 1").get(tenantId,bookingId))return 0;
 const redemption=db.prepare("SELECT user_id userId,points FROM loyalty_ledger WHERE tenant_id=? AND booking_id=? AND event_type='redeem'").get(tenantId,bookingId);
 if(!redemption||db.prepare("SELECT id FROM loyalty_ledger WHERE tenant_id=? AND booking_id=? AND event_type='refund'").get(tenantId,bookingId))return 0;
 const points=Math.abs(redemption.points),membership=db.prepare("SELECT loyalty_points FROM tenant_memberships WHERE tenant_id=? AND user_id=?").get(tenantId,redemption.userId);
 if(!membership||points<=0)return 0;
 const balance=membership.loyalty_points+points;
 db.prepare("UPDATE tenant_memberships SET loyalty_points=? WHERE tenant_id=? AND user_id=?").run(balance,tenantId,redemption.userId);
 db.prepare("INSERT INTO loyalty_ledger(tenant_id,user_id,booking_id,event_type,points,balance_after,amount_rub) VALUES(?,?,?,'refund',?,?,?)").run(tenantId,redemption.userId,bookingId,points,balance,points);
 return points;
});
const awardLoyaltyForBooking=db.transaction((bookingId,tenantId)=>{
 const booking=db.prepare("SELECT id,tenant_id,user_id userId,status,total_price totalPrice FROM bookings WHERE id=? AND tenant_id=?").get(bookingId,tenantId);
 if(!booking||booking.status!=="completed")return 0;
 // The supplied tenantId was verified by the booking lookup above.
 if(!db.prepare("SELECT id FROM payments WHERE tenant_id=? AND booking_id=? AND status='paid' LIMIT 1").get(tenantId,bookingId))return 0;
 if(db.prepare("SELECT id FROM loyalty_ledger WHERE tenant_id=? AND booking_id=? AND event_type='earn'").get(tenantId,bookingId))return 0;
 const settings=getLoyaltySettings(tenantId);
 if(!settings.earnPercent)return 0;
 const points=Math.floor(booking.totalPrice*settings.earnPercent/100);
 if(points<=0)return 0;
 const membership=db.prepare("SELECT loyalty_points FROM tenant_memberships WHERE tenant_id=? AND user_id=?").get(tenantId,booking.userId);
 if(!membership)return 0;
 const balance=membership.loyalty_points+points;
 db.prepare("UPDATE tenant_memberships SET loyalty_points=? WHERE tenant_id=? AND user_id=?").run(balance,tenantId,booking.userId);
 db.prepare("INSERT INTO loyalty_ledger(tenant_id,user_id,booking_id,event_type,points,balance_after,amount_rub) VALUES(?,?,?,'earn',?,?,?)").run(tenantId,booking.userId,bookingId,points,balance,booking.totalPrice);
 return points;
});


const publicTenantContext=(req,res,next)=>{try{req.tenant=resolvePublicTenant(db,req.hostname);next();}catch(error){if(error instanceof TenantContextError)return res.status(error.status).json({error:error.message,code:error.code});next(error);}};
const carOut=c=>({id:c.id,name:c.name,year:c.year,class:c.class,pricePerDay:c.price_per_day,price7To13:c.price_7_13||null,price14Plus:c.price_14_plus||null,transmission:c.transmission,fuel:c.fuel,seats:c.seats,imageUrl:c.image_url});
const rentalRateFor=(car,days)=>days>=14?(car.price_14_plus||car.price_7_13||car.price_per_day):days>=7?(car.price_7_13||car.price_per_day):car.price_per_day;
const longRentalSavings=(car,days,rate)=>Math.max(0,days*(car.price_per_day-rate));
const bookingOut=b=>({id:b.id,carId:b.car_id,carName:b.car_name,startDate:b.start_date,endDate:b.end_date,days:b.days,pricePerDay:b.price_per_day,discountAmount:b.discount_amount||0,longRentalDiscount:b.long_rental_discount||0,loyaltyPointsUsed:b.loyalty_points_used||0,loyaltyDiscount:b.loyalty_discount||0,promoCode:b.promo_code||null,extrasTotal:b.extras_total||0,totalPrice:b.total_price,status:b.status,reviewStatus:b.review_status||"approved",rejectionReason:b.rejection_reason||"",holdExpiresAt:b.review_status==="pending"&&b.status==="confirmed"&&b.created_at?new Date(new Date(String(b.created_at).replace(" ","T")+"Z").getTime()+4*60*60*1000).toISOString():null,customerName:b.customer_name,customerPhone:b.customer_phone,createdAt:b.created_at});
const getBookingExtras=(bookingId,tenantId)=>db.prepare("SELECT service_id serviceId,service_name name,price_type priceType,price_each priceEach,quantity,total_price totalPrice FROM booking_extras WHERE tenant_id=? AND booking_id=?").all(tenantId,bookingId);

app.get("/api/health",(_,res)=>res.json({ok:true,service:"drivenow-api"}));
const staffLogin=z.object({email:z.string().trim().email(),password:z.string().min(1).max(100),remember:z.boolean().optional().default(false)});
// Keep password login for administrators and staff consoles; customer login is phone OTP only.
app.post("/api/auth/register",(req,res)=>{
 const p=z.object({name:z.string().trim().min(2).max(80),phone:z.string().trim().min(10).max(30),password:z.string().min(8).max(100)}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Укажите имя, корректный российский номер и пароль не короче 8 символов"});
 const phone=normalizeRuPhone(p.data.phone);if(!phone)return res.status(400).json({error:"Введите российский номер в формате +7 900 000-00-00"});
 if(db.prepare("SELECT id FROM users WHERE phone_e164=?").get(phone))return res.status(409).json({error:"Этот номер уже зарегистрирован. Войдите в аккаунт"});
 const email="phone."+phone.slice(1)+"@phone.topavto.local";
 let publicTenant;
 try {
  // Public signup is routed by the verified request host / configured domain
  // map. A client-supplied tenant header must never choose the signup tenant.
  publicTenant=resolvePublicTenant(db,req.hostname);
 } catch(error) {
  if(error instanceof TenantContextError)return res.status(error.status).json({error:error.message,code:error.code});
  throw error;
 }
 if(publicTenant.slug!=="topavto" && tenantRegistryCount()>1){
  const blockers=secondTenantIsolationBlockers();
  if(blockers.length)return tenantIsolationBlockedResponse(res,blockers);
 }
 try{const createCustomer=db.transaction(()=>{
  const id=Number(db.prepare("INSERT INTO users(name,email,phone,phone_e164,password_hash) VALUES(?,?,?,?,?)").run(p.data.name,email,phone,phone,bcrypt.hashSync(p.data.password,12)).lastInsertRowid);
  db.prepare("INSERT INTO tenant_memberships(tenant_id,user_id,tenant_role,status) VALUES(?,?,'customer','active')").run(publicTenant.id,id);
  return id;
 });const id=createCustomer();const row=db.prepare("SELECT * FROM users WHERE id=?").get(id);const user={id:row.id,name:row.name,email:row.email,phone:row.phone,phone_e164:row.phone_e164,role:row.role,staffRole:row.staff_position||row.staff_role||null,tenantId:publicTenant.id,tenantSlug:publicTenant.slug,tenantName:publicTenant.name,tenantRole:"customer",tokenVersion:row.token_version||0,mustChangePassword:false,isActive:true};const token=sign(user,"30d");setSessionCookie(res,token,true,false);res.status(201).json({user});}catch(error){if(String(error.message).includes("UNIQUE"))return res.status(409).json({error:"Этот номер уже зарегистрирован"});throw error;}
});
app.post("/api/auth/login",(req,res)=>{
 const phone=normalizeRuPhone(req.body?.phone ?? req.body?.email ?? req.body?.login);
 if(phone){const p=z.object({phone:z.string().min(10).max(30),password:z.string().min(1).max(100),remember:z.boolean().optional().default(true)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:"Введите номер телефона и пароль"});const row=db.prepare("SELECT * FROM users WHERE phone_e164=?").get(phone);if(!row||row.role!=="customer"||!bcrypt.compareSync(p.data.password,row.password_hash)||row.is_active===0)return res.status(401).json({error:"Неверный номер телефона или пароль"});let tenant;try{tenant=resolveTenantContext(db,row.id,tenantSelectorForRequest(req));}catch(error){if(error instanceof TenantContextError)return res.status(error.status).json({error:error.message,code:error.code});throw error;}const user={id:row.id,name:row.name,email:row.email,phone:row.phone,phone_e164:row.phone_e164,role:row.role,staffRole:row.staff_position||row.staff_role||null,tenantId:tenant.tenantId,tenantSlug:tenant.tenantSlug,tenantName:tenant.tenantName,tenantRole:tenant.tenantRole,tokenVersion:row.token_version||0,mustChangePassword:!!row.must_change_password,isActive:true};const token=sign(user,p.data.remember?"30d":"7d");setSessionCookie(res,token,p.data.remember,["owner","manager"].includes(tenant.tenantRole));return res.json({user});}
 const p=staffLogin.safeParse(req.body);if(!p.success)return res.status(400).json({error:"Введите рабочий email и пароль"});const row=db.prepare("SELECT * FROM users WHERE email=?").get(p.data.email);if(!row||!bcrypt.compareSync(p.data.password,row.password_hash)||row.is_active===0)return res.status(401).json({error:"Неверные учётные данные"});let tenant;try{tenant=resolveTenantContext(db,row.id,tenantSelectorForRequest(req));}catch(error){if(error instanceof TenantContextError)return res.status(error.status).json({error:error.message,code:error.code});throw error;}if(!["owner","manager"].includes(tenant.tenantRole))return res.status(403).json({error:"У этой организации нет рабочего доступа"});const user={id:row.id,name:row.name,email:row.email,phone:row.phone,role:row.role,staffRole:row.staff_position||row.staff_role||null,tenantId:tenant.tenantId,tenantSlug:tenant.tenantSlug,tenantName:tenant.tenantName,tenantRole:tenant.tenantRole,tokenVersion:row.token_version||0,mustChangePassword:!!row.must_change_password,isActive:true};const remember=p.data.remember,token=sign(user,remember?"30d":"7d");setSessionCookie(res,token,remember,true);res.json({user});});
app.post("/api/auth/logout",auth,(req,res)=>{
 db.prepare("UPDATE users SET token_version=token_version+1 WHERE id=?").run(req.user.id);
 writeAudit(req,"auth.logout","user",req.user.id,{sessionsRevoked:true});
 res.clearCookie("drivenow_customer_session",{httpOnly:true,secure:process.env.NODE_ENV!=="development",sameSite:"strict",path:"/api"});
 res.clearCookie("drivenow_staff_session",{httpOnly:true,secure:process.env.NODE_ENV!=="development",sameSite:"strict",path:"/api"});
 res.clearCookie("drivenow_admin_session",{httpOnly:true,secure:process.env.NODE_ENV!=="development",sameSite:"lax",path:"/api/admin"});
 res.json({ok:true,sessionsRevoked:true});
});
app.get("/api/auth/me",auth,(req,res)=>res.json({user:req.user}));
app.post("/api/auth/change-password",auth,(req,res)=>{
 if(req.user.role==="admin")return res.status(403).json({error:"Пароль администратора управляется через секреты Render"});
 const p=z.object({currentPassword:z.string().min(8).max(100),newPassword:z.string().min(12).max(100)}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Новый пароль должен содержать не менее 12 символов"});
 const row=db.prepare("SELECT password_hash,token_version FROM users WHERE id=?").get(req.user.id);
 if(!row||!bcrypt.compareSync(p.data.currentPassword,row.password_hash))return res.status(400).json({error:"Текущий пароль указан неверно"});
 if(p.data.currentPassword===p.data.newPassword)return res.status(400).json({error:"Новый пароль должен отличаться от текущего"});
 const nextVersion=row.token_version+1;
 db.prepare("UPDATE users SET password_hash=?,token_version=?,must_change_password=0 WHERE id=?").run(bcrypt.hashSync(p.data.newPassword,12),nextVersion,req.user.id);
 const user={...req.user,tokenVersion:nextVersion,mustChangePassword:false},token=sign(user,"30d");setSessionCookie(res,token,true,["owner","manager"].includes(req.user.tenantRole));
 writeAudit(req,"auth.password.change","user",req.user.id,{sessionsRevoked:true});
 res.json({ok:true,user});
});
app.patch("/api/profile",auth,(req,res)=>{
 const p=z.object({name:z.string().trim().min(2).max(80),phone:z.string().trim().max(30).optional().default("")}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Проверьте имя и телефон"});
 if(normalizeRuPhone(p.data.phone)!==req.user.phone_e164)return res.status(409).json({error:"Для смены номера обратитесь в поддержку TopAvto, чтобы сохранить безопасность аккаунта"});
 db.prepare("UPDATE users SET name=? WHERE id=?").run(p.data.name,req.user.id);
 const user=db.prepare("SELECT id,name,email,phone,role FROM users WHERE id=?").get(req.user.id);
 res.json({user});
});
app.get("/api/cars",publicTenantContext,(req,res)=>{
 let sql="SELECT * FROM cars WHERE tenant_id=? AND active=1",args=[req.tenant.tenantId];
 if(req.query.class){sql+=" AND class=?";args.push(String(req.query.class));}
 if(req.query.search){sql+=" AND name LIKE ?";args.push("%"+String(req.query.search).slice(0,80)+"%");}
 res.json({cars:db.prepare(sql+" ORDER BY price_per_day").all(...args).map(carOut)});
});
app.get("/api/cars/:id/availability",publicTenantContext,(req,res)=>{
 expirePendingBookingHolds();
 const carId=Number(req.params.id),from=String(req.query.from||""),to=String(req.query.to||"");
 const datePattern=/^\d{4}-\d{2}-\d{2}$/;
 if(!Number.isSafeInteger(carId)||carId<1||!isDateOnly(from)||!isDateOnly(to)||from>=to){
  return res.status(400).json({error:"Укажите корректный автомобиль и период"});
 }
 const span=diff(from,to);
 if(span<1||span>120)return res.status(400).json({error:"Период календаря должен быть от 1 до 120 дней"});
 const car=db.prepare("SELECT id FROM cars WHERE id=? AND tenant_id=? AND active=1").get(carId,req.tenant.tenantId);
 if(!car)return res.status(404).json({error:"Автомобиль не найден"});
 const booked=db.prepare("SELECT start_date startDate,end_date endDate FROM bookings WHERE tenant_id=? AND car_id=? AND status='confirmed' AND start_date<? AND end_date>? ORDER BY start_date")
  .all(req.tenant.tenantId,carId,to,from).map(x=>({...x,source:"booking"}));
 const unreturned=db.prepare("SELECT id,end_date FROM bookings b WHERE b.tenant_id=? AND car_id=? AND status='confirmed' AND (review_status='approved' OR review_status IS NULL OR (review_status='pending' AND b.created_at>datetime('now','-4 hours'))) AND end_date<? AND NOT EXISTS(SELECT 1 FROM vehicle_events e WHERE e.tenant_id=b.tenant_id AND e.booking_id=b.id AND e.event_type='return') ORDER BY end_date,id").all(req.tenant.tenantId,carId,to).map(x=>({startDate:x.end_date>from?x.end_date:from,endDate:to,source:"overdue_return",bookingId:x.id}));
 const maintenance=db.prepare("SELECT due_date startDate,CASE WHEN block_until_completed=1 THEN ? ELSE COALESCE(end_date,due_date) END endDate FROM vehicle_maintenance WHERE tenant_id=? AND car_id=? AND status='planned' AND blocks_booking=1 AND due_date<? AND (block_until_completed=1 OR COALESCE(end_date,due_date)>?) ORDER BY due_date")
  .all(to,req.tenant.tenantId,carId,to,from).map(x=>({...x,source:"maintenance"}));
 const busy=[...booked,...unreturned,...maintenance].sort((a,b)=>a.startDate.localeCompare(b.startDate));
 res.setHeader("Cache-Control","no-store");
 res.json({carId,from,to,busy});
});
app.get("/api/loyalty",auth,(req,res)=>{
 const user=db.prepare("SELECT loyalty_points loyaltyPoints FROM tenant_memberships WHERE tenant_id=? AND user_id=?").get(req.tenant.tenantId,req.user.id);
 const settings=getLoyaltySettings(req.tenant.tenantId);
 const ledger=db.prepare("SELECT event_type eventType,points,balance_after balanceAfter,amount_rub amountRub,booking_id bookingId,created_at createdAt FROM loyalty_ledger WHERE tenant_id=? AND user_id=? ORDER BY id DESC LIMIT 50").all(req.tenant.tenantId,req.user.id);
 res.json({balance:user?.loyaltyPoints||0,pointValueRub:1,settings,ledger});
});
app.get("/api/extras",publicTenantContext,(req,res)=>{
 const extras=db.prepare("SELECT id,code,name,description,price_type priceType,price FROM extra_services WHERE tenant_id=? AND active=1 ORDER BY name").all(req.tenant.tenantId);
 res.json({extras});
});
app.post("/api/promos/validate",auth,(req,res)=>{
 const p=z.object({code:z.string().trim().min(3).max(32),carId:z.number().int().positive(),startDate:z.string(),endDate:z.string()}).safeParse(req.body);
 if(!p.success||!isDateOnly(p.data?.startDate)||!isDateOnly(p.data?.endDate))return res.status(400).json({error:"Проверьте промокод и даты аренды"});
 const days=diff(p.data.startDate,p.data.endDate);
 if(days<1||p.data.startDate<new Date().toISOString().slice(0,10))return res.status(400).json({error:"Укажите корректный период аренды"});
 const car=db.prepare("SELECT * FROM cars WHERE id=? AND tenant_id=? AND active=1").get(p.data.carId,req.tenant.tenantId);
 if(!car)return res.status(404).json({error:"Автомобиль не найден"});
 const promo=getActivePromo(p.data.code,req.tenant.tenantId);
 if(!promo)return res.status(400).json({error:"Промокод недействителен или исчерпан"});
 const pricePerDay=rentalRateFor(car,days),subtotal=days*pricePerDay,longRentalDiscount=longRentalSavings(car,days,pricePerDay),discountAmount=calculatePromoDiscount(promo,subtotal);
 res.json({code:promo.code,discountAmount,longRentalDiscount,pricePerDay,subtotal,totalPrice:subtotal-discountAmount,discountType:promo.discount_type,discountValue:promo.discount_value});
});
app.post("/api/bookings",auth,(req,res)=>{
 expirePendingBookingHolds();
 const p=booking.safeParse(req.body);if(!p.success)return res.status(400).json({error:"Проверьте данные бронирования"});
 const {carId,startDate,endDate,customerName,customerPhone,promoCode}=p.data,days=diff(startDate,endDate),today=new Date().toISOString().slice(0,10);
 if(!isDateOnly(startDate)||!isDateOnly(endDate))return res.status(400).json({error:"Укажите существующие календарные даты"});
 if(days<1)return res.status(400).json({error:"Дата окончания должна быть позже даты начала"});
 if(startDate<today)return res.status(400).json({error:"Нельзя выбрать прошедшую дату"});
 const car=db.prepare("SELECT * FROM cars WHERE id=? AND tenant_id=? AND active=1").get(carId,req.tenant.tenantId);
 if(!car)return res.status(404).json({error:"Автомобиль не найден"});
 const copiedFiles=[];
 const tx=db.transaction(()=>{
  for(const item of p.data.extras){if(!db.prepare("SELECT id FROM extra_services WHERE id=? AND tenant_id=? AND active=1").get(item.serviceId,req.tenant.tenantId))throw new Error("EXTRA_INVALID");}
  const overlap=db.prepare("SELECT id FROM bookings WHERE tenant_id=? AND car_id=? AND status='confirmed' AND start_date<? AND end_date>? LIMIT 1").get(req.tenant.tenantId,carId,endDate,startDate);
  if(overlap)throw new Error("CAR_DATE_CONFLICT");
  const outstandingReturn=db.prepare("SELECT b.id FROM bookings b WHERE b.tenant_id=? AND b.car_id=? AND b.status='confirmed' AND (b.review_status='approved' OR b.review_status IS NULL OR (b.review_status='pending' AND b.created_at>datetime('now','-4 hours'))) AND b.end_date<=? AND NOT EXISTS(SELECT 1 FROM vehicle_events e WHERE e.tenant_id=b.tenant_id AND e.booking_id=b.id AND e.event_type='return') ORDER BY b.end_date,b.id LIMIT 1").get(req.tenant.tenantId,carId,startDate);
  if(outstandingReturn)throw new Error("CAR_NOT_RETURNED:"+outstandingReturn.id);
  const maintenanceConflict=db.prepare("SELECT id FROM vehicle_maintenance WHERE tenant_id=? AND car_id=? AND status='planned' AND blocks_booking=1 AND due_date<? AND (block_until_completed=1 OR COALESCE(end_date,due_date)>?) LIMIT 1").get(req.tenant.tenantId,carId,endDate,startDate);
  if(maintenanceConflict)throw new Error("CAR_MAINTENANCE_CONFLICT");
  const promo=promoCode?getActivePromo(promoCode,req.tenant.tenantId):null;
  if(promoCode&&!promo)throw new Error("PROMO_INVALID");
  const pricePerDay=rentalRateFor(car,days),subtotal=days*pricePerDay,longRentalDiscount=longRentalSavings(car,days,pricePerDay),discountAmount=calculatePromoDiscount(promo,subtotal);
  const loyaltySettings=getLoyaltySettings(req.tenant.tenantId),userPoints=db.prepare("SELECT loyalty_points FROM tenant_memberships WHERE tenant_id=? AND user_id=?").get(req.tenant.tenantId,req.user.id)?.loyalty_points||0;
  const maxRedeem=Math.floor(Math.max(0,subtotal-discountAmount)*loyaltySettings.maxRedeemPercent/100),loyaltyPointsUsed=p.data.loyaltyPoints,loyaltyDiscount=loyaltyPointsUsed;
  if(loyaltyPointsUsed>userPoints||loyaltyPointsUsed>maxRedeem)throw new Error("LOYALTY_INVALID");
  const extras=p.data.extras.map(item=>{
   const service=db.prepare("SELECT * FROM extra_services WHERE id=? AND tenant_id=? AND active=1").get(item.serviceId,req.tenant.tenantId);
   if(!service)throw new Error("EXTRA_INVALID");
   const quantity=item.quantity||1;
   const total=service.price_type==="daily"?service.price*days*quantity:service.price*quantity;
   return {...service,quantity,total};
  });
  const extrasTotal=extras.reduce((sum,item)=>sum+item.total,0),totalPrice=subtotal-discountAmount-loyaltyDiscount+extrasTotal;
  const id=Number(db.prepare(`INSERT INTO bookings(tenant_id,user_id,car_id,start_date,end_date,days,price_per_day,total_price,discount_amount,long_rental_discount,loyalty_points_used,loyalty_discount,promo_code,extras_total,customer_name,customer_phone,review_status)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'pending')`).run(req.tenant.tenantId,req.user.id,carId,startDate,endDate,days,pricePerDay,totalPrice,discountAmount,longRentalDiscount,loyaltyPointsUsed,loyaltyDiscount,promo?.code||null,extrasTotal,customerName,customerPhone).lastInsertRowid);
  db.prepare("INSERT INTO booking_status_history(tenant_id,booking_id,from_status,to_status,reason,actor_user_id,actor_role) VALUES(?,?,NULL,?,?,?,?)").run(req.tenant.tenantId,id,"pending_review","Заявка создана клиентом",req.user.id,req.tenant.tenantRole);
  if(promo){
   const used=db.prepare("UPDATE promo_codes SET used_count=used_count+1 WHERE id=? AND tenant_id=? AND active=1 AND (max_uses IS NULL OR used_count<max_uses)").run(promo.id,req.tenant.tenantId);
   if(!used.changes)throw new Error("PROMO_INVALID");
   db.prepare("INSERT INTO promo_redemptions(tenant_id,promo_code_id,booking_id,user_id,discount_amount) VALUES(?,?,?,?,?)").run(req.tenant.tenantId,promo.id,id,req.user.id,discountAmount);
  }
  if(loyaltyPointsUsed>0){
   const updated=db.prepare("UPDATE tenant_memberships SET loyalty_points=loyalty_points-? WHERE tenant_id=? AND user_id=? AND loyalty_points>=? AND status='active'").run(loyaltyPointsUsed,req.tenant.tenantId,req.user.id,loyaltyPointsUsed);
   if(!updated.changes)throw new Error("LOYALTY_INVALID");
   const balance=db.prepare("SELECT loyalty_points FROM tenant_memberships WHERE tenant_id=? AND user_id=?").get(req.tenant.tenantId,req.user.id).loyalty_points;
   db.prepare("INSERT INTO loyalty_ledger(tenant_id,user_id,booking_id,event_type,points,balance_after,amount_rub) VALUES(?,?,? ,'redeem',?,?,?)").run(req.tenant.tenantId,req.user.id,id,-loyaltyPointsUsed,balance,loyaltyDiscount);
  }
  for(const extra of extras)db.prepare("INSERT INTO booking_extras(tenant_id,booking_id,service_id,service_name,price_type,price_each,quantity,total_price) VALUES(?,?,?,?,?,?,?,?)").run(req.tenant.tenantId,id,extra.id,extra.name,extra.price_type,extra.price,extra.quantity,extra.total);
  const saved=db.prepare("SELECT * FROM profile_documents WHERE tenant_id=? AND user_id=? ORDER BY document_type").all(req.tenant.tenantId,req.user.id);
  for(const doc of saved){
   const source=privateFilePath(doc.stored_name);
   if(!source||!fs.existsSync(source))continue;
   const storedName=crypto.randomUUID()+path.extname(doc.original_name).toLowerCase();
   const destination=privateFilePath(storedName);if(!destination)throw new Error("Invalid generated document filename");
   fs.copyFileSync(source,destination);copiedFiles.push(storedName);
   db.prepare("INSERT INTO documents(tenant_id,booking_id,user_id,document_type,original_name,stored_name,mime_type,status) VALUES(?,?,?,?,?,?,?, 'pending')")
    .run(req.tenant.tenantId,id,req.user.id,doc.document_type,doc.original_name,storedName,doc.mime_type);
  }
  return {booking:db.prepare("SELECT b.*,c.name car_name FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE b.id=? AND b.tenant_id=?").get(id,req.tenant.tenantId),attachedCount:copiedFiles.length};
 });
 try{
  const result=tx();
  writeAudit(req,"booking.create","booking",result.booking.id,{carId,startDate,endDate,days,totalPrice:result.booking.total_price,discountAmount:result.booking.discount_amount,longRentalDiscount:result.booking.long_rental_discount,loyaltyPointsUsed:result.booking.loyalty_points_used,loyaltyDiscount:result.booking.loyalty_discount,extrasTotal:result.booking.extras_total});
  const attachedDocuments=db.prepare("SELECT id,document_type documentType,mime_type mimeType FROM documents WHERE tenant_id=? AND booking_id=? AND user_id=?").all(req.tenant.tenantId,result.booking.id,req.user.id);
  for(const doc of attachedDocuments)writeAudit(req,"document.booking.attach","document",doc.id,{bookingId:result.booking.id,documentType:doc.documentType,mimeType:doc.mimeType,source:"profile"});
  notifyAdmin(`Новая бронь №${result.booking.id}: ${result.booking.car_name}, ${result.booking.start_date} — ${result.booking.end_date}, ${result.booking.total_price} ₽.`,req.tenant.tenantId);
  if(result.attachedCount)notify(req.user.id,"Документы приложены","Сохранённые документы из профиля автоматически добавлены к бронированию №"+result.booking.id+" и отправлены на проверку.",req.tenant.tenantId);
  res.status(201).json({booking:bookingOut(result.booking),documentsAttached:result.attachedCount});
 }catch(e){
  for(const name of copiedFiles){const file=privateFilePath(name);if(file&&fs.existsSync(file))fs.unlinkSync(file);}
  if(e.message==="CAR_DATE_CONFLICT")return res.status(409).json({error:"Автомобиль уже занят на выбранные даты"});
  if(e.message.startsWith("CAR_NOT_RETURNED:"))return res.status(409).json({error:"Автомобиль ещё не возвращён по предыдущему бронированию №"+e.message.split(":")[1]+". Новая бронь будет доступна после регистрации возврата."});
  if(e.message==="CAR_MAINTENANCE_CONFLICT")return res.status(409).json({error:"Автомобиль будет недоступен из-за технического обслуживания"});
  if(e.message==="PROMO_INVALID")return res.status(400).json({error:"Промокод недействителен или уже исчерпан"});
  if(e.message==="EXTRA_INVALID")return res.status(400).json({error:"Одна из дополнительных услуг больше недоступна"});
  if(e.message==="LOYALTY_INVALID")return res.status(400).json({error:"Недостаточно бонусных баллов или превышен лимит списания"});
  throw e;
 }
});
const extensionQuote=booking=>{
 const car=db.prepare("SELECT * FROM cars WHERE id=? AND tenant_id=?").get(booking.car_id,booking.tenant_id);
 const days=diff(booking.start_date,booking.end_date),rate=rentalRateFor(car,days);
 const longDiscount=longRentalSavings(car,days,rate);
 const extras=db.prepare("SELECT price_type,price_each,quantity FROM booking_extras WHERE tenant_id=? AND booking_id=?").all(booking.tenant_id,booking.id);
 const extrasTotal=extras.reduce((sum,item)=>sum+(item.price_type==="daily"?item.price_each*days:item.price_each)*item.quantity,0);
 const calculated=Math.max(booking.total_price,days*rate-longDiscount-(booking.discount_amount||0)-(booking.loyalty_discount||0)+extrasTotal);
 return {days,rate,longDiscount,extrasTotal,totalPrice:calculated,additionalAmount:Math.max(0,calculated-booking.total_price)};
};
app.post("/api/bookings/:id/extensions",auth,(req,res)=>{
 const p=z.object({endDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).safeParse(req.body);
 if(!p.success||!isDateOnly(p.data?.endDate))return res.status(400).json({error:"Укажите корректную новую дату возврата"});
 const id=Number(req.params.id),booking=db.prepare("SELECT * FROM bookings WHERE id=? AND tenant_id=? AND user_id=?").get(id,req.tenant.tenantId,req.user.id);
 if(!booking)return res.status(404).json({error:"Бронирование не найдено"});
 if(booking.status!=="confirmed"||booking.review_status!=="approved")return res.status(409).json({error:"Продлить можно только подтверждённую бронь"});
 if(p.data.endDate<=booking.end_date)return res.status(400).json({error:"Новая дата возврата должна быть позже текущей"});
 const today=new Date().toISOString().slice(0,10);
 if(booking.end_date<today)return res.status(409).json({error:"Срок аренды уже завершён. Свяжитесь с менеджером"});
 const overlap=db.prepare("SELECT id FROM bookings WHERE tenant_id=? AND car_id=? AND id<>? AND status IN ('confirmed','completed') AND (review_status='approved' OR review_status IS NULL) AND start_date<? AND end_date>? LIMIT 1").get(req.tenant.tenantId,booking.car_id,id,p.data.endDate,booking.end_date);
 if(overlap)return res.status(409).json({error:"Автомобиль уже забронирован после текущей даты возврата"});
 const maintenance=db.prepare("SELECT id FROM vehicle_maintenance WHERE tenant_id=? AND car_id=? AND status='planned' AND blocks_booking=1 AND due_date<? AND (block_until_completed=1 OR COALESCE(end_date,due_date)>?) LIMIT 1").get(req.tenant.tenantId,booking.car_id,p.data.endDate,booking.end_date);
 if(maintenance)return res.status(409).json({error:"В этот период запланировано обслуживание автомобиля"});
 const pending=db.prepare("SELECT id FROM booking_extension_requests WHERE tenant_id=? AND booking_id=? AND status='requested'").get(req.tenant.tenantId,id);
 if(pending)return res.status(409).json({error:"Запрос на продление уже ожидает решения"});
 const quote=extensionQuote(booking);
 try{
  const result=db.prepare("INSERT INTO booking_extension_requests(tenant_id,booking_id,user_id,base_end_date,requested_end_date,quoted_total_price,additional_amount) VALUES(?,?,?,?,?,?,?)")
   .run(req.tenant.tenantId,id,req.user.id,booking.end_date,p.data.endDate,quote.totalPrice,quote.additionalAmount);
  const requestId=Number(result.lastInsertRowid);
  writeAudit(req,"booking.extension.request","booking_extension_request",requestId,{bookingId:id,baseEndDate:booking.end_date,requestedEndDate:p.data.endDate,additionalAmount:quote.additionalAmount});
  notifyAdmin("Запрос на продление аренды №"+id+" до "+p.data.endDate+". Требуется решение владельца или управляющего.",req.tenant.tenantId);
  res.status(201).json({id:requestId,status:"requested",baseEndDate:booking.end_date,requestedEndDate:p.data.endDate,additionalAmount:quote.additionalAmount,quotedTotalPrice:quote.totalPrice});
 }catch(error){if(String(error.message||"").includes("UNIQUE"))return res.status(409).json({error:"Запрос на продление уже ожидает решения"});throw error}
});
app.get("/api/bookings/:id/extensions",auth,(req,res)=>{
 const booking=db.prepare("SELECT id FROM bookings WHERE id=? AND tenant_id=? AND user_id=?").get(Number(req.params.id),req.tenant.tenantId,req.user.id);
 if(!booking)return res.status(404).json({error:"Бронирование не найдено"});
 const requests=db.prepare("SELECT id,base_end_date baseEndDate,requested_end_date requestedEndDate,quoted_total_price quotedTotalPrice,additional_amount additionalAmount,status,review_note reviewNote,created_at createdAt,updated_at updatedAt FROM booking_extension_requests WHERE tenant_id=? AND booking_id=? ORDER BY id DESC").all(req.tenant.tenantId,booking.id);
 res.json({requests});
});
app.get("/api/admin/extension-requests",auth,admin,(req,res)=>{
 const requests=db.prepare(`SELECT r.id,r.booking_id bookingId,r.user_id userId,r.base_end_date baseEndDate,r.requested_end_date requestedEndDate,r.quoted_total_price quotedTotalPrice,r.additional_amount additionalAmount,r.status,r.review_note reviewNote,r.created_at createdAt,
 b.status bookingStatus,b.review_status reviewStatus,b.end_date currentEndDate,b.car_id carId,c.name carName,u.name customerName,u.phone customerPhone
 FROM booking_extension_requests r JOIN bookings b ON b.id=r.booking_id AND b.tenant_id=r.tenant_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id JOIN users u ON u.id=r.user_id WHERE r.tenant_id=?
 ORDER BY CASE r.status WHEN 'requested' THEN 0 ELSE 1 END,r.created_at DESC LIMIT 300`).all(req.tenant.tenantId);
 res.json({requests});
});
app.patch("/api/admin/extension-requests/:id",auth,admin,(req,res)=>{
 const p=z.object({status:z.enum(["approved","rejected"]),note:z.string().trim().max(500).optional().default("")}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Проверьте решение и комментарий"});
 const id=Number(req.params.id),request=db.prepare("SELECT * FROM booking_extension_requests WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!request)return res.status(404).json({error:"Запрос на продление не найден"});
 if(request.status!=="requested")return res.status(409).json({error:"По запросу уже принято решение"});
 const booking=db.prepare("SELECT * FROM bookings WHERE id=? AND tenant_id=?").get(request.booking_id,req.tenant.tenantId);
 if(!booking||booking.status!=="confirmed"||booking.review_status!=="approved")return res.status(409).json({error:"Бронирование больше не активно"});
 if(booking.end_date!==request.base_end_date)return res.status(409).json({error:"Дата бронирования уже изменилась. Создайте новый запрос"});
 if(p.data.status==="approved"){
  const overlap=db.prepare("SELECT id FROM bookings WHERE tenant_id=? AND car_id=? AND id<>? AND status IN ('confirmed','completed') AND (review_status='approved' OR review_status IS NULL) AND start_date<? AND end_date>? LIMIT 1").get(req.tenant.tenantId,booking.car_id,booking.id,request.requested_end_date,booking.end_date);
  if(overlap)return res.status(409).json({error:"Нельзя продлить: после текущей даты возврата уже есть бронь"});
  const maintenance=db.prepare("SELECT id FROM vehicle_maintenance WHERE tenant_id=? AND car_id=? AND status='planned' AND blocks_booking=1 AND due_date<? AND (block_until_completed=1 OR COALESCE(end_date,due_date)>?) LIMIT 1").get(req.tenant.tenantId,booking.car_id,request.requested_end_date,booking.end_date);
  if(maintenance)return res.status(409).json({error:"Нельзя продлить: на этот период запланировано обслуживание"});
  const updated={...booking,end_date:request.requested_end_date};
  const quote=extensionQuote(updated);
  db.transaction(()=>{
   const change=db.prepare("UPDATE bookings SET end_date=?,days=?,price_per_day=?,long_rental_discount=?,extras_total=?,total_price=? WHERE id=? AND tenant_id=? AND end_date=? AND status='confirmed'").run(request.requested_end_date,quote.days,quote.rate,quote.longDiscount,quote.extrasTotal,quote.totalPrice,booking.id,req.tenant.tenantId,request.base_end_date);
   if(!change.changes)throw new Error("BOOKING_CHANGED");
   db.prepare("UPDATE booking_extension_requests SET status='approved',reviewed_by=?,review_note=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=? AND status='requested'").run(req.user.id,p.data.note,id,req.tenant.tenantId);
   db.prepare("INSERT INTO booking_status_history(tenant_id,booking_id,from_status,to_status,reason,actor_user_id,actor_role) VALUES(?,?,?,?,?,?,?)").run(req.tenant.tenantId,booking.id,"confirmed","confirmed","Продление аренды одобрено до "+request.requested_end_date,req.user.id,"admin");
  })();
  writeAudit(req,"booking.extension.approve","booking",booking.id,{requestId:id,newEndDate:request.requested_end_date,additionalAmount:quote.additionalAmount});
  notify(request.user_id,"Продление аренды одобрено","Срок аренды автомобиля "+booking.car_id+" продлён до "+request.requested_end_date+". Доплата по расчёту: "+quote.additionalAmount+" ₽. Оплата будет подключена перед коммерческим запуском.",req.tenant.tenantId);
  res.json({ok:true,status:"approved",newEndDate:request.requested_end_date,additionalAmount:quote.additionalAmount});
 }else{
  db.prepare("UPDATE booking_extension_requests SET status='rejected',reviewed_by=?,review_note=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=? AND status='requested'").run(req.user.id,p.data.note,id,req.tenant.tenantId);
  writeAudit(req,"booking.extension.reject","booking_extension_request",id,{bookingId:booking.id,note:p.data.note});
  notify(request.user_id,"Продление аренды отклонено","Запрос на продление бронирования №"+booking.id+" отклонён."+ (p.data.note?" Причина: "+p.data.note:""),req.tenant.tenantId);
  res.json({ok:true,status:"rejected"});
 }
});
app.get("/api/bookings/:id/history",auth,(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Некорректный номер заявки"});
 const booking=db.prepare("SELECT id FROM bookings WHERE id=? AND tenant_id=? AND user_id=?").get(id,req.tenant.tenantId,req.user.id);
 if(!booking)return res.status(404).json({error:"Бронирование не найдено"});
 const history=db.prepare("SELECT h.id,h.from_status fromStatus,h.to_status toStatus,h.reason,h.actor_role actorRole,h.created_at createdAt FROM booking_status_history h WHERE h.tenant_id=? AND h.booking_id=? ORDER BY h.id ASC").all(req.tenant.tenantId,id);
 res.json({bookingId:id,history});
});
app.get("/api/bookings",auth,(req,res)=>{
 expirePendingBookingHolds();
 const rows=db.prepare(`SELECT b.*,c.name car_name,
  (SELECT cr.status FROM booking_cancellation_requests cr WHERE cr.tenant_id=b.tenant_id AND cr.booking_id=b.id ORDER BY cr.id DESC LIMIT 1) cancellationRequestStatus,
  (SELECT s.signed_at FROM contract_signatures s WHERE s.tenant_id=b.tenant_id AND s.booking_id=b.id) contractSignedAt,
  (SELECT s.signer_name FROM contract_signatures s WHERE s.tenant_id=b.tenant_id AND s.booking_id=b.id) contractSignerName
 FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE b.tenant_id=? AND b.user_id=? ORDER BY b.created_at DESC`).all(req.tenant.tenantId,req.user.id);
 res.json({bookings:rows.map(b=>({...bookingOut(b),cancellationRequestStatus:b.cancellationRequestStatus||null,contractSignedAt:b.contractSignedAt||null,contractSignerName:b.contractSignerName||null,extras:getBookingExtras(b.id,b.tenant_id)}))});
});
app.patch("/api/bookings/:id/cancel",auth,(req,res)=>{
 const b=db.prepare("SELECT * FROM bookings WHERE id=? AND tenant_id=? AND user_id=?").get(Number(req.params.id),req.tenant.tenantId,req.user.id);
 if(!b)return res.status(404).json({error:"Бронирование не найдено"});
 if(b.status!=="confirmed")return res.status(409).json({error:"Заявку уже нельзя отменить"});
 const paid=db.prepare("SELECT id FROM payments WHERE tenant_id=? AND booking_id=? AND status='paid' LIMIT 1").get(req.tenant.tenantId,b.id);
 if(paid)return res.status(409).json({error:"Бронирование уже оплачено. Для отмены и возврата свяжитесь с менеджером TopAvto."});
 db.prepare("UPDATE bookings SET status='cancelled' WHERE id=? AND tenant_id=?").run(b.id,req.tenant.tenantId);db.prepare("INSERT INTO booking_status_history(tenant_id,booking_id,from_status,to_status,reason,actor_user_id,actor_role) VALUES(?,?,?,?,?,?,?)").run(req.tenant.tenantId,b.id,b.review_status==="pending"?"pending_review":b.status,"cancelled","Отмена по запросу клиента",req.user.id,"customer");releasePromoRedemption(b.id,req.tenant.tenantId);restoreLoyaltyForBooking(b.id,req.tenant.tenantId);writeAudit(req,"booking.cancel","booking",b.id,{});res.json({ok:true,status:"cancelled"});
});
app.post("/api/bookings/:id/cancellation-request",auth,(req,res)=>{
 const p=z.object({reason:z.string().trim().min(3).max(500)}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Укажите причину отмены (от 3 до 500 символов)"});
 const booking=db.prepare("SELECT * FROM bookings WHERE id=? AND tenant_id=? AND user_id=?").get(Number(req.params.id),req.tenant.tenantId,req.user.id);
 if(!booking)return res.status(404).json({error:"Бронирование не найдено"});
 if(booking.status!=="confirmed")return res.status(409).json({error:"Это бронирование уже нельзя отменить"});
 const today=new Date().toISOString().slice(0,10);
 if(booking.start_date<today)return res.status(409).json({error:"Запрос на отмену доступен до даты начала аренды"});
 const payment=db.prepare("SELECT id,status FROM payments WHERE tenant_id=? AND booking_id=? AND status IN ('paid','refunded') ORDER BY id DESC LIMIT 1").get(req.tenant.tenantId,booking.id);
 if(!payment)return res.status(409).json({error:"Для неоплаченного бронирования используйте обычную отмену"});
 try{
  const result=db.prepare("INSERT INTO booking_cancellation_requests(tenant_id,booking_id,user_id,reason) VALUES(?,?,?,?)").run(req.tenant.tenantId,booking.id,req.user.id,p.data.reason);
  const requestId=Number(result.lastInsertRowid);
  writeAudit(req,"booking.cancellation_request.create","booking_cancellation_request",requestId,{bookingId:booking.id,paymentId:payment.id});
  notifyAdmin("Клиент запросил отмену оплаченного бронирования №"+booking.id+". Требуется решение менеджера.",req.tenant.tenantId);
  res.status(201).json({id:requestId,status:"requested"});
 }catch(error){
  if(String(error.message||"").includes("UNIQUE"))return res.status(409).json({error:"Запрос на отмену уже отправлен и ожидает решения"});
  throw error;
 }
});
app.get("/api/admin/cancellation-requests",auth,financeAccess,(req,res)=>{
 const requests=db.prepare(`SELECT r.id,r.booking_id bookingId,r.user_id userId,r.reason,r.status,r.review_note reviewNote,r.created_at createdAt,r.updated_at updatedAt,
  b.start_date startDate,b.end_date endDate,b.total_price totalPrice,b.status bookingStatus,
  u.name customerName,u.email customerEmail,c.name carName,
  p.id paymentId,p.amount paymentAmount,p.status paymentStatus
 FROM booking_cancellation_requests r JOIN bookings b ON b.id=r.booking_id AND b.tenant_id=r.tenant_id JOIN users u ON u.id=r.user_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id LEFT JOIN payments p ON p.id=(SELECT p2.id FROM payments p2 WHERE p2.tenant_id=b.tenant_id AND p2.booking_id=b.id ORDER BY p2.id DESC LIMIT 1)
 WHERE r.tenant_id=? ORDER BY r.created_at DESC,r.id DESC LIMIT 300`).all(req.tenant.tenantId);
 res.json({requests});
});
app.patch("/api/admin/cancellation-requests/:id/status",auth,financeAccess,(req,res)=>{
 const p=z.object({status:z.enum(["approved","rejected"]),note:z.string().trim().max(500).optional().default("")}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Проверьте решение и комментарий"});
 const id=Number(req.params.id),request=db.prepare("SELECT * FROM booking_cancellation_requests WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!request)return res.status(404).json({error:"Запрос на отмену не найден"});
 if(request.status!=="requested")return res.status(409).json({error:"По запросу уже принято решение"});
 const booking=db.prepare("SELECT * FROM bookings WHERE id=? AND tenant_id=?").get(request.booking_id,req.tenant.tenantId);
 if(!booking||booking.status!=="confirmed")return res.status(409).json({error:"Бронирование уже изменило статус"});
 let refundRequestId=null,refundAmount=0;
 if(p.data.status==="approved"){
  const today=new Date().toISOString().slice(0,10);
  if(booking.start_date<today)return res.status(409).json({error:"Дата начала аренды уже прошла"});
  const payment=db.prepare("SELECT id,amount,status FROM payments WHERE tenant_id=? AND booking_id=? AND status IN ('paid','refunded') ORDER BY id DESC LIMIT 1").get(req.tenant.tenantId,booking.id);
  try{
   db.transaction(()=>{
    db.prepare("UPDATE bookings SET status='cancelled' WHERE id=? AND tenant_id=? AND status='confirmed'").run(booking.id,req.tenant.tenantId);
    db.prepare("UPDATE booking_cancellation_requests SET status='approved',reviewed_by=?,review_note=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=? AND status='requested'").run(req.user.id,p.data.note,id,req.tenant.tenantId);
    if(payment?.status==="paid"){
     const reserved=db.prepare("SELECT COALESCE(SUM(amount),0) amount FROM payment_refunds WHERE tenant_id=? AND payment_id=? AND status IN ('requested','approved','processed')").get(req.tenant.tenantId,payment.id).amount;
     refundAmount=Math.max(0,payment.amount-Number(reserved||0));
     if(refundAmount>0){
      const result=db.prepare("INSERT INTO payment_refunds(tenant_id,payment_id,amount,reason,status,requested_by) VALUES(?,?,?,?,'requested',?)")
       .run(req.tenant.tenantId,payment.id,refundAmount,"Возврат после отмены бронирования №"+booking.id,request.user_id);
      refundRequestId=Number(result.lastInsertRowid);
     }
    }else{
     releasePromoRedemption(booking.id,req.tenant.tenantId);
     restoreLoyaltyForBooking(booking.id,req.tenant.tenantId);
    }
   })();
  }catch(error){throw error}
 }else{
  db.prepare("UPDATE booking_cancellation_requests SET status='rejected',reviewed_by=?,review_note=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=? AND status='requested'").run(req.user.id,p.data.note,id,req.tenant.tenantId);
 }
 const message=p.data.status==="approved"
  ?(refundRequestId?"Бронирование отменено. Создан отдельный запрос на возврат; после согласования и фактической операции статус оплаты обновится.":"Бронирование отменено.")
  :"Запрос на отмену бронирования отклонён.";
 notify(request.user_id,p.data.status==="approved"?"Бронирование отменено":"Запрос на отмену",message,req.tenant.tenantId);
 writeAudit(req,"booking.cancellation_request.status","booking_cancellation_request",id,{status:p.data.status,bookingId:booking.id,refundRequestId,refundAmount,note:p.data.note});
 res.json({ok:true,status:p.data.status,refundRequestId,refundAmount});
});
app.get("/api/admin/fleet-calendar",auth,admin,(req,res)=>{
 expirePendingBookingHolds();
 const today=new Date().toISOString().slice(0,10);
 const from=String(req.query.from||today),to=String(req.query.to||from);
 const carId=req.query.carId?Number(req.query.carId):null;
 if(!isDateOnly(from)||!isDateOnly(to)||from>to||diff(from,to)>92)return res.status(400).json({error:"Укажите корректный период не более 93 календарных дней"});
 if(req.query.carId&&(!Number.isSafeInteger(carId)||carId<1))return res.status(400).json({error:"Некорректный автомобиль"});
 const carFilter=carId?" AND b.car_id=?":"";
 const bookingArgs=carId?[to,from,carId]:[to,from];
 const bookings=db.prepare(`SELECT b.id,b.car_id carId,c.name carName,b.start_date startDate,b.end_date endDate,b.status,b.review_status reviewStatus,b.customer_name customerName
  FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id
  WHERE b.tenant_id=? AND b.start_date<=? AND b.end_date>=? AND b.status IN ('confirmed','completed') AND b.review_status='approved'${carFilter}
  ORDER BY b.start_date,b.car_id`).all(req.tenant.tenantId,...bookingArgs);
 const pendingArgs=carId?[to,from,carId]:[to,from];
 const pending=db.prepare(`SELECT b.id,b.car_id carId,c.name carName,b.start_date startDate,b.end_date endDate,b.customer_name customerName
  FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id
  WHERE b.tenant_id=? AND b.start_date<=? AND b.end_date>=? AND b.status='confirmed' AND b.review_status='pending' AND b.created_at>datetime('now','-4 hours')${carFilter}
  ORDER BY b.start_date,b.car_id`).all(req.tenant.tenantId,...pendingArgs);
 const maintenanceArgs=carId?[to,from,carId]:[to,from];
 const maintenance=db.prepare(`SELECT m.id,m.car_id carId,c.name carName,m.maintenance_type type,m.description,m.due_date startDate,COALESCE(m.end_date,m.due_date) endDate
  FROM vehicle_maintenance m JOIN cars c ON c.id=m.car_id AND c.tenant_id=m.tenant_id
  WHERE m.tenant_id=? AND m.status='planned' AND m.blocks_booking=1 AND m.due_date<=? AND COALESCE(m.end_date,m.due_date)>=?${carId?" AND m.car_id=?":""}
  ORDER BY m.due_date,m.car_id`).all(req.tenant.tenantId,...maintenanceArgs);
 const cars=db.prepare("SELECT id,name FROM cars WHERE tenant_id=? AND active=1"+(carId?" AND id=?":"")+" ORDER BY name").all(req.tenant.tenantId,...(carId?[carId]:[]));
 res.json({from,to,cars,bookings,pending,maintenance,summary:{confirmed:bookings.length,pending:pending.length,maintenance:maintenance.length}});
});
app.get("/api/admin/bookings",auth,admin,(req,res)=>{
 expirePendingBookingHolds();
 const rows=db.prepare(`SELECT b.*,c.name car_name,u.email user_email,
  (SELECT s.signed_at FROM contract_signatures s WHERE s.tenant_id=b.tenant_id AND s.booking_id=b.id) contractSignedAt,
  (SELECT s.signer_name FROM contract_signatures s WHERE s.tenant_id=b.tenant_id AND s.booking_id=b.id) contractSignerName
  FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id JOIN users u ON u.id=b.user_id WHERE b.tenant_id=? ORDER BY b.created_at DESC`).all(req.tenant.tenantId);
 res.json({bookings:rows.map(b=>({...bookingOut(b),userEmail:b.user_email,contractSignedAt:b.contractSignedAt||null,contractSignerName:b.contractSignerName||null,extras:getBookingExtras(b.id,b.tenant_id)}))});
});
app.get("/api/admin/bookings/:id/history",auth,admin,(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Некорректный номер заявки"});
 const booking=db.prepare("SELECT id FROM bookings WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!booking)return res.status(404).json({error:"Заявка не найдена"});
 const history=db.prepare("SELECT h.id,h.from_status fromStatus,h.to_status toStatus,h.reason,h.actor_role actorRole,h.created_at createdAt,u.name actorName FROM booking_status_history h LEFT JOIN users u ON u.id=h.actor_user_id WHERE h.tenant_id=? AND h.booking_id=? ORDER BY h.id DESC").all(req.tenant.tenantId,id);
 res.json({bookingId:id,history});
});
app.get("/api/admin/bookings/:id/alternatives",auth,admin,(req,res)=>{
 const id=Number(req.params.id),booking=db.prepare("SELECT * FROM bookings WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!booking)return res.status(404).json({error:"Заявка не найдена"});
 const alternatives=db.prepare(`SELECT c.id,c.name,c.class,c.price_per_day pricePerDay,c.image_url imageUrl
  FROM cars c WHERE c.tenant_id=? AND c.active=1 AND c.id<>?
  AND NOT EXISTS(SELECT 1 FROM bookings b WHERE b.tenant_id=? AND b.car_id=c.id AND b.id<>? AND b.status='confirmed'
   AND (b.review_status='approved' OR (b.review_status='pending' AND b.created_at>datetime('now','-4 hours')))
   AND b.start_date<? AND b.end_date>?)
  AND NOT EXISTS(SELECT 1 FROM bookings outstanding WHERE outstanding.tenant_id=? AND outstanding.car_id=c.id AND outstanding.id<>? AND outstanding.status='confirmed' AND (outstanding.review_status='approved' OR (outstanding.review_status='pending' AND outstanding.created_at>datetime('now','-4 hours'))) AND outstanding.end_date<=? AND NOT EXISTS(SELECT 1 FROM vehicle_events e WHERE e.tenant_id=outstanding.tenant_id AND e.booking_id=outstanding.id AND e.event_type='return'))
  AND NOT EXISTS(SELECT 1 FROM vehicle_maintenance m WHERE m.tenant_id=? AND m.car_id=c.id AND m.status='planned' AND m.blocks_booking=1
   AND m.due_date<=? AND (m.block_until_completed=1 OR COALESCE(m.end_date,m.due_date)>=?))
  ORDER BY ABS(c.price_per_day-(SELECT price_per_day FROM cars WHERE id=? AND tenant_id=?)),c.name LIMIT 5`).all(
   req.tenant.tenantId,req.tenant.tenantId,booking.car_id,id,booking.end_date,booking.start_date,req.tenant.tenantId,id,booking.start_date,req.tenant.tenantId,booking.end_date,booking.start_date,booking.car_id,req.tenant.tenantId);
 res.json({bookingId:id,startDate:booking.start_date,endDate:booking.end_date,alternatives});
});
app.post("/api/admin/bookings/:id/reject",auth,admin,(req,res)=>{
 const p=z.object({reason:z.string().trim().min(5).max(500)}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Укажите причину отказа (от 5 до 500 символов)"});
 const id=Number(req.params.id),current=db.prepare("SELECT * FROM bookings WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!current)return res.status(404).json({error:"Заявка не найдена"});
 if(current.status!=="confirmed"||current.review_status!=="pending")return res.status(409).json({error:"Отказать можно только по заявке, ожидающей проверки"});
 const update=db.prepare("UPDATE bookings SET status='cancelled',review_status='rejected',rejection_reason=? WHERE id=? AND tenant_id=? AND status='confirmed' AND review_status='pending'").run(p.data.reason,id,req.tenant.tenantId);
 if(!update.changes)return res.status(409).json({error:"Заявка уже обработана"});
 releasePromoRedemption(id,req.tenant.tenantId);restoreLoyaltyForBooking(id,req.tenant.tenantId);
 db.prepare("INSERT INTO booking_status_history(tenant_id,booking_id,from_status,to_status,reason,actor_user_id,actor_role) VALUES(?,?,?,?,?,?,?)").run(req.tenant.tenantId,id,"pending_review","rejected",p.data.reason,req.user.id,"admin");
 writeAudit(req,"booking.reject","booking",id,{reason:p.data.reason});
 notify(current.user_id,"Заявка отклонена","Заявка №"+id+" не подтверждена. Причина: "+p.data.reason+" Если хотите, выберите другой автомобиль и оформите новую заявку.",req.tenant.tenantId);
 res.json({ok:true,status:"cancelled",reviewStatus:"rejected",reason:p.data.reason});
});
app.patch("/api/admin/bookings/:id/status",auth,admin,(req,res)=>{
 expirePendingBookingHolds();
 const p=z.object({status:z.enum(["pending_review","confirmed","cancelled","completed"])}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Недопустимый статус"});
 const id=Number(req.params.id),current=db.prepare("SELECT * FROM bookings WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!current)return res.status(404).json({error:"Заявка не найдена"});
 if(p.data.status==="confirmed"&&current.status!=="confirmed")return res.status(409).json({error:"Срок временного резерва истёк. Автомобиль уже освобождён; попросите клиента оформить новую заявку."});
 if(p.data.status==="confirmed"){
  const missing=missingApprovedDocuments(id,req.tenant.tenantId);
  if(missing.length)return res.status(409).json({error:"Нельзя подтвердить бронирование: сначала одобрите паспорт и водительское удостоверение",missingDocuments:missing});
  const overlap=db.prepare("SELECT id FROM bookings WHERE tenant_id=? AND car_id=? AND id<>? AND status='confirmed' AND (review_status='approved' OR (review_status='pending' AND created_at>datetime('now','-4 hours'))) AND start_date<? AND end_date>? LIMIT 1").get(req.tenant.tenantId,current.car_id,id,current.end_date,current.start_date);
  if(overlap)return res.status(409).json({error:"Нельзя подтвердить: автомобиль занят на эти даты"});
  const outstandingReturn=db.prepare("SELECT b.id FROM bookings b WHERE b.tenant_id=? AND b.car_id=? AND b.id<>? AND b.status='confirmed' AND (b.review_status='approved' OR b.review_status IS NULL OR (b.review_status='pending' AND b.created_at>datetime('now','-4 hours'))) AND b.end_date<=? AND NOT EXISTS(SELECT 1 FROM vehicle_events e WHERE e.tenant_id=b.tenant_id AND e.booking_id=b.id AND e.event_type='return') ORDER BY b.end_date,b.id LIMIT 1").get(req.tenant.tenantId,current.car_id,id,current.start_date);
  if(outstandingReturn)return res.status(409).json({error:"Нельзя подтвердить: автомобиль ещё не возвращён по бронированию №"+outstandingReturn.id});
  db.prepare("UPDATE bookings SET status='confirmed',review_status='approved' WHERE id=? AND tenant_id=?").run(id,req.tenant.tenantId);
 }else if(p.data.status==="pending_review"){
  db.prepare("UPDATE bookings SET review_status='pending' WHERE id=? AND tenant_id=?").run(id,req.tenant.tenantId);
 }else{
  db.prepare("UPDATE bookings SET status=? WHERE id=? AND tenant_id=?").run(p.data.status,id,req.tenant.tenantId);
 }
 db.prepare("INSERT INTO booking_status_history(tenant_id,booking_id,from_status,to_status,reason,actor_user_id,actor_role) VALUES(?,?,?,?,?,?,?)").run(req.tenant.tenantId,id,current.review_status==="pending"?"pending_review":current.status,p.data.status,"Статус изменён администратором",req.user.id,"admin");
 if(p.data.status==="cancelled"){releasePromoRedemption(id,req.tenant.tenantId);restoreLoyaltyForBooking(id,req.tenant.tenantId);}
 if(p.data.status==="completed")awardLoyaltyForBooking(id,req.tenant.tenantId);
 writeAudit(req,"booking.status.update","booking",id,{status:p.data.status});
 if(p.data.status==="confirmed")notify(current.user_id,"Бронирование подтверждено","Документы проверены. Бронирование №"+id+" подтверждено администратором.",req.tenant.tenantId);
 if(p.data.status==="cancelled")notify(current.user_id,"Бронирование отменено","Бронирование №"+id+" отменено администратором.",req.tenant.tenantId);
 res.json({ok:true,status:p.data.status,reviewStatus:p.data.status==="confirmed"?"approved":p.data.status==="pending_review"?"pending":current.review_status});
});
// Stage 4: administration API
const carSchema=z.object({
 name:z.string().trim().min(2).max(100), year:z.number().int().min(1990).max(2100),
 class:z.string().trim().min(2).max(40), pricePerDay:z.number().int().positive().max(100000),
 price7To13:z.number().int().positive().max(100000).nullable().optional(),
 price14Plus:z.number().int().positive().max(100000).nullable().optional(),
 transmission:z.string().trim().min(2).max(40), fuel:z.string().trim().min(2).max(60),
 seats:z.number().int().min(1).max(12), imageUrl:z.string().url().max(1000), active:z.boolean().optional().default(true)
});
app.get("/api/admin/overview",auth,admin,(req,res)=>{
 const totals=db.prepare(`SELECT COUNT(*) total, SUM(status='confirmed') active, SUM(status='completed') completed, SUM(status='cancelled') cancelled, COALESCE(SUM(CASE WHEN status IN ('confirmed','completed') THEN total_price ELSE 0 END),0) bookedRevenue FROM bookings WHERE tenant_id=?`).get(req.tenant.tenantId);
 const paid=db.prepare("SELECT COALESCE(SUM(MAX(0,p.amount-COALESCE((SELECT SUM(r.amount) FROM payment_refunds r WHERE r.payment_id=p.id AND r.tenant_id=p.tenant_id AND r.status='processed'),0))),0) paidRevenue FROM payments p WHERE p.tenant_id=? AND p.status IN ('paid','refunded')").get(req.tenant.tenantId);
 const customers=db.prepare("SELECT COUNT(*) count FROM tenant_memberships WHERE tenant_id=? AND tenant_role='customer' AND status='active'").get(req.tenant.tenantId).count;
 const cars=db.prepare("SELECT COUNT(*) total,SUM(active=1) active FROM cars WHERE tenant_id=?").get(req.tenant.tenantId);
 const occupied=db.prepare(`SELECT COALESCE(SUM(MAX(0,julianday(MIN(end_date,date('now','+1 day')))-julianday(MAX(start_date,date('now','-29 days'))))),0) bookedDays FROM bookings WHERE tenant_id=? AND status IN ('confirmed','completed') AND start_date<date('now','+1 day') AND end_date>date('now','-29 days')`).get(req.tenant.tenantId).bookedDays;
 const fleetSize=Number(cars.active||0),utilization=fleetSize?Math.min(100,Math.round(occupied/(fleetSize*30)*100)):0;
 const recent=db.prepare("SELECT b.id,b.start_date startDate,b.end_date endDate,b.total_price totalPrice,b.status,b.customer_name customerName,c.name carName FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE b.tenant_id=? ORDER BY b.created_at DESC LIMIT 6").all(req.tenant.tenantId);
 const monthly=db.prepare(`SELECT strftime('%Y-%m',p.paid_at) month,COUNT(*) bookings,COALESCE(SUM(MAX(0,p.amount-COALESCE((SELECT SUM(r.amount) FROM payment_refunds r WHERE r.payment_id=p.id AND r.tenant_id=p.tenant_id AND r.status='processed'),0))),0) revenue FROM payments p WHERE p.tenant_id=? AND p.status IN ('paid','refunded') AND p.paid_at>=date('now','-5 months') GROUP BY strftime('%Y-%m',p.paid_at) ORDER BY month`).all(req.tenant.tenantId);
 const today=new Date().toISOString().slice(0,10);
 const operations={
  pendingApprovals:Number(db.prepare("SELECT COUNT(*) count FROM bookings WHERE tenant_id=? AND status='confirmed' AND review_status='pending'").get(req.tenant.tenantId).count||0),
  pickupsToday:Number(db.prepare("SELECT COUNT(*) count FROM bookings WHERE tenant_id=? AND status='confirmed' AND review_status='approved' AND start_date=?").get(req.tenant.tenantId,today).count||0),
  returnsToday:Number(db.prepare("SELECT COUNT(*) count FROM bookings WHERE tenant_id=? AND status='confirmed' AND review_status='approved' AND end_date=?").get(req.tenant.tenantId,today).count||0),
  overdueReturns:Number(db.prepare("SELECT COUNT(*) count FROM bookings WHERE tenant_id=? AND status='confirmed' AND review_status='approved' AND end_date<?").get(req.tenant.tenantId,today).count||0),
  openIncidents:Number(db.prepare("SELECT COUNT(*) count FROM vehicle_incidents WHERE tenant_id=? AND status IN ('reported','charged')").get(req.tenant.tenantId).count||0),
  repairsInProgress:Number(db.prepare("SELECT COUNT(*) count FROM vehicle_incidents WHERE tenant_id=? AND repair_status IN ('planned','in_progress')").get(req.tenant.tenantId).count||0),
  overdueMaintenance:Number(db.prepare("SELECT COUNT(*) count FROM vehicle_maintenance WHERE tenant_id=? AND status='planned' AND due_date<?").get(req.tenant.tenantId,today).count||0),
  unpaidPenalties:Number(db.prepare("SELECT COUNT(*) count FROM penalties WHERE tenant_id=? AND status='unpaid'").get(req.tenant.tenantId).count||0),
  unpaidPenaltyAmount:Number(db.prepare("SELECT COALESCE(SUM(amount),0) total FROM penalties WHERE tenant_id=? AND status='unpaid'").get(req.tenant.tenantId).total||0)
 };
 res.json({bookings:{...totals,...paid},customers,cars,utilization,recent,monthly,operations});
});
app.get("/api/admin/cars",auth,fleetReadAccess,(req,res)=>res.json({cars:db.prepare("SELECT * FROM cars WHERE tenant_id=? ORDER BY id DESC").all(req.tenant.tenantId).map(c=>({...carOut(c),active:!!c.active}))}));
app.post("/api/admin/cars",auth,admin,(req,res)=>{
 const p=carSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:"Проверьте поля автомобиля"});
 const c=p.data,price7=c.price7To13??null,price14=c.price14Plus??null;
 if(price7!==null&&price7>c.pricePerDay)return res.status(400).json({error:"Цена на 7–13 дней не может быть выше базовой цены"});
 if(price14!==null&&(price7===null||price14>price7))return res.status(400).json({error:"Для тарифа от 14 дней задайте цену 7–13 дней и укажите меньшую цену"});
 const r=db.prepare(`INSERT INTO cars(tenant_id,name,year,class,price_per_day,price_7_13,price_14_plus,transmission,fuel,seats,image_url,active) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(req.tenant.tenantId,c.name,c.year,c.class,c.pricePerDay,price7,price14,c.transmission,c.fuel,c.seats,c.imageUrl,c.active?1:0);
 res.status(201).json({car:{id:Number(r.lastInsertRowid),...c}});
});
app.put("/api/admin/cars/:id",auth,admin,(req,res)=>{
 const p=carSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:"Проверьте поля автомобиля"});
 const c=p.data,price7=c.price7To13??null,price14=c.price14Plus??null;
 if(price7!==null&&price7>c.pricePerDay)return res.status(400).json({error:"Цена на 7–13 дней не может быть выше базовой цены"});
 if(price14!==null&&(price7===null||price14>price7))return res.status(400).json({error:"Для тарифа от 14 дней задайте цену 7–13 дней и укажите меньшую цену"});
 const r=db.prepare(`UPDATE cars SET name=?,year=?,class=?,price_per_day=?,price_7_13=?,price_14_plus=?,transmission=?,fuel=?,seats=?,image_url=?,active=? WHERE id=? AND tenant_id=?`).run(c.name,c.year,c.class,c.pricePerDay,price7,price14,c.transmission,c.fuel,c.seats,c.imageUrl,c.active?1:0,Number(req.params.id),req.tenant.tenantId);
 if(!r.changes)return res.status(404).json({error:"Автомобиль не найден"});
 writeAudit(req,"car.update","car",req.params.id,{pricePerDay:c.pricePerDay,price7To13:price7,price14Plus:price14});
 res.json({ok:true});
});
app.delete("/api/admin/cars/:id",auth,admin,(req,res)=>{
 const id=Number(req.params.id),car=db.prepare("SELECT id,active FROM cars WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!car)return res.status(404).json({error:"Автомобиль не найден"});
 const used=db.prepare("SELECT COUNT(*) count FROM bookings WHERE tenant_id=? AND car_id=? AND status='confirmed'").get(req.tenant.tenantId,id).count;
 if(used)return res.status(409).json({error:"Есть активные бронирования. Сначала завершите или отмените их."});
 db.prepare("UPDATE cars SET active=0,archived_at=COALESCE(archived_at,CURRENT_TIMESTAMP) WHERE id=? AND tenant_id=?").run(id,req.tenant.tenantId);
 writeAudit(req,"car.archive","car",id,{});
 res.json({ok:true,archived:true,message:"Автомобиль перемещён в архив. История и документы сохранены."});
});
app.get("/api/admin/customers",auth,admin,(req,res)=>{
 const q=String(req.query.search||"").trim().slice(0,80),segment=String(req.query.segment||"all");
 if(!["all","repeat","high_value","pending","new","vip","at_risk"].includes(segment))return res.status(400).json({error:"Неизвестный сегмент клиентов"});
 const rows=db.prepare(`SELECT u.id,u.name,u.email,u.phone,tm.loyalty_points loyaltyPoints,u.created_at createdAt,
  COUNT(b.id) bookings,
  SUM(CASE WHEN b.status='completed' AND COALESCE(b.review_status,'approved')='approved' THEN 1 ELSE 0 END) completedBookings,
  MAX(CASE WHEN b.status='completed' AND COALESCE(b.review_status,'approved')='approved' THEN b.end_date END) lastCompletedRentalAt,
  SUM(CASE WHEN b.status='cancelled' THEN 1 ELSE 0 END) cancelledBookings,
  SUM(CASE WHEN b.status='confirmed' AND COALESCE(b.review_status,'approved')='pending' THEN 1 ELSE 0 END) pendingBookings,
  COALESCE(SUM(CASE WHEN b.status IN ('confirmed','completed') AND COALESCE(b.review_status,'approved')='approved' THEN b.total_price ELSE 0 END),0) spent,
  COALESCE(SUM(CASE WHEN b.status='completed' AND COALESCE(b.review_status,'approved')='approved' THEN b.total_price ELSE 0 END),0) completedRevenue,
  MAX(b.created_at) lastBookingAt
  FROM users u JOIN tenant_memberships tm ON tm.user_id=u.id AND tm.tenant_id=? AND tm.status='active' AND tm.tenant_role='customer' LEFT JOIN bookings b ON b.user_id=u.id AND b.tenant_id=tm.tenant_id
  WHERE u.role='customer' AND (u.name LIKE ? OR u.email LIKE ? OR COALESCE(u.phone,'') LIKE ?)
  GROUP BY u.id
  HAVING (?='all' OR (?='repeat' AND SUM(CASE WHEN b.status='completed' AND COALESCE(b.review_status,'approved')='approved' THEN 1 ELSE 0 END)>=2) OR (?='high_value' AND COALESCE(SUM(CASE WHEN b.status IN ('confirmed','completed') AND COALESCE(b.review_status,'approved')='approved' THEN b.total_price ELSE 0 END),0)>=50000) OR (?='pending' AND SUM(CASE WHEN b.status='confirmed' AND COALESCE(b.review_status,'approved')='pending' THEN 1 ELSE 0 END)>0) OR (?='new' AND SUM(CASE WHEN b.status='completed' AND COALESCE(b.review_status,'approved')='approved' THEN 1 ELSE 0 END)=0) OR (?='vip' AND (SUM(CASE WHEN b.status='completed' AND COALESCE(b.review_status,'approved')='approved' THEN 1 ELSE 0 END)>=3 OR COALESCE(SUM(CASE WHEN b.status='completed' AND COALESCE(b.review_status,'approved')='approved' THEN b.total_price ELSE 0 END),0)>=100000)) OR (?='at_risk' AND SUM(CASE WHEN b.status='completed' AND COALESCE(b.review_status,'approved')='approved' THEN 1 ELSE 0 END)>0 AND MAX(CASE WHEN b.status='completed' AND COALESCE(b.review_status,'approved')='approved' THEN b.end_date END)<date('now','-90 days')))
  ORDER BY COALESCE(MAX(b.created_at),u.created_at) DESC LIMIT 200`).all(req.tenant.tenantId,`%${q}%`,`%${q}%`,`%${q}%`,segment,segment,segment,segment,segment,segment,segment);
 res.json({customers:rows.map(row=>({...row,bookings:Number(row.bookings||0),completedBookings:Number(row.completedBookings||0),cancelledBookings:Number(row.cancelledBookings||0),pendingBookings:Number(row.pendingBookings||0),lastCompletedRentalAt:row.lastCompletedRentalAt||null,loyaltyPoints:Number(row.loyaltyPoints||0),spent:Number(row.spent||0),completedRevenue:Number(row.completedRevenue||0)}))});
});
app.get("/api/admin/customers/:id",auth,admin,(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Некорректный номер клиента"});
 const customer=db.prepare("SELECT u.id,u.name,u.email,u.phone,u.created_at createdAt,tm.loyalty_points loyaltyPoints FROM users u JOIN tenant_memberships tm ON tm.user_id=u.id WHERE u.id=? AND tm.tenant_id=? AND tm.status='active' AND tm.tenant_role='customer' AND u.role='customer'").get(id,req.tenant.tenantId);
 if(!customer)return res.status(404).json({error:"Клиент не найден"});
 const stats=db.prepare(`SELECT COUNT(*) totalBookings,
  SUM(CASE WHEN b.status='completed' THEN 1 ELSE 0 END) completedBookings,
  SUM(CASE WHEN b.status='cancelled' THEN 1 ELSE 0 END) cancelledBookings,
  SUM(CASE WHEN b.status='confirmed' AND COALESCE(b.review_status,'approved')='pending' THEN 1 ELSE 0 END) pendingBookings,
  SUM(CASE WHEN b.status='confirmed' AND COALESCE(b.review_status,'approved')='approved' THEN 1 ELSE 0 END) activeBookings,
  COALESCE(SUM(CASE WHEN b.status IN ('confirmed','completed') AND COALESCE(b.review_status,'approved')='approved' THEN b.total_price ELSE 0 END),0) rentalVolume,
  COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.tenant_id=? AND p.user_id=? AND p.status='paid'),0) paidAmount
  FROM bookings b WHERE b.tenant_id=? AND b.user_id=?`).get(req.tenant.tenantId,id,req.tenant.tenantId,id);
 const returnReliability=db.prepare(`SELECT
  COUNT(*) completedBookings,
  SUM(CASE WHEN e.id IS NOT NULL THEN 1 ELSE 0 END) documentedReturns,
  SUM(CASE WHEN e.id IS NOT NULL AND date(e.created_at)<=b.end_date THEN 1 ELSE 0 END) onTimeReturns,
  SUM(CASE WHEN e.id IS NOT NULL AND date(e.created_at)>b.end_date THEN 1 ELSE 0 END) lateReturns,
  SUM(CASE WHEN e.id IS NULL THEN 1 ELSE 0 END) returnsWithoutInspection
  FROM bookings b LEFT JOIN vehicle_events e ON e.tenant_id=b.tenant_id AND e.booking_id=b.id AND e.event_type='return'
  WHERE b.tenant_id=? AND b.user_id=? AND b.status='completed'`).get(req.tenant.tenantId,id);
 const reliability=Object.fromEntries(Object.entries(returnReliability).map(([key,value])=>[key,Number(value||0)]));
const bookings=db.prepare(`SELECT b.id,b.car_id carId,c.name carName,b.start_date startDate,b.end_date endDate,b.days,b.price_per_day pricePerDay,b.total_price totalPrice,b.status,b.review_status reviewStatus,b.rejection_reason rejectionReason,b.created_at createdAt,
  COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.tenant_id=b.tenant_id AND p.booking_id=b.id AND p.status='paid'),0) paidAmount,
  (SELECT p.status FROM payments p WHERE p.tenant_id=b.tenant_id AND p.booking_id=b.id ORDER BY p.id DESC LIMIT 1) paymentStatus
  FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE b.tenant_id=? AND b.user_id=? ORDER BY b.created_at DESC,b.id DESC LIMIT 100`).all(req.tenant.tenantId,id);
 const profileDocuments=db.prepare("SELECT document_type documentType,mime_type mimeType,created_at createdAt FROM profile_documents WHERE tenant_id=? AND user_id=? ORDER BY document_type").all(req.tenant.tenantId,id);
 const bookingDocuments=db.prepare(`SELECT d.id,d.booking_id bookingId,d.document_type documentType,d.status,d.review_note reviewNote,d.created_at createdAt,b.start_date startDate
  FROM documents d JOIN bookings b ON b.id=d.booking_id AND b.tenant_id=d.tenant_id WHERE d.tenant_id=? AND d.user_id=? ORDER BY d.created_at DESC LIMIT 50`).all(req.tenant.tenantId,id);
 const loyalty=db.prepare("SELECT event_type eventType,points,balance_after balanceAfter,amount_rub amountRub,created_at createdAt FROM loyalty_ledger WHERE tenant_id=? AND user_id=? ORDER BY id DESC LIMIT 20").all(req.tenant.tenantId,id);
 const unreadNotifications=db.prepare("SELECT COUNT(*) count FROM notifications WHERE tenant_id=? AND user_id=? AND read_at IS NULL").get(req.tenant.tenantId,id).count;
 const notes=db.prepare("SELECT id,author_name authorName,note,created_at createdAt FROM customer_notes WHERE tenant_id=? AND customer_id=? ORDER BY id DESC LIMIT 100").all(req.tenant.tenantId,id);
 const offers=db.prepare("SELECT a.id,COALESCE((SELECT name FROM users u WHERE u.id=a.actor_user_id),'Сотрудник') actorName,a.details_json detailsJson,a.created_at createdAt FROM audit_logs a WHERE a.tenant_id=? AND a.entity_type='customer' AND a.entity_id=? AND a.action='customer.offer.send' ORDER BY a.id DESC LIMIT 50").all(req.tenant.tenantId,String(id)).map(row=>{let details={};try{details=JSON.parse(row.detailsJson||'{}')}catch{}return {id:row.id,type:"offer",actorName:row.actorName,title:details.title||"Предложение",createdAt:row.createdAt,notificationId:details.notificationId}});
 const contactHistory=[...notes.map(n=>({...n,type:"note",title:n.note})),...offers].sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).slice(0,100);
 res.json({contactHistory,customer:{...customer,loyaltyPoints:Number(customer.loyaltyPoints||0)},stats:{...Object.fromEntries(Object.entries(stats).map(([key,value])=>[key,Number(value||0)])),...reliability},bookings,documents:{profile:profileDocuments,history:bookingDocuments},loyalty,unreadNotifications,notes});
});
app.post("/api/admin/customers/:id/notes",auth,admin,(req,res)=>{
 const id=Number(req.params.id),p=z.object({note:z.string().trim().min(3).max(1000)}).safeParse(req.body);
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Некорректный номер клиента"});
 if(!p.success)return res.status(400).json({error:"Заметка должна содержать от 3 до 1000 символов"});
 const customer=db.prepare("SELECT u.id FROM users u JOIN tenant_memberships tm ON tm.user_id=u.id WHERE u.id=? AND tm.tenant_id=? AND tm.status='active' AND tm.tenant_role='customer' AND u.role='customer'").get(id,req.tenant.tenantId);
 if(!customer)return res.status(404).json({error:"Клиент не найден"});
 const authorName=String(req.user.name||req.user.email||"Сотрудник").slice(0,120);
 const result=db.prepare("INSERT INTO customer_notes(tenant_id,customer_id,author_user_id,author_name,note) VALUES(?,?,?,?,?)").run(req.tenant.tenantId,id,req.user.id,authorName,p.data.note);
 writeAudit(req,"customer.note.create","customer",id,{noteId:Number(result.lastInsertRowid)});
 res.status(201).json({ok:true,note:{id:Number(result.lastInsertRowid),authorName,note:p.data.note}});
});
app.post("/api/admin/customers/:id/offer",auth,admin,(req,res)=>{
 const id=Number(req.params.id),p=z.object({title:z.string().trim().min(3).max(80),message:z.string().trim().min(5).max(500)}).safeParse(req.body);
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Некорректный номер клиента"});
 if(!p.success)return res.status(400).json({error:"Заголовок должен быть 3–80 символов, сообщение — 5–500"});
 const customer=db.prepare("SELECT u.id FROM users u JOIN tenant_memberships tm ON tm.user_id=u.id WHERE u.id=? AND tm.tenant_id=? AND tm.status='active' AND tm.tenant_role='customer' AND u.role='customer' AND u.is_active=1").get(id,req.tenant.tenantId);
 if(!customer)return res.status(404).json({error:"Активный клиент не найден"});
 const result=db.prepare("INSERT INTO notifications(tenant_id,user_id,title,body) VALUES(?,?,?,?)").run(req.tenant.tenantId,id,p.data.title,p.data.message);
 writeAudit(req,"customer.offer.send","customer",id,{notificationId:Number(result.lastInsertRowid),title:p.data.title});
 res.status(201).json({ok:true,notificationId:Number(result.lastInsertRowid)});
});
// Stage 5: secure document workflow, payment status, contracts and notifications
const privateDir=path.resolve(process.env.PRIVATE_UPLOADS_DIR||path.join(here,"../private_uploads"));fs.mkdirSync(privateDir,{recursive:true});
const privateFilePath=createPrivateFileResolver(privateDir);
const upload=multer({storage:multer.diskStorage({destination:privateDir,filename:(req,file,cb)=>cb(null,crypto.randomUUID()+path.extname(file.originalname).toLowerCase())}),limits:{fileSize:8*1024*1024,files:8},fileFilter:(req,file,cb)=>{
 const ok=["application/pdf","image/jpeg","image/png"].includes(file.mimetype)&&/\.(pdf|jpe?g|png)$/i.test(file.originalname);
 cb(ok?null:new Error("Разрешены только PDF, JPG и PNG"),ok);
}});

const validUploadSignature=(file,{imagesOnly=false}={})=>{
 if(!file)return false;
 const ext=path.extname(file.originalname).toLowerCase();
 const fd=fs.openSync(file.path,"r"),header=Buffer.alloc(8);
 let bytes=0;
 try{bytes=fs.readSync(fd,header,0,8,0);}finally{fs.closeSync(fd);}
 const isPdf=!imagesOnly&&file.mimetype==="application/pdf"&&ext===".pdf"&&header.subarray(0,5).toString()==="%PDF-";
 const isJpeg=file.mimetype==="image/jpeg"&&[".jpg",".jpeg"].includes(ext)&&bytes>=3&&header[0]===0xff&&header[1]===0xd8&&header[2]===0xff;
 const isPng=file.mimetype==="image/png"&&ext===".png"&&bytes===8&&header.equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
 return isPdf||isJpeg||isPng;
};
const rejectInvalidUpload=(req,res,{imagesOnly=false}={})=>{
 if(!req.file||validUploadSignature(req.file,{imagesOnly}))return false;
 try{fs.unlinkSync(req.file.path);}catch{}
 res.status(400).json({error:imagesOnly?"Фотография должна быть настоящим файлом JPG или PNG":"Содержимое файла не соответствует формату PDF, JPG или PNG"});
 return true;
};
const notify=(userId,title,body,tenantId)=>{
 if(!Number.isSafeInteger(Number(tenantId))||Number(tenantId)<1||!Number.isSafeInteger(Number(userId))||Number(userId)<1)return {changes:0};
 return db.prepare("INSERT INTO notifications(tenant_id,user_id,title,body) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM tenant_memberships WHERE tenant_id=? AND user_id=? AND status='active')").run(Number(tenantId),Number(userId),title,body,Number(tenantId),Number(userId));
};
const businessToday=()=>{
 const parts=new Intl.DateTimeFormat("en-CA",{timeZone:process.env.BUSINESS_TIME_ZONE||"Europe/Moscow",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());
 const values=Object.fromEntries(parts.map(part=>[part.type,part.value]));
 return values.year+"-"+values.month+"-"+values.day;
};
const shiftDate=(value,days)=>{
 const date=new Date(value+"T00:00:00.000Z");
 date.setUTCDate(date.getUTCDate()+days);
 return date.toISOString().slice(0,10);
};
const dispatchBookingReminders=(tenantId=null)=>{
 const scopedTenantId=Number.isSafeInteger(Number(tenantId))&&Number(tenantId)>0?Number(tenantId):null;
 const today=businessToday(),tomorrow=shiftDate(today,1);
 const categories=[
  {type:"pickup_tomorrow",date:tomorrow,title:"Завтра получение автомобиля",query:"b.start_date=? AND b.status='confirmed'"},
  {type:"return_tomorrow",date:tomorrow,title:"Завтра возврат автомобиля",query:"b.end_date=? AND b.status='confirmed'"},
  {type:"return_overdue",date:today,title:"Просрочка возврата автомобиля",query:"b.end_date<? AND b.status='confirmed'"}
 ];
 const insert=db.prepare("INSERT OR IGNORE INTO booking_reminders(tenant_id,booking_id,reminder_type,target_date) VALUES(?,?,?,?)");
 const rows=db.prepare("SELECT b.id,b.tenant_id tenantId,b.user_id userId,b.start_date startDate,b.end_date endDate,c.name carName,t.name tenantName FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id JOIN tenants t ON t.id=b.tenant_id WHERE ("+categories.map(x=>"("+x.query+" AND COALESCE(b.review_status,'approved')='approved')").join(" OR ")+")"+(scopedTenantId===null?"":" AND b.tenant_id=?")+" ORDER BY b.tenant_id,b.id").all(tomorrow,tomorrow,today,...(scopedTenantId===null?[]:[scopedTenantId]));
 let sent=0;
 for(const row of rows){
  for(const item of categories){
   const matches=item.type==="pickup_tomorrow"?row.startDate===tomorrow:item.type==="return_tomorrow"?row.endDate===tomorrow:row.endDate<today;
   if(!matches)continue;
   const created=insert.run(row.tenantId,row.id,item.type,item.date);
   if(!created.changes)continue;
   const detail=item.type==="pickup_tomorrow"?"Дата получения: "+row.startDate+".":item.type==="return_tomorrow"?"Плановая дата возврата: "+row.endDate+".":"Плановая дата возврата была "+row.endDate+". Свяжитесь с "+row.tenantName+", чтобы согласовать возврат.";
   notify(row.userId,item.title,"Автомобиль "+row.carName+", бронирование №"+row.id+". "+detail,row.tenantId);
   sent++;
  }
 }
 return {sent,today,tomorrow};
};
const notifyAdmin=(message,tenantId=null)=>{
 if(!Number.isSafeInteger(Number(tenantId))||Number(tenantId)<=0)return;
 const tenant=db.prepare("SELECT slug FROM tenants WHERE id=?").get(Number(tenantId));
 if(!tenant)return;
 const config=getTenantTelegramConfig(tenant.slug);
 if(!config)return;
 fetch(`https://api.telegram.org/bot${config.botToken}/sendMessage`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chat_id:config.chatId,text:message,disable_web_page_preview:true})})
  .then(response=>{if(!response.ok)throw new Error("Telegram API returned non-success");})
  .catch(()=>console.error("Tenant operations notification failed"));
};
// A document-review request reserves the selected car for four hours only.
const expirePendingBookingHolds=()=>{
 const expired=db.prepare("SELECT id,tenant_id tenantId,user_id userId FROM bookings WHERE status='confirmed' AND review_status='pending' AND created_at<=datetime('now','-4 hours')").all();
 let count=0;
 for(const row of expired){
  const changed=db.prepare("UPDATE bookings SET status='cancelled' WHERE id=? AND tenant_id=? AND status='confirmed' AND review_status='pending' AND created_at<=datetime('now','-4 hours')").run(row.id,row.tenantId);
  if(!changed.changes)continue;
  db.prepare("INSERT INTO booking_status_history(tenant_id,booking_id,from_status,to_status,reason,actor_user_id,actor_role) VALUES(?,?,?,?,?,NULL,?)").run(row.tenantId,row.id,"pending_review","cancelled","Истёк четырёхчасовой срок временного резерва","system");
  releasePromoRedemption(row.id,row.tenantId);
  restoreLoyaltyForBooking(row.id,row.tenantId);
  notify(row.userId,"Временный резерв снят","Прошло 4 часа с момента отправки заявки №"+row.id+". Автомобиль освобождён. Вы можете оформить новую заявку, если он ещё доступен.",row.tenantId);
  count++;
 }
 return count;
};
expirePendingBookingHolds();
const bookingHoldExpiryTimer=setInterval(expirePendingBookingHolds,60_000);
bookingHoldExpiryTimer.unref?.();
dispatchBookingReminders();
const bookingReminderTimer=setInterval(dispatchBookingReminders,30*60_000);
bookingReminderTimer.unref?.();
app.post("/api/admin/booking-reminders/run",auth,operationsAccess,(req,res)=>{
 const result=dispatchBookingReminders(req.tenant.tenantId);
 writeAudit(req,"booking.reminders.dispatch","booking_reminders",null,result);
 res.json({ok:true,...result});
});
app.post("/api/payments/tbank/notification",(req,res)=>{
 const payload=req.body||{};
 if(!verifyTbankNotification(payload))return res.status(403).type("text/plain").send("Invalid token");
 const payment=db.prepare("SELECT p.* FROM payments p JOIN bookings b ON b.id=p.booking_id AND b.tenant_id=p.tenant_id WHERE p.provider='tbank' AND p.provider_session_id=? AND p.tenant_id IN (SELECT id FROM tenants WHERE status IN ('active','trial'))").get(String(payload.PaymentId||""));
 if(!payment)return res.status(404).type("text/plain").send("Payment not found");
 if(Number(payload.Amount)!==payment.amount*100)return res.status(400).type("text/plain").send("Amount mismatch");
 const status=String(payload.Status||"");
 if(payload.Success===true&&status==="CONFIRMED"&&payment.status==="pending"){
  const updated=db.prepare("UPDATE payments SET status='paid',paid_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=? AND status='pending'").run(payment.id,payment.tenant_id);
  if(updated.changes){
   awardLoyaltyForBooking(payment.booking_id,payment.tenant_id);
   notify(payment.user_id,"Оплата получена","Бронирование №"+payment.booking_id+" оплачено через Т-Банк.",payment.tenant_id);
   notifyAdmin("Получена оплата по бронированию №"+payment.booking_id+" — "+payment.amount+" ₽.",payment.tenant_id);
  }
 }else if(payload.Success===false&&["REJECTED","CANCELED","DEADLINE_EXPIRED"].includes(status)&&payment.status==="pending"){
  const updated=db.prepare("UPDATE payments SET status='failed' WHERE id=? AND tenant_id=? AND status='pending'").run(payment.id,payment.tenant_id);
  if(updated.changes)notify(payment.user_id,"Платёж не прошёл","Попробуйте оплатить бронирование №"+payment.booking_id+" ещё раз.",payment.tenant_id);
 }
 return res.status(200).type("text/plain").send("OK");
});

app.get("/api/profile/documents",auth,(req,res)=>{
 const docs=db.prepare("SELECT document_type documentType,original_name originalName,mime_type mimeType,created_at createdAt,stored_name storedName FROM profile_documents WHERE tenant_id=? AND user_id=? ORDER BY document_type").all(req.tenant.tenantId,req.user.id);
 res.json({documents:docs.map(({storedName,...doc})=>{const file=privateFilePath(storedName);return {...doc,available:!!file&&fs.existsSync(file)}})});
});
app.post("/api/profile/documents",auth,(req,res)=>upload.single("document")(req,res,err=>{
 if(err)return res.status(400).json({error:err.message||"Не удалось загрузить документ"});
 if(rejectInvalidUpload(req,res))return;
 if(!req.file)return res.status(400).json({error:"Выберите файл документа"});
 const type=String(req.body.documentType||"");
 if(!["passport","driver_license"].includes(type)){fs.unlinkSync(req.file.path);return res.status(400).json({error:"Укажите тип документа"});}
 const old=db.prepare("SELECT stored_name FROM profile_documents WHERE tenant_id=? AND user_id=? AND document_type=?").get(req.tenant.tenantId,req.user.id,type);
 db.prepare(`INSERT INTO profile_documents(tenant_id,user_id,document_type,original_name,stored_name,mime_type)
 VALUES(?,?,?,?,?,?) ON CONFLICT(tenant_id,user_id,document_type) DO UPDATE SET
 original_name=excluded.original_name,stored_name=excluded.stored_name,mime_type=excluded.mime_type,created_at=CURRENT_TIMESTAMP`)
 .run(req.tenant.tenantId,req.user.id,type,req.file.originalname,req.file.filename,req.file.mimetype);
 writeAudit(req,"document.profile.upload","profile_document",type,{documentType:type,mimeType:req.file.mimetype,sizeBytes:req.file.size});
 if(old&&old.stored_name!==req.file.filename){const previous=privateFilePath(old.stored_name);if(previous&&fs.existsSync(previous))fs.unlinkSync(previous);}
 notify(req.user.id,"Документ сохранён в профиле",(type==="passport"?"Паспорт":"Водительское удостоверение")+" будет автоматически прикладываться к новым бронированиям.",req.tenant.tenantId);
 res.status(201).json({document:{documentType:type,originalName:req.file.originalname,createdAt:new Date().toISOString(),available:true}});
}));
app.delete("/api/profile/documents/:type",auth,(req,res)=>{
 const type=String(req.params.type||"");
 if(!["passport","driver_license"].includes(type))return res.status(400).json({error:"Неизвестный тип документа"});
 const doc=db.prepare("SELECT stored_name FROM profile_documents WHERE tenant_id=? AND user_id=? AND document_type=?").get(req.tenant.tenantId,req.user.id,type);
 if(!doc)return res.status(404).json({error:"Документ не найден"});
 db.prepare("DELETE FROM profile_documents WHERE tenant_id=? AND user_id=? AND document_type=?").run(req.tenant.tenantId,req.user.id,type);
 writeAudit(req,"document.profile.delete","profile_document",type,{documentType:type});
 const file=privateFilePath(doc.stored_name);if(file&&fs.existsSync(file))fs.unlinkSync(file);
 res.json({ok:true});
});
app.post("/api/bookings/:id/documents",auth,(req,res)=>upload.single("document")(req,res,err=>{
 if(err)return res.status(400).json({error:err.message||"Не удалось загрузить документ"});
 if(rejectInvalidUpload(req,res))return;
 if(!req.file)return res.status(400).json({error:"Выберите файл документа"});
 const bookingId=Number(req.params.id),b=db.prepare("SELECT id FROM bookings WHERE id=? AND tenant_id=? AND user_id=?").get(bookingId,req.tenant.tenantId,req.user.id);
 if(!b){fs.unlinkSync(req.file.path);return res.status(404).json({error:"Бронирование не найдено"});}
 const type=String(req.body.documentType||"");if(!["passport","driver_license"].includes(type)){fs.unlinkSync(req.file.path);return res.status(400).json({error:"Укажите тип документа"});}
 const old=db.prepare("SELECT stored_name FROM documents WHERE tenant_id=? AND booking_id=? AND user_id=? AND document_type=? AND status<>'approved'").get(req.tenant.tenantId,bookingId,req.user.id,type);
 if(old){const previous=privateFilePath(old.stored_name);if(previous&&fs.existsSync(previous))fs.unlinkSync(previous);db.prepare("DELETE FROM documents WHERE tenant_id=? AND booking_id=? AND user_id=? AND document_type=? AND status<>'approved'").run(req.tenant.tenantId,bookingId,req.user.id,type);}
 const id=Number(db.prepare("INSERT INTO documents(tenant_id,booking_id,user_id,document_type,original_name,stored_name,mime_type) VALUES(?,?,?,?,?,?,?)") .run(req.tenant.tenantId,bookingId,req.user.id,type,req.file.originalname,req.file.filename,req.file.mimetype).lastInsertRowid);
 writeAudit(req,"document.booking.upload","document",id,{bookingId,documentType:type,mimeType:req.file.mimetype,sizeBytes:req.file.size});
 notify(req.user.id,"Документ загружен","Документ отправлен менеджеру на проверку.",req.tenant.tenantId);
 notifyAdmin("Клиент загрузил "+(type==="passport"?"паспорт":"водительское удостоверение")+" по бронированию №"+bookingId+". Требуется проверка.",req.tenant.tenantId);
 res.status(201).json({document:{id,bookingId,documentType:type,status:"pending"}});
}));
app.get("/api/bookings/:id/documents",auth,(req,res)=>{
 const b=db.prepare("SELECT id FROM bookings WHERE id=? AND tenant_id=? AND user_id=?").get(Number(req.params.id),req.tenant.tenantId,req.user.id);if(!b)return res.status(404).json({error:"Бронирование не найдено"});
 const docs=db.prepare("SELECT id,document_type documentType,status,review_note reviewNote,created_at createdAt FROM documents WHERE tenant_id=? AND booking_id=? AND user_id=? ORDER BY id DESC").all(req.tenant.tenantId,b.id,req.user.id);res.json({documents:docs});
});
app.get("/api/admin/settings/document-verification",auth,admin,(req,res)=>{
 res.json({requireApprovedDocuments:requireApprovedDocuments(req.tenant.tenantId)});
});
app.put("/api/admin/settings/document-verification",auth,admin,(req,res)=>{
 const p=z.object({required:z.boolean()}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Укажите режим проверки документов"});
 db.prepare("INSERT INTO tenant_settings(tenant_id,key,value) VALUES(?,'require_approved_documents',?) ON CONFLICT(tenant_id,key) DO UPDATE SET value=excluded.value").run(req.tenant.tenantId,p.data.required?"true":"false");
 writeAudit(req,"documents.requirement.update","settings","document-verification",{required:p.data.required});
 res.json({ok:true,requireApprovedDocuments:p.data.required});
});
app.get("/api/admin/documents",auth,admin,(req,res)=>res.json({documents:db.prepare("SELECT d.id,d.booking_id bookingId,d.user_id userId,d.document_type documentType,d.original_name originalName,d.status,d.review_note reviewNote,d.created_at createdAt,u.name customerName,u.email,b.start_date startDate,b.end_date endDate FROM documents d JOIN users u ON u.id=d.user_id JOIN bookings b ON b.id=d.booking_id AND b.tenant_id=d.tenant_id WHERE d.tenant_id=? ORDER BY d.created_at DESC").all(req.tenant.tenantId)}));
app.get("/api/admin/documents/:id/file",auth,admin,(req,res)=>{
 const d=db.prepare("SELECT * FROM documents WHERE id=? AND tenant_id=?").get(Number(req.params.id),req.tenant.tenantId);if(!d)return res.status(404).json({error:"Документ не найден"});
 const file=privateFilePath(d.stored_name);if(!file||!fs.existsSync(file))return res.status(404).json({error:"Файл не найден"});
 res.setHeader("Content-Type",d.mime_type);res.setHeader("Content-Disposition",'inline; filename="topavto-document"');res.setHeader("Cache-Control","private, no-store");res.setHeader("Pragma","no-cache");res.setHeader("X-Content-Type-Options","nosniff");res.sendFile(file);
});
app.patch("/api/admin/documents/:id/review",auth,admin,(req,res)=>{
 const p=z.object({status:z.enum(["approved","rejected"]),note:z.string().max(500).optional().default("")}).safeParse(req.body);if(!p.success)return res.status(400).json({error:"Некорректное решение"});
 const d=db.prepare("SELECT * FROM documents WHERE id=? AND tenant_id=?").get(Number(req.params.id),req.tenant.tenantId);if(!d)return res.status(404).json({error:"Документ не найден"});
 db.prepare("UPDATE documents SET status=?,review_note=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=?").run(p.data.status,p.data.note,d.id,req.tenant.tenantId);
 writeAudit(req,"document.review","document",d.id,{bookingId:d.booking_id,documentType:d.document_type,status:p.data.status});
 notify(d.user_id,p.data.status==="approved"?"Документ проверен":"Нужно загрузить документ повторно",p.data.status==="approved"?"Документ одобрен менеджером.":(p.data.note||"Документ отклонён менеджером."),req.tenant.tenantId);res.json({ok:true,status:p.data.status});
});
app.post("/api/bookings/:id/checkout",auth,async(req,res)=>{
 const bookingId=Number(req.params.id);
 const b=db.prepare("SELECT b.*,c.name car_name FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE b.id=? AND b.tenant_id=? AND b.user_id=?").get(bookingId,req.tenant.tenantId,req.user.id);
 if(!b)return res.status(404).json({error:"Бронирование не найдено"});
 if(b.status!=="confirmed"||b.review_status!=="approved")return res.status(409).json({error:"Оплата станет доступна после проверки документов и подтверждения бронирования администратором"});
 if(requireApprovedDocuments(req.tenant.tenantId)){const missing=missingApprovedDocuments(bookingId,req.tenant.tenantId);if(missing.length)return res.status(409).json({error:"Перед оплатой дождитесь проверки паспорта и водительского удостоверения",missingDocuments:missing});}
 const paid=db.prepare("SELECT id FROM payments WHERE tenant_id=? AND booking_id=? AND status='paid' LIMIT 1").get(req.tenant.tenantId,bookingId);
 if(paid)return res.status(409).json({error:"Это бронирование уже оплачено"});
 if(!tbankConfigured())return res.status(503).json({error:"Оплата Т-Банком пока не настроена. Добавьте ключи тестового терминала в Render."});
 const pending=db.prepare("SELECT payment_url FROM payments WHERE tenant_id=? AND booking_id=? AND provider='tbank' AND status='pending' AND payment_url IS NOT NULL AND created_at>=datetime('now','-23 hours') ORDER BY id DESC LIMIT 1").get(req.tenant.tenantId,bookingId);
 if(pending?.payment_url)return res.json({checkoutUrl:pending.payment_url,reused:true});
 let paymentId;
 try{
  const insert=db.prepare("INSERT INTO payments(tenant_id,booking_id,user_id,provider,amount,currency,status) VALUES(?,?,?,'tbank',?,'RUB','pending')").run(req.tenant.tenantId,bookingId,req.user.id,b.total_price);
  paymentId=Number(insert.lastInsertRowid);
  const orderId="DN-"+bookingId+"-"+paymentId;
  const base=(process.env.PUBLIC_BASE_URL||"https://drivenow-ce36.onrender.com").replace(/\/$/,"");
  const result=await tbankInit({
   TerminalKey:process.env.TBANK_TERMINAL_KEY,
   Amount:b.total_price*100,
   OrderId:orderId,
   Description:("TopAvto: аренда "+b.car_name+" №"+bookingId).slice(0,140),
   Language:"ru",
   PayType:"O",
   NotificationURL:base+"/api/payments/tbank/notification",
   SuccessURL:base+"/?payment=success",
   FailURL:base+"/?payment=failed"
  });
  if(result.Success!==true||!result.PaymentURL||!result.PaymentId)throw new Error(result.Message||result.Details||"Т-Банк не создал платёж");
  db.prepare("UPDATE payments SET provider_order_id=?,provider_session_id=?,payment_url=? WHERE id=? AND tenant_id=?")
   .run(orderId,String(result.PaymentId),String(result.PaymentURL),paymentId,req.tenant.tenantId);
  res.status(201).json({checkoutUrl:result.PaymentURL,paymentId});
 }catch(error){
  if(paymentId)db.prepare("UPDATE payments SET status='failed' WHERE id=? AND tenant_id=? AND status='pending'").run(paymentId,req.tenant.tenantId);
  console.error("T-Bank Init error:",error.message);
  res.status(502).json({error:"Не удалось создать платёж в Т-Банке. Попробуйте ещё раз."});
 }
});
app.get("/api/bookings/:id/payment",auth,async(req,res)=>{
 const b=db.prepare("SELECT id FROM bookings WHERE id=? AND tenant_id=? AND user_id=?").get(Number(req.params.id),req.tenant.tenantId,req.user.id);
 if(!b)return res.status(404).json({error:"Бронирование не найдено"});
 let latest=db.prepare("SELECT id,provider,provider_session_id,amount,currency,status,created_at createdAt,paid_at paidAt FROM payments WHERE tenant_id=? AND booking_id=? ORDER BY id DESC LIMIT 1").get(req.tenant.tenantId,b.id);
 if(latest&&latest.provider==="tbank"&&latest.provider_session_id&&latest.status==="pending"&&tbankConfigured()){
  try{
   const state=await tbankGetState(latest.provider_session_id);
   if(state.Success===true&&state.Status==="CONFIRMED"&&Number(state.Amount)===latest.amount*100){
    const settled=db.prepare("UPDATE payments SET status='paid',paid_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=? AND status='pending'").run(latest.id,req.tenant.tenantId);
    if(settled.changes){
     awardLoyaltyForBooking(b.id,req.tenant.tenantId);
     notify(req.user.id,"Оплата получена","Бронирование №"+b.id+" оплачено через Т-Банк.",req.tenant.tenantId);
     notifyAdmin("Получена оплата по бронированию №"+b.id+" — "+latest.amount+" ₽.",req.tenant.tenantId);
    }
    latest=db.prepare("SELECT id,provider,amount,currency,status,created_at createdAt,paid_at paidAt FROM payments WHERE id=? AND tenant_id=?").get(latest.id,req.tenant.tenantId);
   }else if(state.Success===false&&["REJECTED","CANCELED","DEADLINE_EXPIRED"].includes(state.Status)){
    const failed=db.prepare("UPDATE payments SET status='failed' WHERE id=? AND tenant_id=? AND status='pending'").run(latest.id,req.tenant.tenantId);
    if(failed.changes)latest.status="failed";
   }
  }catch(error){console.error("T-Bank GetState error:",error.message);}
 }
 res.json({payments:latest?[latest]:[]});
});
app.get("/api/bookings/:id/contract",auth,(req,res)=>{
 const b=db.prepare("SELECT b.*,c.name car_name,c.year,u.name,u.email,u.phone FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id JOIN users u ON u.id=b.user_id WHERE b.id=? AND b.tenant_id=? AND b.user_id=?").get(Number(req.params.id),req.tenant.tenantId,req.user.id);
 if(!b)return res.status(404).json({error:"Бронирование не найдено"});
 const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
 res.type("html").send(`<!doctype html><html lang="ru"><meta charset="utf-8"><title>Договор TopAvto №${b.id}</title><link rel="stylesheet" href="/css/contract.css"><h1>Договор аренды автомобиля</h1><p>Проект договора №${b.id} от ${esc(b.created_at)}. Перед подписанием проверьте реквизиты и условия с менеджером TopAvto.</p><table><tr><td>Арендатор</td><td>${esc(b.name)} (${esc(b.email)})</td></tr><tr><td>Автомобиль</td><td>${esc(b.car_name)} ${b.year}</td></tr><tr><td>Период аренды</td><td>${esc(b.start_date)} — ${esc(b.end_date)} (${b.days} дней)</td></tr><tr><td>Стоимость</td><td>${new Intl.NumberFormat("ru-RU",{style:"currency",currency:"RUB",maximumFractionDigits:0}).format(b.total_price)}</td></tr><tr><td>Статус бронирования</td><td>${esc(b.status)}</td></tr></table><p>Настоящий документ является предварительным шаблоном и не заменяет подписанный договор аренды или юридическую проверку.</p><div class="sign"><span>Арендатор: __________________</span><span>TopAvto: __________________</span></div><div class="contract-actions"><button id="printContract" type="button">Печать / сохранить PDF</button><p class="print-hint">На iPhone: нажмите «Печать», откройте предпросмотр двумя пальцами, затем «Поделиться» → «Сохранить в Файлы».</p></div><script src="/js/print.js"></script></html>`);
});
app.get("/api/notifications",auth,(req,res)=>res.json({notifications:db.prepare("SELECT id,title,body,read_at readAt,created_at createdAt FROM notifications WHERE tenant_id=? AND user_id=? ORDER BY id DESC LIMIT 50").all(req.tenant.tenantId,req.user.id)}));
app.patch("/api/notifications/:id/read",auth,(req,res)=>{const r=db.prepare("UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=? AND user_id=?").run(Number(req.params.id),req.tenant.tenantId,req.user.id);res.json({ok:!!r.changes});});


// Stage 6: fleet operations, vehicle calendar, handover/return inspections and penalties
app.get("/api/admin/calendar",auth,operationsAccess,(req,res)=>{
 const from=String(req.query.from||new Date().toISOString().slice(0,10));
 const to=String(req.query.to||from.slice(0,7)+"-31");
 if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to))return res.status(400).json({error:"Укажите даты в формате YYYY-MM-DD"});
 const rows=db.prepare(`SELECT b.id bookingId,b.car_id carId,c.name carName,b.start_date startDate,b.end_date endDate,b.status,b.customer_name customerName,b.customer_phone customerPhone,b.total_price totalPrice,COALESCE((SELECT status FROM payments p WHERE p.tenant_id=b.tenant_id AND p.booking_id=b.id ORDER BY p.id DESC LIMIT 1),'unpaid') paymentStatus FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE b.tenant_id=? AND b.status<>'cancelled' AND b.start_date<=? AND b.end_date>=? ORDER BY b.start_date,c.name`).all(req.tenant.tenantId,to,from);
 res.json({from,to,items:rows});
});
app.get("/api/admin/vehicles/:id/condition-history",auth,operationsAccess,(req,res)=>{
 const carId=Number(req.params.id);
 if(!Number.isSafeInteger(carId)||carId<1)return res.status(400).json({error:"Некорректный автомобиль"});
 const car=db.prepare("SELECT id,name,year,class,active FROM cars WHERE id=? AND tenant_id=?").get(carId,req.tenant.tenantId);
 if(!car)return res.status(404).json({error:"Автомобиль не найден"});
 const events=db.prepare(`SELECT e.id,e.booking_id bookingId,e.event_type eventType,e.odometer_km originalOdometerKm,COALESCE((SELECT c.odometer_km FROM vehicle_event_odometer_corrections c WHERE c.tenant_id=e.tenant_id AND c.vehicle_event_id=e.id ORDER BY c.id DESC LIMIT 1),e.odometer_km) odometerKm,e.fuel_level fuelLevel,e.condition_notes conditionNotes,e.damage_marks_json damageMarksJson,e.inventory_json inventoryJson,e.signed_by signedBy,e.created_at createdAt,b.customer_name customerName
  FROM vehicle_events e JOIN bookings b ON b.id=e.booking_id AND b.tenant_id=e.tenant_id WHERE e.tenant_id=? AND e.car_id=? ORDER BY e.created_at DESC,e.id DESC`).all(req.tenant.tenantId,carId).map(e=>({
  ...e,type:"inspection",occurredAt:e.createdAt,
  corrections:db.prepare("SELECT c.id,c.odometer_km odometerKm,c.reason,c.created_at createdAt,u.name correctedBy FROM vehicle_event_odometer_corrections c JOIN users u ON u.id=c.corrected_by WHERE c.tenant_id=? AND c.vehicle_event_id=? ORDER BY c.id DESC LIMIT 10").all(req.tenant.tenantId,e.id),
  photos:db.prepare("SELECT id FROM vehicle_event_photos WHERE tenant_id=? AND vehicle_event_id=? ORDER BY id").all(req.tenant.tenantId,e.id),
  legacyPhoto:!!db.prepare("SELECT photo_name FROM vehicle_events WHERE id=? AND tenant_id=? AND photo_name IS NOT NULL").get(e.id,req.tenant.tenantId)
 }));
 const incidents=db.prepare(`SELECT i.id,i.booking_id bookingId,i.incident_type incidentType,i.description,i.incident_date incidentDate,i.amount,i.charge_customer chargeCustomer,i.status,i.repair_cost repairCost,i.repair_description repairDescription,i.repair_status repairStatus,i.repair_completed_at repairCompletedAt,i.photo_stored_name photoName,i.created_at createdAt,b.customer_name customerName
  FROM vehicle_incidents i JOIN bookings b ON b.id=i.booking_id AND b.tenant_id=i.tenant_id WHERE i.tenant_id=? AND i.car_id=? ORDER BY COALESCE(i.incident_date,i.created_at) DESC,i.id DESC`).all(req.tenant.tenantId,carId).map(i=>({
  id:i.id,bookingId:i.bookingId,type:"incident",incidentType:i.incidentType,description:i.description,amount:i.amount,
  chargeCustomer:!!i.chargeCustomer,status:i.status,repairCost:i.repairCost,repairDescription:i.repairDescription,repairStatus:i.repairStatus,repairCompletedAt:i.repairCompletedAt,
  photoAvailable:!!i.photoName,customerName:i.customerName,occurredAt:i.incidentDate||i.createdAt,createdAt:i.createdAt
 }));
 const maintenance=db.prepare(`SELECT id,maintenance_type maintenanceType,description,due_date dueDate,end_date endDate,odometer_km odometerKm,completed_odometer_km completedOdometerKm,cost,status,completed_at completedAt,created_at createdAt
  FROM vehicle_maintenance WHERE tenant_id=? AND car_id=? ORDER BY COALESCE(completed_at,due_date) DESC,id DESC`).all(req.tenant.tenantId,carId).map(m=>({
  ...m,type:"maintenance",occurredAt:m.completedAt||m.dueDate
 }));
 const expenses=db.prepare(`SELECT id,category,expense_date expenseDate,amount,description,created_at createdAt
  FROM vehicle_expenses WHERE tenant_id=? AND car_id=? ORDER BY expense_date DESC,id DESC`).all(req.tenant.tenantId,carId).map(e=>({
  ...e,type:"expense",occurredAt:e.expenseDate
 }));
 const history=[...events,...incidents,...maintenance,...expenses].sort((a,b)=>String(b.occurredAt).localeCompare(String(a.occurredAt))||Number(b.id)-Number(a.id));
 const latestEvent=db.prepare("SELECT id,COALESCE((SELECT c.odometer_km FROM vehicle_event_odometer_corrections c WHERE c.tenant_id=vehicle_events.tenant_id AND c.vehicle_event_id=vehicle_events.id ORDER BY c.id DESC LIMIT 1),odometer_km) odometerKm FROM vehicle_events WHERE tenant_id=? AND car_id=? ORDER BY id DESC LIMIT 1").get(req.tenant.tenantId,carId);
 const currentOdometer=latestEvent?.odometerKm??null,latestOdometerEventId=latestEvent?.id??null;
 res.setHeader("Cache-Control","private, no-store");
 res.json({car:{...car,active:!!car.active},currentOdometer,latestOdometerEventId,counts:{inspections:events.length,incidents:incidents.length,maintenance:maintenance.length,expenses:expenses.length},history});
});
app.post("/api/admin/vehicle-events/:eventId/odometer-corrections",auth,operationsAccess,(req,res)=>{
 const eventId=Number(req.params.eventId),p=z.object({odometerKm:z.number().int().min(0).max(10000000),reason:z.string().trim().min(5).max(500)}).safeParse(req.body);
 if(!Number.isSafeInteger(eventId)||eventId<1||!p.success)return res.status(400).json({error:"Укажите корректный пробег и причину исправления (от 5 до 500 символов)"});
 const event=db.prepare("SELECT id,tenant_id tenantId,car_id carId,odometer_km odometerKm FROM vehicle_events WHERE id=? AND tenant_id=?").get(eventId,req.tenant.tenantId);
 if(!event)return res.status(404).json({error:"Запись осмотра не найдена"});
 try{
  const result=db.transaction(()=>{
   const latest=db.prepare("SELECT id FROM vehicle_events WHERE tenant_id=? AND car_id=? ORDER BY id DESC LIMIT 1").get(req.tenant.tenantId,event.carId);
   if(!latest||latest.id!==event.id){const error=new Error("Исправлять можно только последнее показание пробега автомобиля");error.code="ODOMETER_NOT_LATEST";throw error;}
   const current=db.prepare("SELECT COALESCE((SELECT c.odometer_km FROM vehicle_event_odometer_corrections c WHERE c.tenant_id=e.tenant_id AND c.vehicle_event_id=e.id ORDER BY c.id DESC LIMIT 1),e.odometer_km) odometerKm FROM vehicle_events e WHERE e.id=? AND e.tenant_id=?").get(eventId,req.tenant.tenantId).odometerKm;
   const previous=db.prepare("SELECT COALESCE((SELECT c.odometer_km FROM vehicle_event_odometer_corrections c WHERE c.tenant_id=e.tenant_id AND c.vehicle_event_id=e.id ORDER BY c.id DESC LIMIT 1),e.odometer_km) odometerKm FROM vehicle_events e WHERE e.tenant_id=? AND e.car_id=? AND e.id<? ORDER BY e.id DESC LIMIT 1").get(req.tenant.tenantId,event.carId,eventId);
   if(previous&&p.data.odometerKm<previous.odometerKm){const error=new Error("Исправленный пробег не может быть меньше предыдущего показания автомобиля");error.code="ODOMETER_BELOW_PREVIOUS";error.currentOdometerKm=previous.odometerKm;throw error;}
   if(p.data.odometerKm===current){const error=new Error("Новое значение совпадает с текущим");error.code="ODOMETER_UNCHANGED";throw error;}
   db.prepare("INSERT INTO vehicle_event_odometer_corrections(tenant_id,vehicle_event_id,odometer_km,reason,corrected_by) VALUES(?,?,?,?,?)").run(req.tenant.tenantId,eventId,p.data.odometerKm,p.data.reason,req.user.id);
   return {previousOdometerKm:current,odometerKm:p.data.odometerKm};
  })();
  writeAudit(req,"vehicle.odometer.corrected","vehicle_event",eventId,{previousOdometerKm:result.previousOdometerKm,odometerKm:result.odometerKm,reason:p.data.reason});
  res.json({ok:true,eventId,...result});
 }catch(error){
  if(error.code==="ODOMETER_NOT_LATEST"||error.code==="ODOMETER_BELOW_PREVIOUS"||error.code==="ODOMETER_UNCHANGED")return res.status(409).json({error:error.message,currentOdometerKm:error.currentOdometerKm});
  console.error("Odometer correction failed:",error.message);
  res.status(500).json({error:"Не удалось исправить пробег"});
 }
});
app.get("/api/admin/alerts",auth,admin,(req,res)=>{
 const today=businessToday(),tomorrow=shiftDate(today,1);
 const pendingBookings=db.prepare(`SELECT b.id,b.customer_name customerName,b.start_date startDate,b.end_date endDate,c.name carName,b.created_at createdAt
  FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id
  WHERE b.tenant_id=? AND b.status='confirmed' AND b.review_status='pending'
  ORDER BY b.created_at DESC LIMIT 30`).all(req.tenant.tenantId);
 const pendingDocuments=db.prepare(`SELECT d.id documentId,d.booking_id bookingId,d.document_type documentType,d.created_at createdAt,b.customer_name customerName,b.start_date startDate,c.name carName
  FROM documents d JOIN bookings b ON b.id=d.booking_id AND b.tenant_id=d.tenant_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id
  WHERE d.tenant_id=? AND b.tenant_id=? AND d.status='pending' AND b.status='confirmed'
  ORDER BY d.created_at DESC LIMIT 30`).all(req.tenant.tenantId,req.tenant.tenantId);
 const upcomingPickups=db.prepare(`SELECT b.id,b.customer_name customerName,b.start_date startDate,c.name carName
  FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id
  WHERE b.tenant_id=? AND b.status='confirmed' AND b.review_status='approved' AND b.start_date BETWEEN ? AND ?
   AND NOT EXISTS(SELECT 1 FROM vehicle_events e WHERE e.tenant_id=b.tenant_id AND e.booking_id=b.id AND e.event_type='handover')
  ORDER BY b.start_date,b.id LIMIT 30`).all(req.tenant.tenantId,today,tomorrow);
 const overdueReturns=db.prepare(`SELECT b.id,b.customer_name customerName,b.end_date endDate,c.name carName
  FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id
  WHERE b.tenant_id=? AND b.status='confirmed' AND b.review_status='approved' AND b.end_date<?
   AND NOT EXISTS(SELECT 1 FROM vehicle_events e WHERE e.tenant_id=b.tenant_id AND e.booking_id=b.id AND e.event_type='return')
  ORDER BY b.end_date,b.id LIMIT 30`).all(req.tenant.tenantId,today);
 const alerts=[
  ...overdueReturns.map(row=>({id:"overdue-"+row.id,type:"overdue_return",priority:"critical",title:"Просрочен возврат · бронь №"+row.id,body:row.carName+" · "+row.customerName+" · плановый возврат "+row.endDate,href:"/operations.html",bookingId:row.id})),
  ...pendingBookings.map(row=>({id:"booking-"+row.id,type:"new_booking",priority:"high",title:"Новая заявка №"+row.id,body:row.carName+" · "+row.customerName+" · "+row.startDate+" — "+row.endDate,href:"/admin.html?tab=bookings",bookingId:row.id,createdAt:row.createdAt})),
  ...pendingDocuments.map(row=>({id:"document-"+row.documentId,type:"document",priority:"high",title:"Новый документ · бронь №"+row.bookingId,body:(row.documentType==="passport"?"Паспорт":"Водительское удостоверение")+" · "+row.customerName+" · "+row.carName,href:"/admin.html?tab=documents&bookingId="+row.bookingId,bookingId:row.bookingId,createdAt:row.createdAt})),
  ...upcomingPickups.map(row=>({id:"pickup-"+row.id,type:"upcoming_pickup",priority:"normal",title:(row.startDate===today?"Выдача сегодня":"Выдача завтра")+" · бронь №"+row.id,body:row.carName+" · "+row.customerName+" · "+row.startDate,href:"/operations.html",bookingId:row.id}))
 ];
 const priority={critical:0,high:1,normal:2};
 alerts.sort((a,b)=>(priority[a.priority]-priority[b.priority])||String(b.createdAt||"").localeCompare(String(a.createdAt||"")));
 res.json({alerts:alerts.slice(0,60),generatedAt:new Date().toISOString(),businessDate:today});
});
app.get("/api/admin/operations",auth,operationsAccess,(req,res)=>{
 const rows=db.prepare(`SELECT b.id bookingId,b.start_date startDate,b.end_date endDate,b.status bookingStatus,b.review_status reviewStatus,b.customer_name customerName,c.name carName,c.id carId,
 (SELECT json_group_array(json_object('id',e.id,'type',e.event_type,'km',COALESCE((SELECT oc.odometer_km FROM vehicle_event_odometer_corrections oc WHERE oc.tenant_id=e.tenant_id AND oc.vehicle_event_id=e.id ORDER BY oc.id DESC LIMIT 1),e.odometer_km),'fuel',e.fuel_level,'notes',e.condition_notes,'signedBy',e.signed_by,'createdAt',e.created_at,'legacyPhoto',CASE WHEN e.photo_name IS NOT NULL THEN 1 ELSE 0 END,'hasSignature',CASE WHEN LENGTH(e.signature_data)>0 THEN 1 ELSE 0 END,'damageMarks',e.damage_marks_json,'inventory',e.inventory_json)) FROM vehicle_events e WHERE e.tenant_id=b.tenant_id AND e.booking_id=b.id) events,
 (SELECT COUNT(*) FROM penalties p WHERE p.tenant_id=b.tenant_id AND p.booking_id=b.id AND p.status='unpaid') unpaidPenalties
 FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE b.tenant_id=? ORDER BY b.created_at DESC LIMIT 200`).all(req.tenant.tenantId);
 res.json({operations:rows.map(x=>({...x,events:JSON.parse(x.events||'[]').map(e=>({...e,photos:db.prepare("SELECT id FROM vehicle_event_photos WHERE tenant_id=? AND vehicle_event_id=? ORDER BY id").all(req.tenant.tenantId,e.id),legacyPhoto:!!e.legacyPhoto}))}))});
});
app.get("/api/admin/vehicle-events/:eventId/photos/:photoId",auth,operationsAccess,(req,res)=>{
 const event=db.prepare("SELECT id,photo_name FROM vehicle_events WHERE id=? AND tenant_id=?").get(Number(req.params.eventId),req.tenant.tenantId);
 if(!event)return res.status(404).json({error:"Фото осмотра не найдено"});
 let storedName,mimeType;
 if(req.params.photoId==="legacy"&&event.photo_name){storedName=event.photo_name;mimeType=path.extname(storedName).toLowerCase()===".png"?"image/png":"image/jpeg";}
 else{const photo=db.prepare("SELECT stored_name storedName,mime_type mimeType FROM vehicle_event_photos WHERE id=? AND tenant_id=? AND vehicle_event_id=?").get(Number(req.params.photoId),req.tenant.tenantId,event.id);if(!photo)return res.status(404).json({error:"Фото осмотра не найдено"});storedName=photo.storedName;mimeType=photo.mimeType;}
 const file=privateFilePath(storedName);if(!file||!fs.existsSync(file))return res.status(404).json({error:"Файл фотографии не найден"});
 res.type(mimeType);res.setHeader("Content-Disposition",'inline; filename="topavto-inspection-photo"');res.setHeader("Cache-Control","private, no-store");res.setHeader("X-Content-Type-Options","nosniff");res.sendFile(file);
});
app.get("/api/admin/bookings/:id/inspection-act/:eventType",auth,operationsAccess,(req,res)=>{
 const id=Number(req.params.id),type=req.params.eventType;
 if(!Number.isSafeInteger(id)||id<1||!["handover","return"].includes(type))return res.status(400).json({error:"Некорректный акт осмотра"});
 const row=db.prepare(`SELECT e.*,COALESCE((SELECT oc.odometer_km FROM vehicle_event_odometer_corrections oc WHERE oc.tenant_id=e.tenant_id AND oc.vehicle_event_id=e.id ORDER BY oc.id DESC LIMIT 1),e.odometer_km) effective_odometer_km,b.customer_name customerName,b.customer_phone customerPhone,b.start_date startDate,b.end_date endDate,b.days,b.total_price totalPrice,c.name carName,c.year carYear
  FROM vehicle_events e JOIN bookings b ON b.id=e.booking_id AND b.tenant_id=e.tenant_id JOIN cars c ON c.id=e.car_id AND c.tenant_id=e.tenant_id WHERE e.tenant_id=? AND e.booking_id=? AND e.event_type=?`).get(req.tenant.tenantId,id,type);
 if(!row)return res.status(404).json({error:"Акт осмотра не найден"});
 const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
 const marks=JSON.parse(row.damage_marks_json||"[]");
 const kinds={scratch:"Царапина",dent:"Вмятина",chip:"Скол",crack:"Трещина"};
 const svgMarks=marks.map((m,i)=>`<g><circle cx="${m.x*0.3}" cy="${m.y*0.5}" r="11" fill="#b51f3b" stroke="#fff" stroke-width="2"/><text x="${m.x*0.3}" y="${m.y*0.5+4}" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">${i+1}</text></g>`).join("");
 const photos=db.prepare("SELECT id FROM vehicle_event_photos WHERE tenant_id=? AND vehicle_event_id=? ORDER BY id").all(req.tenant.tenantId,row.id);
 const photoHtml=photos.map(p=>`<img src="/api/admin/vehicle-events/${row.id}/photos/${p.id}" alt="Фото осмотра">`).join("");
 const signature=row.signature_data?`<img class="inspection-act-signature" src="${esc(row.signature_data)}" alt="Подпись клиента">`:"<span>Подпись не сохранена в старой записи</span>";
 const typeLabel=type==="handover"?"Акт приёма-передачи автомобиля (выдача)":"Акт возврата автомобиля";
 const markList=marks.length?marks.map((m,i)=>`<li>№${i+1} — ${kinds[m.kind]||"Повреждение"} (координаты на схеме: ${m.x}, ${m.y})</li>`).join(""):"<li>Отметки повреждений на схеме отсутствуют</li>";
 res.setHeader("Cache-Control","private, no-store");
 res.type("html").send(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${typeLabel} №${id}</title><link rel="stylesheet" href="/css/contract.css"></head><body><main>
 <h1>${typeLabel}</h1><p>Бронирование №${id} · TopAvto · Сформировано ${esc(row.created_at)}</p>
 <table><tr><th>Клиент</th><td>${esc(row.customerName)}</td></tr><tr><th>Телефон</th><td>${esc(row.customerPhone)}</td></tr><tr><th>Автомобиль</th><td>${esc(row.carName)} ${esc(row.carYear)}</td></tr><tr><th>Период аренды</th><td>${esc(row.startDate)} — ${esc(row.endDate)} (${row.days} дн.)</td></tr><tr><th>Стоимость бронирования</th><td>${Number(row.totalPrice).toLocaleString("ru-RU")} ₽</td></tr><tr><th>Пробег</th><td>${Number(row.effective_odometer_km).toLocaleString("ru-RU")} км</td></tr><tr><th>Уровень топлива</th><td>${row.fuel_level}%</td></tr><tr><th>Осмотр</th><td>${type==="handover"?"Перед выдачей":"При возврате"}</td></tr></table>
 <h2>Состояние автомобиля</h2><p>${esc(row.condition_notes)||"Без дополнительных замечаний"}</p>
 <div class="inspection-act-grid"><section><h3>Схема повреждений</h3><svg class="inspection-act-damage-map" viewBox="0 0 300 500" role="img" aria-label="Схема автомобиля с отмеченными повреждениями"><path d="M92 18 Q150 0 208 18 L230 65 L250 135 L258 365 L230 435 L208 482 Q150 500 92 482 L70 435 L42 365 L50 135 L70 65 Z" fill="#f3f5f8" stroke="#344054" stroke-width="4"/><path d="M82 112 Q150 90 218 112 L220 190 Q150 205 80 190 Z M80 310 Q150 295 220 310 L218 390 Q150 410 82 390 Z" fill="#dbe4ef" stroke="#667085" stroke-width="2"/><path d="M62 205 L238 205 M62 295 L238 295" stroke="#98a2b3" stroke-width="2"/>${svgMarks}</svg><ul>${markList}</ul></section><section><h3>Подпись клиента</h3><p>ФИО: ${esc(row.signed_by)}</p>${signature}<p class="inspection-act-muted">Сотрудник, оформивший осмотр: ${esc(req.user.name||"TopAvto")}</p></section></div>
 <h2>Фотографии осмотра</h2><div class="inspection-act-photos">${photoHtml||"<p>Фотографии не приложены</p>"}</div>
 <p class="inspection-act-muted">Документ сформирован из данных системы TopAvto. Он фиксирует состояние автомобиля и подтверждение клиента; сам по себе не является квалифицированной электронной подписью и не заменяет проверку условий договора.</p>
 <div class="contract-actions"><button id="printContract" type="button">Печать / сохранить PDF</button><p class="print-hint">На iPhone: нажмите «Печать», откройте предпросмотр двумя пальцами, затем «Поделиться» → «Сохранить в Файлы».</p></div>
 </main><script src="/js/print.js"></script></body></html>`);
});
app.get("/api/admin/bookings/:id/inspection-comparison",auth,operationsAccess,(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Некорректный номер бронирования"});
 const booking=db.prepare(`SELECT b.id,b.customer_name customerName,b.customer_phone customerPhone,b.start_date startDate,b.end_date endDate,b.days,b.total_price totalPrice,b.status bookingStatus,c.id carId,c.name carName,c.year carYear,c.class carClass
  FROM bookings b JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE b.id=? AND b.tenant_id=?`).get(id,req.tenant.tenantId);
 if(!booking)return res.status(404).json({error:"Бронирование не найдено"});
 const events=db.prepare("SELECT e.*,COALESCE((SELECT oc.odometer_km FROM vehicle_event_odometer_corrections oc WHERE oc.tenant_id=e.tenant_id AND oc.vehicle_event_id=e.id ORDER BY oc.id DESC LIMIT 1),e.odometer_km) effective_odometer_km FROM vehicle_events e WHERE e.tenant_id=? AND e.booking_id=? ORDER BY CASE event_type WHEN 'handover' THEN 0 ELSE 1 END,id").all(req.tenant.tenantId,id);
 const handover=events.find(event=>event.event_type==="handover"),returned=events.find(event=>event.event_type==="return");
 if(!handover||!returned)return res.status(409).json({error:"Для подробного сравнения нужны оба осмотра: выдача и возврат"});
 const esc=value=>String(value??"").replace(/[&<>"']/g,char=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]));
 const labels={second_key:"Второй комплект ключей",spare_wheel:"Запасное колесо",jack:"Домкрат",tools:"Набор инструментов",triangle:"Знак аварийной остановки",first_aid:"Аптечка",extinguisher:"Огнетушитель",mats:"Коврики",documents:"Комплект документов"};
 const statusLabels={present:"Есть",missing:"Нет",not_applicable:"Не предусмотрено",not_checked:"Не проверено"};
 const statusOf=item=>item.status||(typeof item.present==="boolean"?(item.present?"present":"missing"):"not_checked");
 const parseArray=value=>{try{const parsed=JSON.parse(value||"[]");return Array.isArray(parsed)?parsed:[]}catch{return []}};
 const inventoryFor=event=>new Map(parseArray(event.inventory_json).map(item=>[item.key,statusOf(item)]));
 const before=inventoryFor(handover),after=inventoryFor(returned);
 const inventoryRows=Object.entries(labels).map(([key,label])=>({key,label,before:before.get(key)||"not_checked",after:after.get(key)||"not_checked"}));
 const missing=inventoryRows.filter(item=>item.before==="present"&&item.after==="missing");
 const unverified=inventoryRows.filter(item=>item.before==="not_checked"||item.after==="not_checked");
 const kmDelta=returned.odometer_km-handover.odometer_km,fuelDelta=returned.fuel_level-handover.fuel_level;
 const handoverMarks=parseArray(handover.damage_marks_json),returnMarks=parseArray(returned.damage_marks_json);
 const damageKinds={scratch:"Царапина",dent:"Вмятина",chip:"Скол",crack:"Трещина"};
 const renderDamage=marks=>{
  const svgMarks=marks.map((mark,index)=>'<g><circle cx="'+(Number(mark.x)*0.3)+'" cy="'+(Number(mark.y)*0.5)+'" r="11" fill="#b51f3b" stroke="#fff" stroke-width="2"/><text x="'+(Number(mark.x)*0.3)+'" y="'+(Number(mark.y)*0.5+4)+'" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">'+(index+1)+'</text></g>').join("");
  const list=marks.length?marks.map((mark,index)=>'<li>№'+(index+1)+' — '+esc(damageKinds[mark.kind]||"Повреждение")+'</li>').join(""):"<li>Отметки повреждений отсутствуют</li>";
  return '<svg class="inspection-act-damage-map" viewBox="0 0 300 500" role="img" aria-label="Схема автомобиля с отметками повреждений"><path d="M92 18 Q150 0 208 18 L230 65 L250 135 L258 365 L230 435 L208 482 Q150 500 92 482 L70 435 L42 365 L50 135 L70 65 Z" fill="#f3f5f8" stroke="#344054" stroke-width="4"/><path d="M82 112 Q150 90 218 112 L220 190 Q150 205 80 190 Z M80 310 Q150 295 220 310 L218 390 Q150 410 82 390 Z" fill="#dbe4ef" stroke="#667085" stroke-width="2"/><path d="M62 205 L238 205 M62 295 L238 295" stroke="#98a2b3" stroke-width="2"/>'+svgMarks+'</svg><ul>'+list+'</ul>';
 };
 const renderPhotos=event=>{
  const photos=db.prepare("SELECT id,original_name originalName FROM vehicle_event_photos WHERE tenant_id=? AND vehicle_event_id=? ORDER BY id").all(req.tenant.tenantId,event.id);
  const items=photos.length?photos.map(photo=>({url:"/api/admin/vehicle-events/"+event.id+"/photos/"+photo.id,name:photo.originalName})):event.photo_name?[{url:"/api/admin/vehicle-events/"+event.id+"/photos/legacy",name:"Фото осмотра"}]:[];
  return items.length?'<div class="inspection-act-photos">'+items.map(photo=>'<figure><a href="'+photo.url+'" target="_blank" rel="noopener"><img src="'+photo.url+'" alt="Фото осмотра автомобиля"></a><figcaption>'+esc(photo.name)+'</figcaption></figure>').join("")+'</div>':"<p>Фотографии не приложены</p>";
 };
 const renderEvent=(event,title)=>'<section class="comparison-event"><h2>'+title+'</h2><p class="inspection-act-muted">Дата фиксации: '+esc(event.created_at)+'</p><table><tr><td>Пробег</td><td>'+Number(event.effective_odometer_km).toLocaleString("ru-RU")+' км</td></tr><tr><td>Топливо</td><td>'+event.fuel_level+'%</td></tr><tr><td>Клиент подтвердил осмотр</td><td>'+esc(event.signed_by)+'</td></tr><tr><td>Замечания</td><td>'+esc(event.condition_notes||"Без дополнительных замечаний")+'</td></tr></table><h3>Схема повреждений ('+parseArray(event.damage_marks_json).length+')</h3>'+renderDamage(parseArray(event.damage_marks_json))+'<h3>Фотографии</h3>'+renderPhotos(event)+'</section>';
 const inventoryTable='<div class="comparison-table-wrap"><table><thead><tr><th>Предмет</th><th>При выдаче</th><th>При возврате</th></tr></thead><tbody>'+inventoryRows.map(item=>'<tr><td>'+item.label+'</td><td>'+statusLabels[item.before]+'</td><td>'+statusLabels[item.after]+'</td></tr>').join("")+'</tbody></table></div>';
 const inventoryWarning=missing.length?'<p class="danger">Отсутствуют при возврате: '+missing.map(item=>esc(item.label)).join(", ")+'</p>':unverified.length?'<p class="inspection-act-muted">Есть непроверенные позиции: '+unverified.map(item=>esc(item.label)).join(", ")+'</p>':'<p class="inspection-act-muted">По проверенной комплектности пропаж не выявлено.</p>';
 res.setHeader("Cache-Control","private, no-store");
 res.setHeader("Pragma","no-cache");
 res.setHeader("X-Content-Type-Options","nosniff");
 res.type("html").send('<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Сравнение выдачи и возврата №'+id+'</title><link rel="stylesheet" href="/css/contract.css"></head><body><main><h1>Фотоотчёт выдачи и возврата</h1><p>Бронирование №'+id+' · TopAvto</p><table><tr><td>Клиент</td><td>'+esc(booking.customerName)+'</td></tr><tr><td>Телефон</td><td>'+esc(booking.customerPhone)+'</td></tr><tr><td>Автомобиль</td><td>'+esc(booking.carName)+' · '+esc(booking.carYear)+' · '+esc(booking.carClass)+'</td></tr><tr><td>Период аренды</td><td>'+esc(booking.startDate)+' — '+esc(booking.endDate)+' ('+booking.days+' дн.)</td></tr><tr><td>Стоимость</td><td>'+Number(booking.totalPrice).toLocaleString("ru-RU")+' ₽</td></tr></table><section class="comparison-summary"><h2>Сводка изменений</h2><p>Пробег: '+Number(handover.odometer_km).toLocaleString("ru-RU")+' → '+Number(returned.odometer_km).toLocaleString("ru-RU")+' км ('+(kmDelta>=0?"+":"")+kmDelta+' км)</p><p>Топливо: '+handover.fuel_level+'% → '+returned.fuel_level+'% ('+(fuelDelta>0?"+":"")+fuelDelta+' п.п.)</p><p>Отметки повреждений: '+handoverMarks.length+' → '+returnMarks.length+'</p>'+inventoryWarning+'</section><h2>Комплектность автомобиля</h2>'+inventoryTable+renderEvent(handover,"Осмотр при выдаче")+renderEvent(returned,"Осмотр при возврате")+'<p class="inspection-act-muted">Отчёт собран из данных и фотографий, загруженных сотрудником при осмотрах. Система не распознаёт повреждения автоматически: отметки на схеме и фото необходимо сверить визуально. Подписи в приложении не являются квалифицированной электронной подписью.</p><div class="contract-actions"><button id="printContract" type="button">Печать / сохранить PDF</button><p class="print-hint">На iPhone: нажмите «Печать», откройте предпросмотр двумя пальцами, затем «Поделиться» → «Сохранить в Файлы».</p></div></main><script src="/js/print.js"></script></body></html>');
});
app.post("/api/admin/bookings/:id/inspection",auth,operationsAccess,(req,res)=>upload.array("photos",8)(req,res,err=>{
 const files=req.files||[],cleanup=()=>files.forEach(file=>{try{fs.unlinkSync(file.path)}catch{}});
 if(err){cleanup();return res.status(400).json({error:err.message||"Не удалось загрузить фотографии"});}
 if(files.length>8||files.reduce((sum,file)=>sum+file.size,0)>32*1024*1024){cleanup();return res.status(400).json({error:"Можно приложить до 8 фотографий общим размером не более 32 МБ"});}
 if(files.some(file=>!validUploadSignature(file,{imagesOnly:true}))){cleanup();return res.status(400).json({error:"Каждая фотография должна быть настоящим файлом JPG или PNG"});}
 let damageMarksInput=[],inventoryInput=[];
 try{damageMarksInput=JSON.parse(req.body.damageMarks||"[]");inventoryInput=JSON.parse(req.body.inventory||"[]");}catch{cleanup();return res.status(400).json({error:"Некорректные отметки повреждений или комплектности"});}
 const p=z.object({
  eventType:z.enum(["handover","return"]),
  odometerKm:z.number().int().min(0),
  fuelLevel:z.number().int().min(0).max(100),
  conditionNotes:z.string().max(2000).optional().default(""),
  signedBy:z.string().trim().min(2).max(100),
  signatureText:z.string().trim().min(2).max(120),
  signatureData:z.string().min(100).max(200000).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/),
  damageMarks:z.array(z.object({x:z.number().int().min(0).max(1000),y:z.number().int().min(0).max(1000),kind:z.enum(["scratch","dent","chip","crack"])})).max(30).default([]),
  inventory:z.array(z.object({key:z.enum(["second_key","spare_wheel","jack","tools","triangle","first_aid","extinguisher","mats","documents"]),status:z.enum(["present","missing","not_applicable","not_checked"]).optional(),present:z.boolean().optional()}).refine(item=>item.status!==undefined||typeof item.present==="boolean")).max(9).default([])
 }).safeParse({...req.body,odometerKm:Number(req.body.odometerKm),fuelLevel:Number(req.body.fuelLevel),damageMarks:damageMarksInput,inventory:inventoryInput});
 if(!p.success){cleanup();return res.status(400).json({error:"Проверьте данные осмотра"});}
 if(p.data.signatureText!==p.data.signedBy){cleanup();return res.status(400).json({error:"Повторное ФИО должно полностью совпадать"});}
 const id=Number(req.params.id),b=db.prepare("SELECT * FROM bookings WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!b){cleanup();return res.status(404).json({error:"Бронирование не найдено"});}
 const existing=db.prepare("SELECT id FROM vehicle_events WHERE tenant_id=? AND booking_id=? AND event_type=?").get(req.tenant.tenantId,id,p.data.eventType);
 if(existing){cleanup();return res.status(409).json({error:"Этот этап осмотра уже зарегистрирован"});}
 const handover=db.prepare("SELECT id FROM vehicle_events WHERE tenant_id=? AND booking_id=? AND event_type='handover'").get(req.tenant.tenantId,id);
 if(p.data.eventType==="return"&&!handover){cleanup();return res.status(409).json({error:"Сначала зарегистрируйте выдачу автомобиля"});}
 if(p.data.eventType==="handover"&&b.status!=="confirmed"){cleanup();return res.status(409).json({error:"Выдавать можно только подтверждённое бронирование"});}
 if(p.data.eventType==="handover"&&requireApprovedDocuments(req.tenant.tenantId)){const missing=missingApprovedDocuments(id,req.tenant.tenantId);if(missing.length){cleanup();return res.status(409).json({error:"Выдача запрещена: паспорт и водительское удостоверение ещё не одобрены",missingDocuments:missing});}}
 try{
  const save=db.transaction(()=>{
   const previous=db.prepare("SELECT COALESCE((SELECT oc.odometer_km FROM vehicle_event_odometer_corrections oc WHERE oc.tenant_id=e.tenant_id AND oc.vehicle_event_id=e.id ORDER BY oc.id DESC LIMIT 1),e.odometer_km) odometer_km FROM vehicle_events e WHERE e.tenant_id=? AND e.car_id=? ORDER BY e.id DESC LIMIT 1").get(req.tenant.tenantId,b.car_id);
   if(previous&&p.data.odometerKm<previous.odometer_km){const error=new Error("Пробег не может быть меньше последнего зафиксированного показания по этому автомобилю");error.code="ODOMETER_REGRESSION";error.currentOdometerKm=previous.odometer_km;throw error;}
   const normalizedInventory=p.data.inventory.map(item=>({key:item.key,status:item.status??(item.present?"present":"missing")}));
   const inserted=db.prepare(`INSERT INTO vehicle_events(tenant_id,booking_id,car_id,event_type,odometer_km,fuel_level,condition_notes,photo_name,signed_by,signature_text,signature_data,damage_marks_json,inventory_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(req.tenant.tenantId,id,b.car_id,p.data.eventType,p.data.odometerKm,p.data.fuelLevel,p.data.conditionNotes,files[0]?.filename||null,p.data.signedBy,p.data.signatureText,p.data.signatureData,JSON.stringify(p.data.damageMarks),JSON.stringify(normalizedInventory));
   const eventId=Number(inserted.lastInsertRowid),addPhoto=db.prepare("INSERT INTO vehicle_event_photos(tenant_id,vehicle_event_id,original_name,stored_name,mime_type) VALUES(?,?,?,?,?)");
   for(const file of files)addPhoto.run(req.tenant.tenantId,eventId,path.basename(file.originalname).slice(0,180)||"photo",file.filename,file.mimetype);
   return eventId;
  });
  const eventId=save();
  writeAudit(req,"vehicle.inspection","booking",id,{eventType:p.data.eventType,odometerKm:p.data.odometerKm,fuelLevel:p.data.fuelLevel,photoCount:files.length});
  if(p.data.eventType==="return")db.prepare("UPDATE bookings SET status='completed' WHERE id=? AND tenant_id=? AND status='confirmed'").run(id,req.tenant.tenantId);
  notify(b.user_id,p.data.eventType==="handover"?"Автомобиль выдан":"Автомобиль возвращён",`Менеджер зарегистрировал ${p.data.eventType==="handover"?"выдачу":"возврат"} автомобиля по бронированию №${id}.`,req.tenant.tenantId);
  notifyAdmin((p.data.eventType==="handover"?"Выдан автомобиль":"Возвращён автомобиль")+" по бронированию №"+id+".",req.tenant.tenantId);
  res.status(201).json({ok:true,eventId,photoCount:files.length});
 }catch(error){cleanup();if(error.code==="ODOMETER_REGRESSION")return res.status(409).json({error:error.message,currentOdometerKm:error.currentOdometerKm});console.error("Vehicle inspection save failed:",error.message);return res.status(500).json({error:"Не удалось сохранить осмотр"});}
}));
app.get("/api/admin/incidents",auth,operationsAccess,(req,res)=>{
 const incidents=db.prepare(`SELECT i.id,i.booking_id bookingId,i.car_id carId,c.name carName,b.customer_name customerName,b.start_date startDate,b.end_date endDate,i.incident_type incidentType,i.description,i.amount,i.incident_date incidentDate,i.fine_reference fineReference,i.repair_cost repairCost,i.repair_actual_cost repairActualCost,i.repair_description repairDescription,i.repair_status repairStatus,i.repair_completed_at repairCompletedAt,i.charge_customer chargeCustomer,i.status,i.penalty_id penaltyId,i.photo_stored_name photoStoredName,u.name reportedBy,i.created_at createdAt FROM vehicle_incidents i JOIN bookings b ON b.id=i.booking_id AND b.tenant_id=i.tenant_id JOIN cars c ON c.id=i.car_id AND c.tenant_id=i.tenant_id LEFT JOIN users u ON u.id=i.reported_by WHERE i.tenant_id=? ORDER BY i.id DESC LIMIT 300`).all(req.tenant.tenantId).map(x=>({...x,chargeCustomer:!!x.chargeCustomer,photoAvailable:!!x.photoStoredName,photoStoredName:undefined}));
 res.json({incidents});
});
app.post("/api/admin/bookings/:id/incidents",auth,operationsAccess,(req,res)=>upload.single("photo")(req,res,err=>{
 if(err)return res.status(400).json({error:err.message||"Не удалось загрузить фото"});
 if(rejectInvalidUpload(req,res,{imagesOnly:true}))return;
 const chargeCustomer=req.body.chargeCustomer==="true"||req.body.chargeCustomer==="1";
 const currentRole=req.tenant?.tenantRole;
 if(chargeCustomer&&!["admin","owner","manager"].includes(currentRole)){if(req.file)fs.unlinkSync(req.file.path);return res.status(403).json({error:"Только менеджер может начислить платёж клиенту"});}
 const p=z.object({
  incidentType:z.enum(["damage","accident","traffic_fine","fuel","other"]),
  description:z.string().trim().min(3).max(1000),
  amount:z.number().int().min(0).max(1000000),
  incidentDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  fineReference:z.string().trim().max(100),
  repairCost:z.number().int().min(0).max(10000000),
  repairDescription:z.string().trim().max(500),
  chargeCustomer:z.boolean()
 }).safeParse({...req.body,amount:Number(req.body.amount||0),incidentDate:String(req.body.incidentDate||new Date().toISOString().slice(0,10)),fineReference:String(req.body.fineReference||""),repairCost:Number(req.body.repairCost||0),repairDescription:String(req.body.repairDescription||""),chargeCustomer});
 if(!p.success||!isDateOnly(p.data.incidentDate)||(chargeCustomer&&p.data.amount<=0)||(p.data.repairCost>0&&!p.data.repairDescription.trim())){if(req.file)fs.unlinkSync(req.file.path);return res.status(400).json({error:"Проверьте тип, дату, описание, сумму начисления и данные ремонта"});}
 if(p.data.incidentType==="traffic_fine"&&!p.data.fineReference.trim()){if(req.file)fs.unlinkSync(req.file.path);return res.status(400).json({error:"Для штрафа ПДД укажите номер постановления"});}
 const bookingId=Number(req.params.id),booking=db.prepare("SELECT id,user_id userId,car_id carId FROM bookings WHERE id=? AND tenant_id=?").get(bookingId,req.tenant.tenantId);
 if(!booking){if(req.file)fs.unlinkSync(req.file.path);return res.status(404).json({error:"Бронирование не найдено"});}
 try{
  const result=db.transaction(()=>{
   const incident=db.prepare("INSERT INTO vehicle_incidents(tenant_id,booking_id,car_id,incident_type,description,amount,incident_date,fine_reference,repair_cost,repair_description,charge_customer,status,photo_stored_name,photo_original_name,reported_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(req.tenant.tenantId,bookingId,booking.carId,p.data.incidentType,p.data.description,p.data.amount,p.data.incidentDate,p.data.fineReference,p.data.repairCost,p.data.repairDescription,chargeCustomer?1:0,chargeCustomer?"charged":"reported",req.file?.filename||null,req.file?.originalname||null,req.user.id);
   const incidentId=Number(incident.lastInsertRowid);let penaltyId=null;
   if(chargeCustomer){
    const reason=("Инцидент ("+p.data.incidentType+"): "+p.data.description).slice(0,300);
    const penalty=db.prepare("INSERT INTO penalties(tenant_id,booking_id,reason,amount) VALUES(?,?,?,?)").run(req.tenant.tenantId,bookingId,reason,p.data.amount);
    penaltyId=Number(penalty.lastInsertRowid);
    db.prepare("UPDATE vehicle_incidents SET penalty_id=? WHERE id=? AND tenant_id=?").run(penaltyId,incidentId,req.tenant.tenantId);
   }
   // repair_cost is an estimate; actual expense is posted only when the repair is completed.
   return {incidentId,penaltyId,repairExpenseId:null};
  })();
  if(result.penaltyId)notify(booking.userId,"Дополнительный платёж",`По бронированию №${bookingId} добавлено начисление за инцидент. Сумма: ${p.data.amount} ₽.`,req.tenant.tenantId);
  notifyAdmin("Зафиксирован инцидент по бронированию №"+bookingId+". Тип: "+p.data.incidentType+".",req.tenant.tenantId);
  writeAudit(req,"incident.create","vehicle_incident",result.incidentId,{bookingId,carId:booking.carId,incidentType:p.data.incidentType,incidentDate:p.data.incidentDate,amount:p.data.amount,repairCost:p.data.repairCost,chargeCustomer,photoAttached:!!req.file,penaltyId:result.penaltyId,repairExpenseId:result.repairExpenseId});
  res.status(201).json(result);
 }catch(error){
  if(req.file)try{fs.unlinkSync(req.file.path)}catch{}
  console.error("Incident creation failed:",error.message);
  res.status(500).json({error:"Не удалось сохранить инцидент"});
 }
}));
app.get("/api/admin/incidents/:id/photo",auth,operationsAccess,(req,res)=>{
 const incident=db.prepare("SELECT photo_stored_name photoName FROM vehicle_incidents WHERE id=? AND tenant_id=?").get(Number(req.params.id),req.tenant.tenantId);
 if(!incident?.photoName)return res.status(404).json({error:"Фото не найдено"});
 const file=privateFilePath(incident.photoName);
 if(!file||!fs.existsSync(file))return res.status(404).json({error:"Файл не найден"});
 res.setHeader("Cache-Control","private, no-store");res.setHeader("X-Content-Type-Options","nosniff");res.type(path.extname(file).toLowerCase()===".png"?"png":"jpeg");res.sendFile(file);
});
app.patch("/api/admin/incidents/:id/repair-status",auth,operationsAccess,(req,res)=>{
 const p=z.object({
  status:z.enum(["not_assessed","planned","in_progress","completed","not_required"]),
  repairDescription:z.string().trim().max(500).optional(),
  actualRepairCost:z.number().int().min(0).max(10000000).optional(),
  blocksBooking:z.boolean().optional().default(false),
  blockStartDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  blockEndDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
 }).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Недопустимый статус или период ремонта"});
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Некорректный номер инцидента"});
 const incident=db.prepare("SELECT id,car_id carId,description,repair_description repairDescription,repair_maintenance_id maintenanceId,repair_expense_id repairExpenseId FROM vehicle_incidents WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!incident)return res.status(404).json({error:"Инцидент не найден"});
 const description=p.data.repairDescription??incident.repairDescription;
 if(p.data.status==="completed"&&!description.trim())return res.status(400).json({error:"Перед завершением ремонта укажите выполненные работы"});
 if(p.data.status==="completed"&&!Object.prototype.hasOwnProperty.call(req.body||{},"actualRepairCost"))return res.status(400).json({error:"Укажите фактическую стоимость завершённого ремонта"});
 const shouldBlock=p.data.blocksBooking;
 if(shouldBlock&&(!["planned","in_progress"].includes(p.data.status)||!p.data.blockStartDate||!p.data.blockEndDate||!isDateOnly(p.data.blockStartDate)||!isDateOnly(p.data.blockEndDate)||p.data.blockEndDate<=p.data.blockStartDate))
  return res.status(400).json({error:"Для блокировки автомобиля укажите корректный период ремонта"});
 if(shouldBlock){
  const overlap=db.prepare("SELECT id FROM bookings WHERE tenant_id=? AND car_id=? AND status='confirmed' AND start_date<? AND end_date>? LIMIT 1").get(req.tenant.tenantId,incident.carId,p.data.blockEndDate,p.data.blockStartDate);
  if(overlap)return res.status(409).json({error:"Нельзя запланировать ремонт: период пересекается с подтверждённой бронью"});
 }
 const completed=p.data.status==="completed",completedAt=completed?new Date().toISOString():null,actualRepairCost=completed?p.data.actualRepairCost:undefined;
 const result=db.transaction(()=>{
  let maintenanceId=incident.maintenanceId,repairExpenseId=incident.repairExpenseId;
  if(shouldBlock){
   const maintenanceDescription=("Ремонт по инциденту #"+id+": "+(description||incident.description)).slice(0,500);
   const blockUntilCompleted=p.data.status==="in_progress"?1:0;
   if(maintenanceId){
    db.prepare("UPDATE vehicle_maintenance SET maintenance_type='Ремонт по инциденту',description=?,due_date=?,end_date=?,blocks_booking=1,block_until_completed=?,status='planned',completed_at=NULL WHERE id=? AND tenant_id=?")
     .run(maintenanceDescription,p.data.blockStartDate,p.data.blockEndDate,blockUntilCompleted,maintenanceId,req.tenant.tenantId);
   }else{
    const inserted=db.prepare("INSERT INTO vehicle_maintenance(tenant_id,car_id,maintenance_type,description,due_date,end_date,blocks_booking,block_until_completed,status) VALUES(?,?,'Ремонт по инциденту',?,?,?,1,?,'planned')")
     .run(req.tenant.tenantId,incident.carId,maintenanceDescription,p.data.blockStartDate,p.data.blockEndDate,blockUntilCompleted);
    maintenanceId=Number(inserted.lastInsertRowid);
    db.prepare("UPDATE vehicle_incidents SET repair_maintenance_id=? WHERE id=? AND tenant_id=?").run(maintenanceId,id,req.tenant.tenantId);
   }
  }else if(maintenanceId&&completed){
   db.prepare("UPDATE vehicle_maintenance SET status='completed',block_until_completed=0,completed_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=?").run(maintenanceId,req.tenant.tenantId);
  }else if(maintenanceId&&p.data.status==="not_required"){
   db.prepare("UPDATE vehicle_maintenance SET status='cancelled',block_until_completed=0,completed_at=NULL WHERE id=? AND tenant_id=?").run(maintenanceId,req.tenant.tenantId);
  }else if(maintenanceId&&["planned","in_progress","not_assessed"].includes(p.data.status)){
   db.prepare("UPDATE vehicle_maintenance SET status='cancelled',completed_at=NULL WHERE id=? AND tenant_id=?").run(maintenanceId,req.tenant.tenantId);
  }
  if(completed&&actualRepairCost>0){
   const expenseDescription=("Фактический ремонт по инциденту #"+id+": "+description).slice(0,500);
   if(repairExpenseId){
    db.prepare("UPDATE vehicle_expenses SET expense_date=?,amount=?,description=? WHERE id=? AND car_id=? AND tenant_id=?").run(completedAt.slice(0,10),actualRepairCost,expenseDescription,repairExpenseId,incident.carId,req.tenant.tenantId);
   }else{
    const expense=db.prepare("INSERT INTO vehicle_expenses(tenant_id,car_id,category,expense_date,amount,description,created_by) VALUES(?,?,'other',?,?,?,?)").run(req.tenant.tenantId,incident.carId,completedAt.slice(0,10),actualRepairCost,expenseDescription,req.user.id);
    repairExpenseId=Number(expense.lastInsertRowid);
   }
  }
  db.prepare("UPDATE vehicle_incidents SET repair_status=?,repair_description=?,repair_actual_cost=CASE WHEN ? THEN ? ELSE repair_actual_cost END,repair_expense_id=?,repair_completed_at=?,repair_completed_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=?")
   .run(p.data.status,description,completed?1:0,completed?actualRepairCost:0,repairExpenseId,completedAt,completed?req.user.id:null,id,req.tenant.tenantId);
  return {maintenanceId,repairExpenseId};
 })();
 writeAudit(req,"incident.repair_status.update","vehicle_incident",id,{repairStatus:p.data.status,descriptionUpdated:typeof p.data.repairDescription==="string",blocksBooking:shouldBlock,maintenanceId:result.maintenanceId,blockStartDate:p.data.blockStartDate||null,blockEndDate:p.data.blockEndDate||null,actualRepairCost:completed?actualRepairCost:undefined,repairExpenseId:result.repairExpenseId});
 res.json({ok:true,repairStatus:p.data.status,repairCompletedAt:completedAt,maintenanceId:result.maintenanceId,blocksBooking:shouldBlock,actualRepairCost:completed?actualRepairCost:undefined,repairExpenseId:result.repairExpenseId});
});
app.patch("/api/admin/incidents/:id/status",auth,financeAccess,(req,res)=>{
 const p=z.object({status:z.enum(["resolved","waived"])}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Недопустимый статус инцидента"});
 const id=Number(req.params.id),incident=db.prepare("SELECT id,penalty_id penaltyId FROM vehicle_incidents WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!incident)return res.status(404).json({error:"Инцидент не найден"});
 if(p.data.status==="waived"&&incident.penaltyId)db.prepare("UPDATE penalties SET status='waived',updated_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=?").run(incident.penaltyId,req.tenant.tenantId);
 db.prepare("UPDATE vehicle_incidents SET status=?,resolved_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=?").run(p.data.status,req.user.id,id,req.tenant.tenantId);
 writeAudit(req,"incident.status.update","vehicle_incident",id,{status:p.data.status,penaltyId:incident.penaltyId});
 res.json({ok:true,status:p.data.status});
});
app.get("/api/admin/inspections/:id/photo",auth,operationsAccess,(req,res)=>{
 const e=db.prepare("SELECT photo_name FROM vehicle_events WHERE id=? AND tenant_id=?").get(Number(req.params.id),req.tenant.tenantId);
 if(!e?.photo_name)return res.status(404).json({error:"Фото не найдено"});const f=privateFilePath(e.photo_name);
 if(!f||!fs.existsSync(f))return res.status(404).json({error:"Файл не найден"});res.setHeader("Cache-Control","private, no-store");res.setHeader("X-Content-Type-Options","nosniff");res.type(path.extname(f).toLowerCase()===".png"?"png":"jpeg");res.sendFile(f);
});
app.post("/api/admin/bookings/:id/penalties",auth,financeAccess,(req,res)=>{
 const p=z.object({reason:z.string().trim().min(3).max(300),amount:z.number().int().positive().max(1000000)}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Укажите причину и сумму штрафа"});const id=Number(req.params.id),b=db.prepare("SELECT user_id FROM bookings WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!b)return res.status(404).json({error:"Бронирование не найдено"});const r=db.prepare("INSERT INTO penalties(tenant_id,booking_id,reason,amount) VALUES(?,?,?,?)").run(req.tenant.tenantId,id,p.data.reason,p.data.amount);
 notify(b.user_id,"Дополнительный платёж",`По бронированию №${id} добавлено начисление: ${p.data.reason}. Сумма: ${p.data.amount}.`,req.tenant.tenantId);
 notifyAdmin("По бронированию №"+id+" добавлено дополнительное начисление "+p.data.amount+" ₽.",req.tenant.tenantId);const penaltyId=Number(r.lastInsertRowid);writeAudit(req,"penalty.create","penalty",penaltyId,{bookingId:id,amount:p.data.amount});res.status(201).json({id:penaltyId});
});
app.get("/api/admin/finance-summary",auth,financeAccess,(req,res)=>{
 const from=String(req.query.from||new Date(new Date().getFullYear(),new Date().getMonth(),1).toISOString().slice(0,10));
 const to=String(req.query.to||new Date().toISOString().slice(0,10));
 if(!isDateOnly(from)||!isDateOnly(to)||from>to)return res.status(400).json({error:"Укажите корректный период"});
 const payments=Number(db.prepare("SELECT COALESCE(SUM(amount),0) total FROM payments WHERE tenant_id=? AND status IN ('paid','refunded') AND date(COALESCE(paid_at,created_at)) BETWEEN ? AND ?").get(req.tenant.tenantId,from,to).total||0);
 const refunds=Number(db.prepare("SELECT COALESCE(SUM(amount),0) total FROM payment_refunds WHERE tenant_id=? AND status='processed' AND date(COALESCE(processed_at,updated_at,created_at)) BETWEEN ? AND ?").get(req.tenant.tenantId,from,to).total||0);
 const paidPenalties=Number(db.prepare("SELECT COALESCE(SUM(amount),0) total FROM penalties WHERE tenant_id=? AND status='paid' AND date(COALESCE(updated_at,created_at)) BETWEEN ? AND ?").get(req.tenant.tenantId,from,to).total||0);
 const unpaidPenalties=Number(db.prepare("SELECT COALESCE(SUM(amount),0) total FROM penalties WHERE tenant_id=? AND status='unpaid'").get(req.tenant.tenantId).total||0);
 const maintenance=Number(db.prepare("SELECT COALESCE(SUM(cost),0) total FROM vehicle_maintenance WHERE tenant_id=? AND status='completed' AND date(COALESCE(completed_at,due_date)) BETWEEN ? AND ?").get(req.tenant.tenantId,from,to).total||0);
 const expenses=Number(db.prepare("SELECT COALESCE(SUM(amount),0) total FROM vehicle_expenses WHERE tenant_id=? AND expense_date BETWEEN ? AND ?").get(req.tenant.tenantId,from,to).total||0);
 const deposits=db.prepare("SELECT COALESCE(SUM(CASE WHEN status='awaiting' THEN amount ELSE 0 END),0) awaiting,COALESCE(SUM(CASE WHEN status='held' THEN amount ELSE 0 END),0) held,COALESCE(SUM(CASE WHEN status='returned' THEN amount ELSE 0 END),0) returned,COALESCE(SUM(CASE WHEN status='retained' THEN amount ELSE 0 END),0) retained FROM booking_deposits WHERE tenant_id=?").get(req.tenant.tenantId);
 const netRevenue=payments-refunds+paidPenalties,totalExpenses=maintenance+expenses;
 res.json({from,to,payments,refunds,paidPenalties,unpaidPenalties,maintenanceExpenses:maintenance,otherExpenses:expenses,totalExpenses,netRevenue,operatingResult:netRevenue-totalExpenses,deposits});
});
app.get("/api/admin/deposits",auth,financeAccess,(req,res)=>{
 const deposits=db.prepare(`SELECT d.id,d.booking_id bookingId,d.user_id userId,d.amount,d.status,d.note,d.created_at createdAt,d.received_at receivedAt,d.resolved_at resolvedAt,b.customer_name customerName,b.customer_phone customerPhone,c.name carName,b.start_date startDate,b.end_date endDate FROM booking_deposits d JOIN bookings b ON b.id=d.booking_id AND b.tenant_id=d.tenant_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE d.tenant_id=? ORDER BY d.created_at DESC,d.id DESC LIMIT 500`).all(req.tenant.tenantId);
 res.json({deposits});
});
app.post("/api/admin/bookings/:id/deposit",auth,financeAccess,(req,res)=>{
 const p=z.object({amount:z.number().int().positive().max(10000000),note:z.string().trim().max(300).optional().default("")}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Укажите корректную сумму залога"});
 const bookingId=Number(req.params.id),booking=db.prepare("SELECT id,user_id userId,status,review_status reviewStatus FROM bookings WHERE id=? AND tenant_id=?").get(bookingId,req.tenant.tenantId);
 if(!booking)return res.status(404).json({error:"Бронирование не найдено"});
 if(booking.status!=="confirmed"||booking.reviewStatus!=="approved")return res.status(409).json({error:"Залог можно учитывать только после подтверждения бронирования"});
 try{
  const result=db.prepare("INSERT INTO booking_deposits(tenant_id,booking_id,user_id,amount,note,created_by) VALUES(?,?,?,?,?,?)").run(req.tenant.tenantId,bookingId,booking.userId,p.data.amount,p.data.note,req.user.id);
  const depositId=Number(result.lastInsertRowid);
  notify(booking.userId,"Залог по бронированию",`По бронированию №${bookingId} зафиксирован залог ${p.data.amount.toLocaleString("ru-RU")} ₽. Ожидается внесение.`,req.tenant.tenantId);
  writeAudit(req,"deposit.create","booking_deposit",depositId,{bookingId,amount:p.data.amount});
  res.status(201).json({id:depositId,status:"awaiting"});
 }catch(error){if(String(error.message||"").includes("UNIQUE"))return res.status(409).json({error:"Для этого бронирования залог уже создан"});throw error;}
});
app.patch("/api/admin/deposits/:id/status",auth,financeAccess,(req,res)=>{
 const p=z.object({status:z.enum(["held","returned","retained"]),note:z.string().trim().min(3).max(300).optional()}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Проверьте новый статус и комментарий"});
 const id=Number(req.params.id),deposit=db.prepare("SELECT * FROM booking_deposits WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!deposit)return res.status(404).json({error:"Залог не найден"});
 const allowed=deposit.status==="awaiting"&&p.data.status==="held"||deposit.status==="held"&&["returned","retained"].includes(p.data.status);
 if(!allowed)return res.status(409).json({error:"Недопустимый переход статуса залога"});
 if(["returned","retained"].includes(p.data.status)&&!p.data.note)return res.status(400).json({error:"Укажите комментарий о возврате или удержании залога"});
 db.prepare("UPDATE booking_deposits SET status=?,note=CASE WHEN ?<>'' THEN ? ELSE note END,received_at=CASE WHEN ?='held' THEN CURRENT_TIMESTAMP ELSE received_at END,resolved_at=CASE WHEN ? IN ('returned','retained') THEN CURRENT_TIMESTAMP ELSE resolved_at END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=?")
  .run(p.data.status,p.data.note||"",p.data.note||"",p.data.status,p.data.status,id,req.tenant.tenantId);
 const booking=db.prepare("SELECT user_id userId,booking_id bookingId FROM booking_deposits WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 const messages={held:"Залог по бронированию №"+booking.bookingId+" отмечен как полученный.",returned:"Залог по бронированию №"+booking.bookingId+" возвращён клиенту.",retained:"Залог по бронированию №"+booking.bookingId+" удержан. Подробности доступны у администратора."};
 notify(booking.userId,"Изменение статуса залога",messages[p.data.status],req.tenant.tenantId);
 writeAudit(req,"deposit.status.update","booking_deposit",id,{status:p.data.status});
 res.json({ok:true,status:p.data.status});
});
app.get("/api/admin/payments",auth,financeAccess,(req,res)=>{
 const rows=db.prepare(`SELECT p.id,p.booking_id bookingId,p.provider,p.amount,p.currency,p.status,p.provider_order_id providerOrderId,p.created_at createdAt,p.paid_at paidAt,b.customer_name customerName,b.customer_phone customerPhone,c.name carName,u.email userEmail,
  COALESCE((SELECT SUM(r.amount) FROM payment_refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id AND r.status='processed'),0) refundedAmount,
  MAX(0,p.amount-COALESCE((SELECT SUM(r.amount) FROM payment_refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id AND r.status IN ('requested','approved','processed')),0)) refundableAmount
 FROM payments p JOIN bookings b ON b.id=p.booking_id AND b.tenant_id=p.tenant_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id JOIN users u ON u.id=p.user_id WHERE p.tenant_id=? ORDER BY p.created_at DESC LIMIT 500`).all(req.tenant.tenantId);
 res.json({payments:rows});
});
app.get("/api/admin/refunds",auth,financeAccess,(req,res)=>{
 const refunds=db.prepare(`SELECT r.id,r.payment_id paymentId,r.amount,r.reason,r.status,r.provider_refund_id providerRefundId,r.created_at createdAt,r.updated_at updatedAt,r.processed_at processedAt,
  p.booking_id bookingId,p.provider,p.status paymentStatus,p.amount paymentAmount,b.customer_name customerName,c.name carName,
  requester.name requestedBy,reviewer.name reviewedBy
 FROM payment_refunds r JOIN payments p ON p.id=r.payment_id AND p.tenant_id=r.tenant_id JOIN bookings b ON b.id=p.booking_id AND b.tenant_id=p.tenant_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id
 LEFT JOIN users requester ON requester.id=r.requested_by LEFT JOIN users reviewer ON reviewer.id=r.reviewed_by
 WHERE r.tenant_id=? AND p.tenant_id=r.tenant_id AND b.tenant_id=p.tenant_id AND c.tenant_id=b.tenant_id
 ORDER BY r.created_at DESC,r.id DESC LIMIT 500`).all(req.tenant.tenantId);
 res.json({refunds});
});
app.post("/api/admin/payments/:id/refunds",auth,financeAccess,(req,res)=>{
 const p=z.object({amount:z.number().int().positive().max(10000000),reason:z.string().trim().min(3).max(500)}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Укажите корректную сумму и причину возврата"});
 const paymentId=Number(req.params.id),payment=db.prepare("SELECT id,booking_id bookingId,amount,status FROM payments WHERE id=? AND tenant_id=?").get(paymentId,req.tenant.tenantId);
 if(!payment)return res.status(404).json({error:"Платёж не найден"});
 if(payment.status!=="paid")return res.status(409).json({error:"Запрос возврата доступен только для оплаченного платежа"});
 const reserved=Number(db.prepare("SELECT COALESCE(SUM(amount),0) amount FROM payment_refunds WHERE tenant_id=? AND payment_id=? AND status IN ('requested','approved','processed')").get(req.tenant.tenantId,paymentId).amount||0);
 if(p.data.amount>payment.amount-reserved)return res.status(409).json({error:"Сумма возврата превышает доступный остаток"});
 const result=db.prepare("INSERT INTO payment_refunds(tenant_id,payment_id,amount,reason,status,requested_by) VALUES(?,?,?,?,'requested',?)").run(req.tenant.tenantId,paymentId,p.data.amount,p.data.reason,req.user.id);
 const refundId=Number(result.lastInsertRowid);
 writeAudit(req,"payment.refund.request","payment_refund",refundId,{paymentId,bookingId:payment.bookingId,amount:p.data.amount});
 notifyAdmin("Создан запрос возврата №"+refundId+" по платежу №"+paymentId+" на сумму "+p.data.amount+" ₽. Возврат не выполнен автоматически.",req.tenant.tenantId);
 res.status(201).json({id:refundId,status:"requested"});
});
app.patch("/api/admin/refunds/:id/status",auth,financeAccess,(req,res)=>{
 const p=z.object({status:z.enum(["approved","rejected","processed"]),providerRefundId:z.string().trim().min(1).max(120).optional()}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Проверьте статус и идентификатор возврата"});
 const id=Number(req.params.id),refund=db.prepare("SELECT * FROM payment_refunds WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!refund)return res.status(404).json({error:"Запрос возврата не найден"});
 if(refund.status==="processed"||refund.status==="rejected")return res.status(409).json({error:"Запрос уже завершён"});
 if(p.data.status==="approved"&&refund.status!=="requested")return res.status(409).json({error:"Согласовать можно только новый запрос"});
 if(p.data.status==="processed"&&refund.status!=="approved")return res.status(409).json({error:"Сначала согласуйте запрос"});
 if(p.data.status==="processed"&&!p.data.providerRefundId)return res.status(400).json({error:"Для фиксации возврата укажите ID операции у платёжного провайдера"});
 try{
  db.transaction(()=>{
   db.prepare("UPDATE payment_refunds SET status=?,reviewed_by=?,provider_refund_id=?,updated_at=CURRENT_TIMESTAMP,processed_at=CASE WHEN ?='processed' THEN CURRENT_TIMESTAMP ELSE processed_at END WHERE id=? AND tenant_id=?")
    .run(p.data.status,req.user.id,p.data.status==="processed"?p.data.providerRefundId:null,p.data.status,id,req.tenant.tenantId);
   if(p.data.status==="processed"){
    const totals=db.prepare("SELECT COALESCE(SUM(amount),0) refunded FROM payment_refunds WHERE tenant_id=? AND payment_id=? AND status='processed'").get(req.tenant.tenantId,refund.payment_id);
    const payment=db.prepare("SELECT amount FROM payments WHERE id=? AND tenant_id=?").get(refund.payment_id,req.tenant.tenantId);
    if(totals.refunded>=payment.amount){
     db.prepare("UPDATE payments SET status='refunded' WHERE id=? AND tenant_id=? AND status='paid'").run(refund.payment_id,req.tenant.tenantId);
     const bookingId=db.prepare("SELECT booking_id bookingId FROM payments WHERE id=? AND tenant_id=?").get(refund.payment_id,req.tenant.tenantId)?.bookingId;
     if(bookingId){releasePromoRedemption(bookingId,req.tenant.tenantId);restoreLoyaltyForBooking(bookingId,req.tenant.tenantId);}
    }
   }
  })();
 }catch(error){
  if(String(error.message||"").includes("UNIQUE"))return res.status(409).json({error:"Этот ID возврата уже использован"});
  throw error;
 }
 writeAudit(req,"payment.refund.status","payment_refund",id,{status:p.data.status,providerRefundId:p.data.status==="processed"?p.data.providerRefundId:null});
 res.json({ok:true,status:p.data.status});
});
app.get("/api/admin/penalties",auth,financeAccess,(req,res)=>res.json({penalties:db.prepare(`SELECT p.*,b.user_id userId,b.customer_name customerName,c.name carName FROM penalties p JOIN bookings b ON b.id=p.booking_id AND b.tenant_id=p.tenant_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE p.tenant_id=? ORDER BY p.created_at DESC`).all(req.tenant.tenantId)}));
app.patch("/api/admin/penalties/:id/status",auth,financeAccess,(req,res)=>{
 const p=z.object({status:z.enum(["paid","waived","unpaid"])}).safeParse(req.body);if(!p.success)return res.status(400).json({error:"Недопустимый статус"});
 const r=db.prepare("UPDATE penalties SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=?").run(p.data.status,Number(req.params.id),req.tenant.tenantId);if(!r.changes)return res.status(404).json({error:"Начисление не найдено"});writeAudit(req,"penalty.status.update","penalty",req.params.id,{status:p.data.status});res.json({ok:true});
});
app.get("/api/admin/expenses",auth,financeAccess,(req,res)=>{
 const from=String(req.query.from||new Date().toISOString().slice(0,10));
 const to=String(req.query.to||new Date().toISOString().slice(0,10));
 if(!isDateOnly(from)||!isDateOnly(to)||from>to)return res.status(400).json({error:"Укажите корректный период"});
 const expenses=db.prepare(`SELECT e.id,e.car_id carId,c.name carName,e.category,e.expense_date expenseDate,e.amount,e.description,e.created_at createdAt FROM vehicle_expenses e JOIN cars c ON c.id=e.car_id AND c.tenant_id=e.tenant_id WHERE e.tenant_id=? AND e.expense_date BETWEEN ? AND ? ORDER BY e.expense_date DESC,e.id DESC`).all(req.tenant.tenantId,from,to);
 res.json({expenses});
});
app.post("/api/admin/expenses",auth,financeAccess,(req,res)=>{
 const p=z.object({
  carId:z.number().int().positive(),
  category:z.enum(["fuel","insurance","wash","tax","parking","fine","other"]),
  expenseDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  amount:z.number().int().positive().max(10000000),
  description:z.string().trim().min(2).max(500)
 }).safeParse(req.body);
 if(!p.success||!isDateOnly(p.data?.expenseDate))return res.status(400).json({error:"Проверьте автомобиль, категорию, дату, сумму и описание"});
 if(!db.prepare("SELECT id FROM cars WHERE id=? AND tenant_id=?").get(p.data.carId,req.tenant.tenantId))return res.status(404).json({error:"Автомобиль не найден"});
 const r=db.prepare("INSERT INTO vehicle_expenses(tenant_id,car_id,category,expense_date,amount,description,created_by) VALUES(?,?,?,?,?,?,?)")
  .run(req.tenant.tenantId,p.data.carId,p.data.category,p.data.expenseDate,p.data.amount,p.data.description,req.user.id);
 const expenseId=Number(r.lastInsertRowid);writeAudit(req,"expense.create","vehicle_expense",expenseId,{carId:p.data.carId,category:p.data.category,expenseDate:p.data.expenseDate,amount:p.data.amount});
 res.status(201).json({id:expenseId});
});
const fleetUtilizationForPeriod=(from,to,tenantId)=>{
 const endExclusive=new Date(to+"T00:00:00Z");endExclusive.setUTCDate(endExclusive.getUTCDate()+1);
 const toExclusive=endExclusive.toISOString().slice(0,10),periodDays=diff(from,toExclusive);
 const rows=db.prepare("SELECT car_id carId,COALESCE(SUM(MAX(0,julianday(MIN(end_date,?))-julianday(MAX(start_date,?)))),0) bookedDays FROM bookings WHERE tenant_id=? AND status IN ('confirmed','completed') AND (review_status='approved' OR review_status IS NULL) AND start_date<? AND end_date>? GROUP BY car_id").all(toExclusive,from,tenantId,toExclusive,from);
 return {periodDays,bookedByCar:new Map(rows.map(row=>[row.carId,Math.round(Number(row.bookedDays||0))]))};
};
app.get("/api/admin/fleet-profitability",auth,financeAccess,(req,res)=>{
 const from=String(req.query.from||new Date(new Date().getFullYear(),new Date().getMonth(),1).toISOString().slice(0,10));
 const to=String(req.query.to||new Date().toISOString().slice(0,10));
 if(!isDateOnly(from)||!isDateOnly(to)||from>to)return res.status(400).json({error:"Укажите корректный период"});
 const utilization=fleetUtilizationForPeriod(from,to,req.tenant.tenantId);
 const rows=db.prepare(`
  SELECT c.id carId,c.name carName,
   COALESCE((SELECT SUM(MAX(0,p.amount-COALESCE((SELECT SUM(r.amount) FROM payment_refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id AND r.status='processed'),0))) FROM payments p JOIN bookings b ON b.id=p.booking_id AND b.tenant_id=p.tenant_id WHERE b.tenant_id=c.tenant_id AND p.tenant_id=c.tenant_id AND b.car_id=c.id AND p.tenant_id=c.tenant_id AND p.status IN ('paid','refunded') AND date(COALESCE(p.paid_at,p.created_at)) BETWEEN ? AND ?),0) paidRevenue,
   COALESCE((SELECT SUM(m.cost) FROM vehicle_maintenance m WHERE m.tenant_id=c.tenant_id AND m.car_id=c.id AND m.status='completed' AND date(COALESCE(m.completed_at,m.due_date)) BETWEEN ? AND ?),0) maintenanceExpenses,
   COALESCE((SELECT SUM(e.amount) FROM vehicle_expenses e WHERE e.tenant_id=c.tenant_id AND e.car_id=c.id AND e.expense_date BETWEEN ? AND ?),0) otherExpenses
  FROM cars c WHERE c.tenant_id=? AND c.active=1 ORDER BY c.name
 `).all(from,to,from,to,from,to,req.tenant.tenantId).map(x=>{
  const totalExpenses=Number(x.maintenanceExpenses||0)+Number(x.otherExpenses||0);
  const bookedDays=utilization.bookedByCar.get(x.carId)||0;
  const utilizationPct=utilization.periodDays?Math.round(bookedDays/utilization.periodDays*1000)/10:0;
  return {...x,paidRevenue:Number(x.paidRevenue||0),maintenanceExpenses:Number(x.maintenanceExpenses||0),otherExpenses:Number(x.otherExpenses||0),totalExpenses,netProfit:Number(x.paidRevenue||0)-totalExpenses,bookedDays,utilizationPct};
 });
 const totals=rows.reduce((a,x)=>({paidRevenue:a.paidRevenue+x.paidRevenue,maintenanceExpenses:a.maintenanceExpenses+x.maintenanceExpenses,otherExpenses:a.otherExpenses+x.otherExpenses,totalExpenses:a.totalExpenses+x.totalExpenses,netProfit:a.netProfit+x.netProfit,bookedDays:a.bookedDays+x.bookedDays}),{paidRevenue:0,maintenanceExpenses:0,otherExpenses:0,totalExpenses:0,netProfit:0,bookedDays:0});
 totals.utilizationPct=rows.length&&utilization.periodDays?Math.round(totals.bookedDays/(utilization.periodDays*rows.length)*1000)/10:0;
 res.json({from,to,periodDays:utilization.periodDays,items:rows,totals});
});

const financePeriod=(req)=>{
 const today=new Date().toISOString().slice(0,10);
 const first=new Date();first.setDate(1);
 const from=String(req.query.from||first.toISOString().slice(0,10));
 const to=String(req.query.to||today);
 if(!isDateOnly(from)||!isDateOnly(to)||from>to)throw Object.assign(new Error("Укажите корректный период"),{status:400});
 return {from,to};
};
const sendFinanceCsv=(res,type,period,headers,rows)=>{
 const body="\uFEFF"+[headers,...rows].map(row=>row.map(csvCell).join(";")).join("\r\n");
 res.set({"Content-Type":"text/csv; charset=utf-8","Content-Disposition":'attachment; filename="topavto-'+type+'-'+period.from+'-'+period.to+'.csv"',"Cache-Control":"no-store"});
 res.send(body);
};
app.get("/api/admin/finance-reconciliation",auth,financeAccess,(req,res)=>{
 let period;try{period=financePeriod(req)}catch(e){return res.status(e.status||400).json({error:e.message})}
 const {from,to}=period,today=new Date().toISOString().slice(0,10);
 const paymentRows=db.prepare(`SELECT p.id,p.booking_id bookingId,p.amount,p.status,p.provider,p.provider_order_id providerOrderId,
  date(COALESCE(p.paid_at,p.created_at)) operationDate,
  COALESCE((SELECT SUM(r.amount) FROM payment_refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id AND r.status='processed'),0) processedRefunds,
  COALESCE((SELECT SUM(r.amount) FROM payment_refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id AND r.status IN ('requested','approved')),0) pendingRefunds,
  COALESCE((SELECT GROUP_CONCAT(r.id,',') FROM payment_refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id AND r.status IN ('requested','approved')), '') pendingRefundIds
 FROM payments p WHERE p.tenant_id=? AND p.status IN ('paid','refunded') AND date(COALESCE(p.paid_at,p.created_at)) BETWEEN ? AND ? ORDER BY p.id DESC`).all(req.tenant.tenantId,from,to);
 const paymentIssues=paymentRows.flatMap(p=>{
  const issues=[];
  if(p.processedRefunds>p.amount)issues.push("Сумма проведённых возвратов превышает платёж");
  if(p.status==="refunded"&&p.processedRefunds===0)issues.push("Платёж помечен возвращённым, но нет проведённого возврата в журнале");
  if(p.pendingRefunds>0)issues.push("Есть возврат, ожидающий проведения");
  return issues.length?[{type:"payment",id:p.id,bookingId:p.bookingId,amount:p.amount,processedRefunds:p.processedRefunds,pendingRefunds:p.pendingRefunds,issues:issues.join("; ")}]:[];
 });
 const refundRows=db.prepare(`SELECT r.id,r.payment_id paymentId,r.amount,r.status,r.reason,r.provider_refund_id providerRefundId,r.created_at createdAt,r.processed_at processedAt,p.booking_id bookingId,p.amount paymentAmount,p.status paymentStatus
 FROM payment_refunds r JOIN payments p ON p.id=r.payment_id AND p.tenant_id=r.tenant_id
 WHERE r.tenant_id=? AND date(COALESCE(r.processed_at,r.updated_at,r.created_at)) BETWEEN ? AND ? ORDER BY r.id DESC`).all(req.tenant.tenantId,from,to);
 const refundPending=refundRows.filter(r=>["requested","approved"].includes(r.status));
 const depositRows=db.prepare(`SELECT d.id,d.booking_id bookingId,d.amount,d.status,d.note,b.end_date endDate,b.customer_name customerName,c.name carName
 FROM booking_deposits d JOIN bookings b ON b.id=d.booking_id AND b.tenant_id=d.tenant_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id
 WHERE d.tenant_id=? AND d.status IN ('awaiting','held') AND b.end_date<? ORDER BY b.end_date,d.id`).all(req.tenant.tenantId,today);
 const penaltyRows=db.prepare(`SELECT p.id,p.booking_id bookingId,p.amount,p.reason,p.created_at createdAt,b.customer_name customerName,c.name carName
 FROM penalties p JOIN bookings b ON b.id=p.booking_id AND b.tenant_id=p.tenant_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id
 WHERE p.tenant_id=? AND p.status='unpaid' ORDER BY p.created_at DESC`).all(req.tenant.tenantId);
 const unpaidPenaltyTotal=penaltyRows.reduce((n,p)=>n+Number(p.amount),0);
 const refundPendingTotal=refundPending.reduce((n,r)=>n+Number(r.amount),0);
 const overdueDepositTotal=depositRows.reduce((n,d)=>n+Number(d.amount),0);
 const alerts=[
  {code:"payment_mismatch",title:"Несоответствия платежей",count:paymentIssues.length,amount:paymentIssues.reduce((n,x)=>n+Math.max(0,x.processedRefunds-x.amount),0),items:paymentIssues},
  {code:"refund_pending",title:"Возвраты ожидают проведения",count:refundPending.length,amount:refundPendingTotal,items:refundPending.map(r=>({id:r.id,paymentId:r.paymentId,bookingId:r.bookingId,amount:r.amount,status:r.status}))},
  {code:"deposit_overdue",title:"Залоги не закрыты после окончания аренды",count:depositRows.length,amount:overdueDepositTotal,items:depositRows},
  {code:"penalty_unpaid",title:"Неоплаченные начисления",count:penaltyRows.length,amount:unpaidPenaltyTotal,items:penaltyRows}
 ];
 res.json({from,to,generatedAt:new Date().toISOString(),totals:{payments:paymentRows.length,processedRefunds:refundRows.filter(r=>r.status==="processed").length,pendingRefunds:refundPending.length,pendingRefundAmount:refundPendingTotal,overdueDeposits:depositRows.length,overdueDepositAmount:overdueDepositTotal,unpaidPenalties:penaltyRows.length,unpaidPenaltyAmount:unpaidPenaltyTotal},alerts,paymentIssues,refundPending,overdueDeposits:depositRows,unpaidPenalties:penaltyRows});
});
app.get("/api/admin/finance-export/:type",auth,financeAccess,(req,res)=>{
 let period;try{period=financePeriod(req)}catch(e){return res.status(e.status||400).json({error:e.message})}
 const {from,to}=period,type=String(req.params.type||"");
 if(type==="summary"){
  const payments=Number(db.prepare("SELECT COALESCE(SUM(amount),0) total FROM payments WHERE tenant_id=? AND status IN ('paid','refunded') AND date(COALESCE(paid_at,created_at)) BETWEEN ? AND ?").get(req.tenant.tenantId,from,to).total||0);
  const refunds=Number(db.prepare("SELECT COALESCE(SUM(amount),0) total FROM payment_refunds WHERE tenant_id=? AND status='processed' AND date(COALESCE(processed_at,updated_at,created_at)) BETWEEN ? AND ?").get(req.tenant.tenantId,from,to).total||0);
  const paidPenalties=Number(db.prepare("SELECT COALESCE(SUM(amount),0) total FROM penalties WHERE tenant_id=? AND status='paid' AND date(COALESCE(updated_at,created_at)) BETWEEN ? AND ?").get(req.tenant.tenantId,from,to).total||0);
  const maintenance=Number(db.prepare("SELECT COALESCE(SUM(cost),0) total FROM vehicle_maintenance WHERE tenant_id=? AND status='completed' AND date(COALESCE(completed_at,due_date)) BETWEEN ? AND ?").get(req.tenant.tenantId,from,to).total||0);
  const expenses=Number(db.prepare("SELECT COALESCE(SUM(amount),0) total FROM vehicle_expenses WHERE tenant_id=? AND expense_date BETWEEN ? AND ?").get(req.tenant.tenantId,from,to).total||0);
  const deposits=db.prepare("SELECT status,COALESCE(SUM(amount),0) amount,COUNT(*) count FROM booking_deposits WHERE tenant_id=? GROUP BY status").all(req.tenant.tenantId);
  const net=payments-refunds+paidPenalties,totalExpenses=maintenance+expenses;
  const rows=[["Платежи",payments,"Оплаченные платежи за период"],["Возвраты",refunds,"Фактически проведённые возвраты"],["Оплаченные начисления",paidPenalties,"Штрафы и компенсации"],["Чистые поступления",net,"Платежи минус возвраты плюс начисления"],["Расходы на ТО",maintenance,"Завершённое обслуживание"],["Прочие расходы",expenses,"Зарегистрированные расходы автопарка"],["Всего расходов",totalExpenses,"ТО плюс прочие расходы"],["Операционный результат",net-totalExpenses,"Без учёта налогов и амортизации"],...deposits.map(d=>["Залоги: "+d.status,d.amount,"Количество: "+d.count+"; залог не включён в выручку"])];
  return sendFinanceCsv(res,type,period,["Показатель","Сумма, RUB","Комментарий"],rows);
 }
 if(type==="payments"){
  const rows=db.prepare(`SELECT p.id,p.booking_id,p.provider,p.provider_order_id,date(COALESCE(p.paid_at,p.created_at)) operation_date,p.amount,p.currency,p.status,COALESCE((SELECT SUM(r.amount) FROM payment_refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id AND r.status='processed'),0) refunded_amount,MAX(0,p.amount-COALESCE((SELECT SUM(r.amount) FROM payment_refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id AND r.status='processed'),0)) net_amount,b.customer_name,c.name car_name FROM payments p JOIN bookings b ON b.id=p.booking_id AND b.tenant_id=p.tenant_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE p.tenant_id=? AND date(COALESCE(p.paid_at,p.created_at)) BETWEEN ? AND ? ORDER BY p.id DESC`).all(req.tenant.tenantId,from,to);
  return sendFinanceCsv(res,type,period,["ID платежа","ID брони","Провайдер","ID заказа провайдера","Дата","Сумма","Валюта","Статус","Проведено возвратов","Чистая сумма","Клиент","Автомобиль"],rows.map(x=>[x.id,x.booking_id,x.provider,x.provider_order_id,x.operation_date,x.amount,x.currency,x.status,x.refunded_amount,x.net_amount,x.customer_name,x.car_name]));
 }
 if(type==="refunds"){
  const rows=db.prepare(`SELECT r.id,r.payment_id,p.booking_id,r.created_at,r.processed_at,r.amount,r.reason,r.status,r.provider_refund_id,p.provider,b.customer_name,c.name car_name FROM payment_refunds r JOIN payments p ON p.id=r.payment_id AND p.tenant_id=r.tenant_id JOIN bookings b ON b.id=p.booking_id AND b.tenant_id=p.tenant_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE r.tenant_id=? AND date(COALESCE(r.processed_at,r.updated_at,r.created_at)) BETWEEN ? AND ? ORDER BY r.id DESC`).all(req.tenant.tenantId,from,to);
  return sendFinanceCsv(res,type,period,["ID возврата","ID платежа","ID брони","Создан","Проведён","Сумма","Причина","Статус","ID возврата у провайдера","Провайдер","Клиент","Автомобиль"],rows.map(x=>[x.id,x.payment_id,x.booking_id,x.created_at,x.processed_at,x.amount,x.reason,x.status,x.provider_refund_id,x.provider,x.customer_name,x.car_name]));
 }
 if(type==="deposits"){
  const rows=db.prepare(`SELECT d.id,d.booking_id,d.amount,d.status,d.note,d.created_at,d.received_at,d.resolved_at,b.end_date,b.customer_name,c.name car_name FROM booking_deposits d JOIN bookings b ON b.id=d.booking_id AND b.tenant_id=d.tenant_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE d.tenant_id=? AND date(d.created_at) BETWEEN ? AND ? ORDER BY d.id DESC`).all(req.tenant.tenantId,from,to);
  return sendFinanceCsv(res,type,period,["ID залога","ID брони","Сумма","Статус","Комментарий","Создан","Получен","Закрыт","Окончание аренды","Клиент","Автомобиль"],rows.map(x=>[x.id,x.booking_id,x.amount,x.status,x.note,x.created_at,x.received_at,x.resolved_at,x.end_date,x.customer_name,x.car_name]));
 }
 if(type==="penalties"){
  const rows=db.prepare(`SELECT p.id,p.booking_id,p.reason,p.amount,p.status,p.created_at,p.updated_at,b.customer_name,c.name car_name FROM penalties p JOIN bookings b ON b.id=p.booking_id AND b.tenant_id=p.tenant_id JOIN cars c ON c.id=b.car_id AND c.tenant_id=b.tenant_id WHERE p.tenant_id=? AND date(p.created_at) BETWEEN ? AND ? ORDER BY p.id DESC`).all(req.tenant.tenantId,from,to);
  return sendFinanceCsv(res,type,period,["ID начисления","ID брони","Причина","Сумма","Статус","Создан","Обновлён","Клиент","Автомобиль"],rows.map(x=>[x.id,x.booking_id,x.reason,x.amount,x.status,x.created_at,x.updated_at,x.customer_name,x.car_name]));
 }
 if(type==="expenses"){
  const rows=db.prepare(`SELECT e.id,e.car_id,e.category,e.expense_date,e.amount,e.description,e.created_at,c.name car_name FROM vehicle_expenses e JOIN cars c ON c.id=e.car_id AND c.tenant_id=e.tenant_id WHERE e.tenant_id=? AND e.expense_date BETWEEN ? AND ? ORDER BY e.expense_date,e.id`).all(req.tenant.tenantId,from,to);
  return sendFinanceCsv(res,type,period,["ID расхода","ID автомобиля","Категория","Дата","Сумма","Описание","Создан","Автомобиль"],rows.map(x=>[x.id,x.car_id,x.category,x.expense_date,x.amount,x.description,x.created_at,x.car_name]));
 }
 if(type==="maintenance"){
  const rows=db.prepare(`SELECT m.id,m.car_id,m.maintenance_type,m.description,m.due_date,m.completed_at,m.cost,m.status,c.name car_name FROM vehicle_maintenance m JOIN cars c ON c.id=m.car_id AND c.tenant_id=m.tenant_id WHERE m.tenant_id=? AND m.status='completed' AND date(COALESCE(m.completed_at,m.due_date)) BETWEEN ? AND ? ORDER BY m.id`).all(req.tenant.tenantId,from,to);
  return sendFinanceCsv(res,type,period,["ID ТО","ID автомобиля","Тип","Описание","Плановая дата","Завершено","Стоимость","Статус","Автомобиль"],rows.map(x=>[x.id,x.car_id,x.maintenance_type,x.description,x.due_date,x.completed_at,x.cost,x.status,x.car_name]));
 }
 if(type==="profitability"){
  const utilization=fleetUtilizationForPeriod(from,to,req.tenant.tenantId);
  const rows=db.prepare(`SELECT c.id carId,c.name carName,
   COALESCE((SELECT SUM(MAX(0,p.amount-COALESCE((SELECT SUM(r.amount) FROM payment_refunds r WHERE r.payment_id=p.id AND r.tenant_id=p.tenant_id AND r.status='processed'),0))) FROM payments p JOIN bookings b ON b.id=p.booking_id AND b.tenant_id=p.tenant_id WHERE b.tenant_id=c.tenant_id AND b.car_id=c.id AND p.tenant_id=c.tenant_id AND p.status IN ('paid','refunded') AND date(COALESCE(p.paid_at,p.created_at)) BETWEEN ? AND ?),0) paidRevenue,
   COALESCE((SELECT SUM(m.cost) FROM vehicle_maintenance m WHERE m.tenant_id=c.tenant_id AND m.car_id=c.id AND m.status='completed' AND date(COALESCE(m.completed_at,m.due_date)) BETWEEN ? AND ?),0) maintenanceExpenses,
   COALESCE((SELECT SUM(e.amount) FROM vehicle_expenses e WHERE e.tenant_id=c.tenant_id AND e.car_id=c.id AND e.expense_date BETWEEN ? AND ?),0) otherExpenses
  FROM cars c WHERE c.tenant_id=? AND c.active=1 ORDER BY c.name`).all(from,to,from,to,from,to,req.tenant.tenantId).map(x=>{
   const bookedDays=utilization.bookedByCar.get(x.carId)||0;
   const utilizationPct=utilization.periodDays?Math.round(bookedDays/utilization.periodDays*1000)/10:0;
   return {...x,bookedDays,utilizationPct,totalExpenses:Number(x.maintenanceExpenses)+Number(x.otherExpenses),netProfit:Number(x.paidRevenue)-Number(x.maintenanceExpenses)-Number(x.otherExpenses)};
  });
  return sendFinanceCsv(res,type,period,["ID автомобиля","Автомобиль","Оплаченная выручка","Дней занятости","Загрузка, %","Расходы на ТО","Прочие расходы","Всего расходов","Результат"],rows.map(x=>[x.carId,x.carName,x.paidRevenue,x.bookedDays,x.utilizationPct,x.maintenanceExpenses,x.otherExpenses,x.totalExpenses,x.netProfit]));
 }
 if(type==="reconciliation"){
  const data=db.prepare(`SELECT p.id,p.booking_id,p.amount,p.status,p.provider,date(COALESCE(p.paid_at,p.created_at)) operation_date,
   COALESCE((SELECT SUM(r.amount) FROM payment_refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id AND r.status='processed'),0) processed_refunds,
   COALESCE((SELECT SUM(r.amount) FROM payment_refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id AND r.status IN ('requested','approved')),0) pending_refunds
   FROM payments p WHERE p.tenant_id=? AND p.status IN ('paid','refunded') AND date(COALESCE(p.paid_at,p.created_at)) BETWEEN ? AND ?`).all(req.tenant.tenantId,from,to);
  const rows=data.flatMap(p=>{
   const out=[];
   if(p.processed_refunds>p.amount)out.push([ "payment_refund_overflow",p.id,p.booking_id,p.amount,p.processed_refunds,p.pending_refunds,"Проведённые возвраты превышают сумму платежа"]);
   if(p.status==="refunded"&&p.processed_refunds===0)out.push(["payment_status_mismatch",p.id,p.booking_id,p.amount,0,p.pending_refunds,"Платёж помечен возвращённым, но возврат отсутствует в журнале"]);
   if(p.pending_refunds>0)out.push(["refund_pending",p.id,p.booking_id,p.amount,p.processed_refunds,p.pending_refunds,"Возврат ожидает проведения"]);
   return out;
  });
  const overdue=db.prepare("SELECT d.id,d.booking_id,d.amount,d.status,b.end_date FROM booking_deposits d JOIN bookings b ON b.id=d.booking_id AND b.tenant_id=d.tenant_id WHERE d.tenant_id=? AND d.status IN ('awaiting','held') AND b.end_date<date('now')").all(req.tenant.tenantId);
  overdue.forEach(d=>rows.push(["deposit_overdue",d.id,d.booking_id,d.amount,0,0,"Залог "+d.status+" после окончания аренды "+d.end_date]));
  const unpaid=db.prepare("SELECT id,booking_id,amount,reason FROM penalties WHERE tenant_id=? AND status='unpaid' AND date(created_at) BETWEEN ? AND ?").all(req.tenant.tenantId,from,to);
  unpaid.forEach(p=>rows.push(["penalty_unpaid",p.id,p.booking_id,p.amount,0,0,"Неоплаченное начисление: "+p.reason]));
  return sendFinanceCsv(res,type,period,["Тип проверки","ID записи","ID брони","Сумма","Проведено возвратов","Ожидает возврата","Проблема"],rows);
 }
 return res.status(404).json({error:"Неизвестный тип отчёта"});
});

const vehicleDocumentOut=row=>({...row,documentType:row.documentType,daysUntil:row.expiresOn?diff(new Date().toISOString().slice(0,10),row.expiresOn):null});
app.get("/api/admin/cars/:id/profile",auth,fleetReadAccess,(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Некорректный автомобиль"});
 const car=db.prepare("SELECT * FROM cars WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!car)return res.status(404).json({error:"Автомобиль не найден"});
 const today=new Date().toISOString().slice(0,10);
 const booking=db.prepare("SELECT status,review_status reviewStatus,start_date startDate,end_date endDate,created_at createdAt FROM bookings WHERE tenant_id=? AND car_id=? AND status='confirmed' AND start_date<=? AND end_date>=? ORDER BY CASE review_status WHEN 'approved' THEN 0 ELSE 1 END LIMIT 1").get(req.tenant.tenantId,id,today,today);
 const maintenance=db.prepare("SELECT id,due_date dueDate,COALESCE(end_date,due_date) endDate FROM vehicle_maintenance WHERE tenant_id=? AND car_id=? AND status='planned' AND blocks_booking=1 AND due_date<=? AND (block_until_completed=1 OR COALESCE(end_date,due_date)>=?) LIMIT 1").get(req.tenant.tenantId,id,today,today);
 let fleetStatus="free";
 if(!car.active)fleetStatus="archived";
 else if(maintenance)fleetStatus="maintenance";
 else if(booking?.reviewStatus==="approved")fleetStatus="rental";
 else if(booking)fleetStatus="awaiting_review";
 else if(db.prepare("SELECT id FROM bookings WHERE tenant_id=? AND car_id=? AND status='confirmed' AND review_status='approved' AND start_date>? ORDER BY start_date LIMIT 1").get(req.tenant.tenantId,id,today))fleetStatus="reserved";
 const bookings=db.prepare("SELECT b.id,b.start_date startDate,b.end_date endDate,b.status,b.review_status reviewStatus,b.customer_name customerName,b.total_price totalPrice,b.created_at createdAt FROM bookings b WHERE b.tenant_id=? AND b.car_id=? ORDER BY b.created_at DESC LIMIT 100").all(req.tenant.tenantId,id);
 const services=db.prepare("SELECT id,maintenance_type type,description,due_date dueDate,COALESCE(end_date,due_date) endDate,odometer_km odometerKm,cost,status,completed_at completedAt,created_at createdAt FROM vehicle_maintenance WHERE tenant_id=? AND car_id=? ORDER BY COALESCE(completed_at,due_date) DESC,id DESC LIMIT 100").all(req.tenant.tenantId,id);
 const expenses=db.prepare("SELECT id,category,expense_date expenseDate,amount,description,created_at createdAt FROM vehicle_expenses WHERE tenant_id=? AND car_id=? ORDER BY expense_date DESC,id DESC LIMIT 100").all(req.tenant.tenantId,id);
 const inspections=db.prepare("SELECT e.id,e.booking_id bookingId,e.event_type type,COALESCE((SELECT oc.odometer_km FROM vehicle_event_odometer_corrections oc WHERE oc.tenant_id=e.tenant_id AND oc.vehicle_event_id=e.id ORDER BY oc.id DESC LIMIT 1),e.odometer_km) odometerKm,e.odometer_km originalOdometerKm,e.fuel_level fuelLevel,e.condition_notes notes,e.signed_by signedBy,e.created_at createdAt,(SELECT COUNT(*) FROM vehicle_event_photos p WHERE p.tenant_id=e.tenant_id AND p.vehicle_event_id=e.id) photoCount FROM vehicle_events e WHERE e.tenant_id=? AND e.car_id=? ORDER BY e.created_at DESC LIMIT 100").all(req.tenant.tenantId,id);
 const incidents=db.prepare("SELECT i.id,i.booking_id bookingId,i.incident_type type,i.description,i.amount,i.incident_date incidentDate,i.fine_reference fineReference,i.repair_cost repairCost,i.repair_actual_cost repairActualCost,i.repair_description repairDescription,i.charge_customer chargeCustomer,i.status,i.created_at createdAt FROM vehicle_incidents i WHERE i.tenant_id=? AND i.car_id=? ORDER BY COALESCE(i.incident_date,i.created_at) DESC LIMIT 100").all(req.tenant.tenantId,id).map(x=>({...x,chargeCustomer:!!x.chargeCustomer}));
 const documents=db.prepare("SELECT id,document_type documentType,document_number documentNumber,issuer,issued_on issuedOn,expires_on expiresOn,notes,status,created_at createdAt FROM vehicle_documents WHERE tenant_id=? AND car_id=? ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END,expires_on").all(req.tenant.tenantId,id).map(vehicleDocumentOut);
 const timeline=[
  ...bookings.map(x=>({kind:"booking",id:x.id,date:x.createdAt,title:"Бронирование #"+x.id,description:x.customerName+" · "+x.startDate+" — "+x.endDate,amount:x.totalPrice,status:x.reviewStatus})),
  ...services.map(x=>({kind:"maintenance",id:x.id,date:x.completedAt||x.dueDate,title:x.type,description:x.description,amount:x.cost,status:x.status,odometerKm:x.odometerKm})),
  ...expenses.map(x=>({kind:"expense",id:x.id,date:x.expenseDate,title:x.category,description:x.description,amount:x.amount})),
  ...inspections.map(x=>({kind:"inspection",id:x.id,date:x.createdAt,title:x.type==="handover"?"Выдача автомобиля":"Возврат автомобиля",description:"Бронь #"+x.bookingId+" · "+x.odometerKm+" км · "+x.fuelLevel+"% топлива · "+x.photoCount+" фото",odometerKm:x.odometerKm})),
  ...incidents.map(x=>({kind:"incident",id:x.id,date:x.incidentDate||x.createdAt,title:x.type,description:x.description+(x.fineReference?" · Постановление "+x.fineReference:"")+(x.repairDescription?" · Ремонт: "+x.repairDescription:""),amount:x.repairActualCost||x.repairCost||x.amount,repairCost:x.repairCost,repairActualCost:x.repairActualCost,status:x.status}))
 ].sort((a,b)=>String(b.date).localeCompare(String(a.date))).slice(0,200);
 const latestOdometer=inspections.reduce((max,x)=>Math.max(max,Number(x.odometerKm)||0),0);
 res.setHeader("Cache-Control","private, no-store");
 res.json({car:{...car,active:!!car.active,fleetStatus,latestOdometer},summary:{bookings:bookings.length,maintenance:services.length,expenses:expenses.reduce((n,x)=>n+Number(x.amount),0),incidents:incidents.length,inspections:inspections.length,repairs:incidents.filter(x=>x.repairCost!==null||x.repairActualCost!==null).length,repairActualCost:incidents.reduce((n,x)=>n+Number(x.repairActualCost||0),0),documents:documents.filter(x=>x.status==="active").length},documents,timeline,bookings,maintenance:services,expenses,inspections,incidents});
});
app.get("/api/admin/cars/:id/documents",auth,fleetReadAccess,(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Некорректный автомобиль"});
 if(!db.prepare("SELECT id FROM cars WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId))return res.status(404).json({error:"Автомобиль не найден"});
 const documents=db.prepare("SELECT id,car_id carId,document_type documentType,document_number documentNumber,issuer,issued_on issuedOn,expires_on expiresOn,notes,status,created_at createdAt FROM vehicle_documents WHERE tenant_id=? AND car_id=? ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END,expires_on").all(req.tenant.tenantId,id).map(vehicleDocumentOut);
 res.json({documents});
});
app.post("/api/admin/cars/:id/documents",auth,fleetAccess,(req,res)=>{
 const carId=Number(req.params.id);
 if(!Number.isSafeInteger(carId)||carId<1)return res.status(400).json({error:"Некорректный автомобиль"});
 if(!db.prepare("SELECT id FROM cars WHERE id=? AND tenant_id=?").get(carId,req.tenant.tenantId))return res.status(404).json({error:"Автомобиль не найден"});
 const p=z.object({
  documentType:z.enum(["osago","kasko","sts","pts","diagnostic_card","other"]),
  documentNumber:z.string().trim().max(80).optional().default(""),
  issuer:z.string().trim().max(120).optional().default(""),
  issuedOn:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional().default(null),
  expiresOn:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional().default(null),
  notes:z.string().trim().max(500).optional().default("")
 }).safeParse(req.body);
 if(!p.success||(p.data.issuedOn&&!isDateOnly(p.data.issuedOn))||(p.data.expiresOn&&!isDateOnly(p.data.expiresOn))||(p.data.issuedOn&&p.data.expiresOn&&p.data.expiresOn<p.data.issuedOn))return res.status(400).json({error:"Проверьте тип документа, номер и даты"});
 const d=p.data,r=db.prepare("INSERT INTO vehicle_documents(tenant_id,car_id,document_type,document_number,issuer,issued_on,expires_on,notes,created_by) VALUES(?,?,?,?,?,?,?,?,?)").run(req.tenant.tenantId,carId,d.documentType,d.documentNumber,d.issuer,d.issuedOn,d.expiresOn,d.notes,req.user.id);
 const id=Number(r.lastInsertRowid);writeAudit(req,"vehicle_document.create","vehicle_document",id,{carId,documentType:d.documentType,expiresOn:d.expiresOn});
 res.status(201).json({id});
});
app.patch("/api/admin/vehicle-documents/:id/archive",auth,fleetAccess,(req,res)=>{
 const id=Number(req.params.id),doc=db.prepare("SELECT id,car_id FROM vehicle_documents WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!doc)return res.status(404).json({error:"Документ не найден"});
 db.prepare("UPDATE vehicle_documents SET status='archived',updated_at=CURRENT_TIMESTAMP WHERE id=? AND tenant_id=?").run(id,req.tenant.tenantId);
 writeAudit(req,"vehicle_document.archive","vehicle_document",id,{carId:doc.car_id});
 res.json({ok:true});
});
app.get("/api/admin/vehicle-documents/alerts",auth,fleetAccess,(req,res)=>{
 const withinDays=Number(req.query.withinDays??60);
 if(!Number.isInteger(withinDays)||withinDays<1||withinDays>365)return res.status(400).json({error:"Период напоминаний должен быть от 1 до 365 дней"});
 const today=new Date().toISOString().slice(0,10),untilDate=new Date(today+"T00:00:00Z");
 untilDate.setUTCDate(untilDate.getUTCDate()+withinDays);const until=untilDate.toISOString().slice(0,10);
 const rows=db.prepare(`SELECT d.id,d.car_id carId,c.name carName,d.document_type documentType,d.document_number documentNumber,d.expires_on expiresOn
 FROM vehicle_documents d JOIN cars c ON c.id=d.car_id AND c.tenant_id=d.tenant_id WHERE d.tenant_id=? AND d.status='active' AND d.expires_on IS NOT NULL AND d.expires_on<=? ORDER BY d.expires_on,d.id`).all(req.tenant.tenantId,until);
 const alerts=rows.map(row=>({...row,daysUntil:diff(today,row.expiresOn),alertType:row.expiresOn<today?"overdue":diff(today,row.expiresOn)<=7?"due_7":"due_30"}));
 const recipients=db.prepare("SELECT user_id id FROM tenant_memberships WHERE tenant_id=? AND status='active' AND tenant_role IN ('owner','manager')").all(req.tenant.tenantId);
 const insertAlert=db.prepare("INSERT OR IGNORE INTO vehicle_document_alerts(tenant_id,vehicle_document_id,user_id,alert_type) VALUES(?,?,?,?)");
 const insertNotification=db.prepare("INSERT INTO notifications(tenant_id,user_id,title,body) VALUES(?,?,?,?)");
 for(const alert of alerts)for(const recipient of recipients){const inserted=insertAlert.run(req.tenant.tenantId,alert.id,recipient.id,alert.alertType);if(inserted.changes){const title=alert.alertType==="overdue"?"Истёк документ автомобиля":alert.alertType==="due_7"?"Документ автомобиля истекает через 7 дней":"Скоро истекает документ автомобиля";const timing=alert.daysUntil<0?"Истёк "+Math.abs(alert.daysUntil)+" дн. назад":"Осталось "+alert.daysUntil+" дн.";insertNotification.run(req.tenant.tenantId,recipient.id,title,alert.carName+": "+alert.documentType+". "+timing+". Дата окончания: "+alert.expiresOn+".");}}
 res.json({today,withinDays,alerts,counts:{overdue:alerts.filter(x=>x.alertType==="overdue").length,dueSoon:alerts.filter(x=>x.alertType!=="overdue").length}});
});
app.patch("/api/admin/cars/:id/restore",auth,admin,(req,res)=>{
 const id=Number(req.params.id),car=db.prepare("SELECT id FROM cars WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!car)return res.status(404).json({error:"Автомобиль не найден"});
 db.prepare("UPDATE cars SET active=1,archived_at=NULL WHERE id=? AND tenant_id=?").run(id,req.tenant.tenantId);
 writeAudit(req,"car.restore","car",id,{});
 res.json({ok:true});
});
app.get("/api/admin/preparation",auth,fleetAccess,(req,res)=>{
 const rows=db.prepare(`SELECT c.id carId,c.name carName,c.active,COALESCE(p.checklist_json,'{}') checklistJson,COALESCE(p.notes,'') notes,p.updated_at updatedAt,u.name updatedBy
 FROM cars c LEFT JOIN vehicle_preparation_checks p ON p.car_id=c.id AND p.tenant_id=c.tenant_id LEFT JOIN users u ON u.id=p.updated_by
 WHERE c.tenant_id=? AND c.active=1 ORDER BY c.name`).all(req.tenant.tenantId);
 const items=rows.map(row=>{let checklist={};try{checklist=JSON.parse(row.checklistJson||'{}')}catch{}return {carId:row.carId,carName:row.carName,checklist,notes:row.notes,updatedAt:row.updatedAt,updatedBy:row.updatedBy,ready:['washed','fuelled','tires','lights','fluids','documents','equipment','interior'].every(key=>checklist[key]===true)}});
 res.json({items});
});
app.put("/api/admin/cars/:id/preparation",auth,fleetAccess,(req,res)=>{
 const carId=Number(req.params.id);
 if(!Number.isSafeInteger(carId)||carId<1)return res.status(400).json({error:"Некорректный автомобиль"});
 if(!db.prepare("SELECT id FROM cars WHERE id=? AND tenant_id=? AND active=1").get(carId,req.tenant.tenantId))return res.status(404).json({error:"Активный автомобиль не найден"});
 const checklistSchema=z.object({washed:z.boolean(),fuelled:z.boolean(),tires:z.boolean(),lights:z.boolean(),fluids:z.boolean(),documents:z.boolean(),equipment:z.boolean(),interior:z.boolean()}).strict();
 const p=z.object({checklist:checklistSchema,notes:z.string().trim().max(1000).optional().default("")}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Отметьте все пункты чек-листа корректно"});
 db.prepare(`INSERT INTO vehicle_preparation_checks(tenant_id,car_id,checklist_json,notes,updated_by,updated_at)
 VALUES(?,?,?,?,?,CURRENT_TIMESTAMP)
 ON CONFLICT(car_id) DO UPDATE SET tenant_id=excluded.tenant_id,checklist_json=excluded.checklist_json,notes=excluded.notes,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`)
 .run(req.tenant.tenantId,carId,JSON.stringify(p.data.checklist),p.data.notes,req.user.id);
 const ready=Object.values(p.data.checklist).every(Boolean);
 writeAudit(req,"vehicle.preparation.update","car",carId,{ready,completedItems:Object.values(p.data.checklist).filter(Boolean).length});
 res.json({ok:true,ready,updatedAt:db.prepare("SELECT updated_at updatedAt FROM vehicle_preparation_checks WHERE tenant_id=? AND car_id=?").get(req.tenant.tenantId,carId).updatedAt});
});
app.get("/api/admin/maintenance",auth,fleetAccess,(req,res)=>{
 const rows=db.prepare(`SELECT m.id,m.car_id carId,c.name carName,m.maintenance_type type,m.description,m.due_date dueDate,m.end_date endDate,m.blocks_booking blocksBooking,m.odometer_km odometerKm,m.completed_odometer_km completedOdometerKm,m.cost,m.status,m.completed_at completedAt,m.created_at createdAt FROM vehicle_maintenance m JOIN cars c ON c.id=m.car_id AND c.tenant_id=m.tenant_id WHERE m.tenant_id=? ORDER BY CASE m.status WHEN 'planned' THEN 0 ELSE 1 END,m.due_date ASC,m.created_at DESC`).all(req.tenant.tenantId).map(x=>({...x,blocksBooking:!!x.blocksBooking}));
 res.json({maintenance:rows});
});
app.get("/api/admin/maintenance/alerts",auth,fleetAccess,(req,res)=>{
 const withinDays=Number(req.query.withinDays??7);
 const withinKm=Number(req.query.withinKm??500);
 if(!Number.isInteger(withinDays)||withinDays<1||withinDays>30)return res.status(400).json({error:"Период напоминаний должен быть от 1 до 30 дней"});
 if(!Number.isInteger(withinKm)||withinKm<0||withinKm>5000)return res.status(400).json({error:"Порог пробега должен быть от 0 до 5000 км"});
 const today=new Date().toISOString().slice(0,10),untilDate=new Date(today+"T00:00:00Z");
 untilDate.setUTCDate(untilDate.getUTCDate()+withinDays);
 const until=untilDate.toISOString().slice(0,10);
 const rows=db.prepare(`SELECT m.id,m.car_id carId,c.name carName,m.maintenance_type type,m.description,m.due_date dueDate,m.end_date endDate,m.odometer_km odometerKm,m.blocks_booking blocksBooking,
  COALESCE((SELECT COALESCE((SELECT oc.odometer_km FROM vehicle_event_odometer_corrections oc WHERE oc.tenant_id=e.tenant_id AND oc.vehicle_event_id=e.id ORDER BY oc.id DESC LIMIT 1),e.odometer_km) FROM vehicle_events e WHERE e.tenant_id=m.tenant_id AND e.car_id=m.car_id ORDER BY e.id DESC LIMIT 1),0) currentOdometerKm
  FROM vehicle_maintenance m JOIN cars c ON c.id=m.car_id AND c.tenant_id=m.tenant_id
  WHERE m.tenant_id=? AND m.status='planned' AND (m.due_date<=? OR (m.odometer_km IS NOT NULL AND m.odometer_km<=COALESCE((SELECT COALESCE((SELECT oc.odometer_km FROM vehicle_event_odometer_corrections oc WHERE oc.tenant_id=e.tenant_id AND oc.vehicle_event_id=e.id ORDER BY oc.id DESC LIMIT 1),e.odometer_km) FROM vehicle_events e WHERE e.tenant_id=m.tenant_id AND e.car_id=m.car_id ORDER BY e.id DESC LIMIT 1),0)+?))
  ORDER BY m.due_date ASC,m.id ASC`).all(req.tenant.tenantId,until,withinKm);
 const alerts=rows.map(row=>{
  const daysUntil=diff(today,row.dueDate),remainingKm=row.odometerKm==null?null:row.odometerKm-row.currentOdometerKm;
  const mileageOverdue=remainingKm!==null&&remainingKm<=0;
  const overdue=row.dueDate<today||mileageOverdue;
  return {...row,blocksBooking:!!row.blocksBooking,daysUntil,remainingKm,alertType:overdue?"overdue":"due_soon"};
 });
 const recipients=db.prepare("SELECT user_id id FROM tenant_memberships WHERE tenant_id=? AND tenant_role IN ('owner','manager') AND status='active'").all(req.tenant.tenantId);
 const insertAlert=db.prepare("INSERT OR IGNORE INTO maintenance_alerts(tenant_id,maintenance_id,user_id,alert_type) VALUES(?,?,?,?)");
 const insertNotification=db.prepare("INSERT INTO notifications(tenant_id,user_id,title,body) VALUES(?,?,?,?)");
 for(const alert of alerts){
  for(const recipient of recipients){
   const inserted=insertAlert.run(req.tenant.tenantId,alert.id,recipient.id,alert.alertType);
   if(inserted.changes){
    const title=alert.alertType==="overdue"?"Просрочено техническое обслуживание":"Скоро техническое обслуживание";
    const timing=[];
    if(alert.daysUntil<0)timing.push("просрочено на "+Math.abs(alert.daysUntil)+" дн.");
    else if(alert.daysUntil<=withinDays)timing.push("до даты ТО "+alert.daysUntil+" дн.");
    if(alert.remainingKm!==null)timing.push(alert.remainingKm<=0?"превышен плановый пробег на "+Math.abs(alert.remainingKm)+" км":"до планового ТО "+alert.remainingKm+" км");
    insertNotification.run(req.tenant.tenantId,recipient.id,title,alert.carName+": "+alert.type+". "+timing.join("; ")+". Дата: "+alert.dueDate+".");
   }
  }
 }
 res.json({today,withinDays,withinKm,alerts,counts:{overdue:alerts.filter(x=>x.alertType==="overdue").length,dueSoon:alerts.filter(x=>x.alertType==="due_soon").length}});
});
app.post("/api/admin/maintenance",auth,fleetAccess,(req,res)=>{
 const p=z.object({
  carId:z.number().int().positive(),
  type:z.string().trim().min(2).max(60),
  description:z.string().trim().min(3).max(500),
  dueDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate:z.string().nullable().optional().default(null),
  blocksBooking:z.boolean().optional().default(false),
  odometerKm:z.number().int().min(0).max(10000000).nullable().optional(),
  cost:z.number().int().min(0).max(10000000).optional().default(0)
 }).safeParse(req.body);
 if(!p.success||!isDateOnly(p.data?.dueDate)||(p.data.endDate&&(!isDateOnly(p.data.endDate)||p.data.endDate<p.data.dueDate))||(p.data.blocksBooking&&(!p.data.endDate||p.data.endDate<=p.data.dueDate)))return res.status(400).json({error:"Для блокировки аренды укажите дату окончания позже даты начала"});
 const car=db.prepare("SELECT id FROM cars WHERE id=? AND tenant_id=?").get(p.data.carId,req.tenant.tenantId);
 if(!car)return res.status(404).json({error:"Автомобиль не найден"});
 const endDate=p.data.endDate||p.data.dueDate;
 if(p.data.blocksBooking){
  const overlap=db.prepare("SELECT id FROM bookings WHERE tenant_id=? AND car_id=? AND status='confirmed' AND start_date<? AND end_date>? LIMIT 1").get(req.tenant.tenantId,p.data.carId,endDate,p.data.dueDate);
  if(overlap)return res.status(409).json({error:"Период ТО пересекается с подтверждённой бронью"});
 }
 const r=db.prepare("INSERT INTO vehicle_maintenance(tenant_id,car_id,maintenance_type,description,due_date,end_date,blocks_booking,odometer_km,cost) VALUES(?,?,?,?,?,?,?,?,?)")
  .run(req.tenant.tenantId,p.data.carId,p.data.type,p.data.description,p.data.dueDate,endDate,p.data.blocksBooking?1:0,p.data.odometerKm??null,p.data.cost);
 const maintenanceId=Number(r.lastInsertRowid);writeAudit(req,"maintenance.create","vehicle_maintenance",maintenanceId,{carId:p.data.carId,type:p.data.type,dueDate:p.data.dueDate,endDate,blocksBooking:p.data.blocksBooking,cost:p.data.cost});
 res.status(201).json({id:maintenanceId});
});
app.patch("/api/admin/maintenance/:id/status",auth,fleetAccess,(req,res)=>{
 const p=z.object({status:z.enum(["planned","completed","cancelled"]),completedOdometerKm:z.number().int().min(0).max(10000000).nullable().optional()}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:"Недопустимый статус обслуживания"});
 const id=Number(req.params.id),current=db.prepare("SELECT * FROM vehicle_maintenance WHERE id=? AND tenant_id=?").get(id,req.tenant.tenantId);
 if(!current)return res.status(404).json({error:"Запись обслуживания не найдена"});
 if(p.data.status==="planned"&&current.blocks_booking){
  const overlap=db.prepare("SELECT id FROM bookings WHERE tenant_id=? AND car_id=? AND status='confirmed' AND start_date<? AND end_date>? LIMIT 1").get(req.tenant.tenantId,current.car_id,current.end_date||current.due_date,current.due_date);
  if(overlap)return res.status(409).json({error:"Нельзя запланировать ТО: период пересекается с подтверждённой бронью"});
 }
 let completedOdometerKm=p.data.status==="completed"?(p.data.completedOdometerKm??current.completed_odometer_km??null):null;
 if(completedOdometerKm!==null){
  const latest=db.prepare("SELECT COALESCE((SELECT oc.odometer_km FROM vehicle_event_odometer_corrections oc WHERE oc.tenant_id=e.tenant_id AND oc.vehicle_event_id=e.id ORDER BY oc.id DESC LIMIT 1),e.odometer_km) odometerKm FROM vehicle_events e WHERE e.tenant_id=? AND e.car_id=? ORDER BY e.id DESC LIMIT 1").get(req.tenant.tenantId,current.car_id);
  if(latest&&completedOdometerKm<latest.odometerKm)return res.status(409).json({error:"Пробег при выполнении ТО не может быть меньше последнего зафиксированного пробега ("+latest.odometerKm+" км)"});
 }
 const completedAt=p.data.status==="completed"?"CURRENT_TIMESTAMP":"NULL";
 db.prepare(`UPDATE vehicle_maintenance SET status=?,completed_at=${completedAt},completed_odometer_km=? WHERE id=? AND tenant_id=?`).run(p.data.status,completedAt==="NULL"?null:completedOdometerKm,id,req.tenant.tenantId);
 writeAudit(req,"maintenance.status.update","vehicle_maintenance",id,{status:p.data.status,completedOdometerKm});
 res.json({ok:true,status:p.data.status,completedOdometerKm});
});
app.post("/api/bookings/:id/signature",auth,(req,res)=>{
 const p=z.object({signerName:z.string().trim().min(2).max(100),accepted:z.literal(true)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:"Подтвердите согласие и укажите ФИО"});
 const id=Number(req.params.id),b=db.prepare("SELECT id,status,review_status reviewStatus FROM bookings WHERE id=? AND tenant_id=? AND user_id=?").get(id,req.tenant.tenantId,req.user.id);if(!b)return res.status(404).json({error:"Бронирование не найдено"});
 if(b.status!=="confirmed"||b.reviewStatus!=="approved")return res.status(409).json({error:"Подтверждение договора доступно после проверки документов и подтверждения бронирования менеджером"});
 db.prepare(`INSERT INTO contract_signatures(tenant_id,booking_id,user_id,signer_name,accepted,ip_hash) VALUES(?,?,?,?,?,?) ON CONFLICT(booking_id) DO UPDATE SET signer_name=excluded.signer_name,accepted=1,signed_at=CURRENT_TIMESTAMP,ip_hash=excluded.ip_hash`).run(req.tenant.tenantId,id,req.user.id,p.data.signerName,1,crypto.createHash("sha256").update(String(req.ip)).digest("hex"));
 res.json({ok:true,signedAt:db.prepare("SELECT signed_at signedAt FROM contract_signatures WHERE tenant_id=? AND booking_id=?").get(req.tenant.tenantId,id).signedAt,notice:"Зафиксировано подтверждение в приложении; это не квалифицированная электронная подпись."});
});
app.get("/api/admin/signatures",auth,operationsAccess,(req,res)=>res.json({signatures:db.prepare("SELECT s.booking_id bookingId,s.signer_name signerName,s.signed_at signedAt,u.email,b.start_date startDate,b.end_date endDate FROM contract_signatures s JOIN users u ON u.id=s.user_id JOIN bookings b ON b.id=s.booking_id AND b.tenant_id=s.tenant_id WHERE s.tenant_id=? ORDER BY s.signed_at DESC").all(req.tenant.tenantId)}));

app.use("/api",(_,res)=>res.status(404).json({error:"API endpoint not found"}));
app.use((err,req,res,next)=>{console.error(err);if(res.headersSent)return next(err);res.status(500).json({error:"Внутренняя ошибка сервера"});});
app.listen(PORT,()=>console.log(`TopAvto running: http://localhost:${PORT}`));
