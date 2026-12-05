import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";

const port = Number(process.env.TOPAVTO_E2E_PORT || 4179);
const dir = await mkdtemp(path.join(tmpdir(), "topavto-playwright-"));
const databaseFile = path.join(dir, "e2e.sqlite");
const uploadsDir = path.join(dir, "uploads");
await mkdir(uploadsDir, { recursive: true });

const adminPhone = "+79990000008";
const adminPassword = "browser-admin-password-123";
const operatorPhone = "+79990000009";
const operatorPassword = "platform-operator-password-123";
const managerPhone = "+79990000010";
const managerPassword = "browser-manager-password-123";

const env = {
  ...process.env,
  NODE_ENV: "development",
  TENANT_ISOLATION_PREFLIGHT_SKIP_FOR_TESTS: "true",
  TENANT_DOMAIN_MAP: JSON.stringify({ "topavto.test": "topavto", "second-rental.test": "second-rental" }),
  PORT: String(port),
  AUTH_RATE_LIMIT: "100",
  DATABASE_FILE: databaseFile,
  PRIVATE_UPLOADS_DIR: uploadsDir,
  JWT_SECRET: "playwright-e2e-secret-that-is-longer-than-thirty-two-characters",
  ADMIN_EMAIL: "playwright-admin@example.test",
  ADMIN_PHONE: adminPhone,
  ADMIN_PASSWORD: adminPassword
};

const server = spawn(process.execPath, ["src/server.js"], { cwd: process.cwd(), env, stdio: "inherit" });
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  if (server.exitCode === null) server.kill("SIGTERM");
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
process.on("SIGTERM", () => { void stop(); });
process.on("SIGINT", () => { void stop(); });
server.on("exit", code => {
  if (!stopping) { console.error("TopAvto E2E server exited unexpectedly:", code); process.exitCode = code || 1; }
});

let ready = false;
for (let attempt = 0; attempt < 160; attempt++) {
  if (server.exitCode !== null) break;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    if (response.ok) { ready = true; break; }
  } catch {}
  await new Promise(resolve => setTimeout(resolve, 250));
}
if (!ready) { await stop(); throw new Error("TopAvto E2E server did not become ready"); }

const db = new Database(databaseFile);
const operatorHash = bcrypt.hashSync(operatorPassword, 10);
const operatorId = Number(db.prepare("INSERT INTO users(name,email,phone,phone_e164,password_hash,role,must_change_password) VALUES(?,?,?,?,?,'customer',0)")
  .run("Playwright Platform Operator", "playwright-operator@example.test", operatorPhone, operatorPhone, operatorHash).lastInsertRowid);
db.prepare("INSERT INTO platform_admins(user_id,status) VALUES(?,'active')").run(operatorId);

const topavto = db.prepare("SELECT id FROM tenants WHERE slug='topavto'").get();
if (!topavto) throw new Error("TopAvto tenant was not initialized");
const secondTenantId = Number(db.prepare("INSERT INTO tenants(name,slug,status,plan_code) VALUES('Second Rental Test','second-rental','trial','starter')").run().lastInsertRowid);
const managerHash = bcrypt.hashSync(managerPassword, 10);
const managerId = Number(db.prepare("INSERT INTO users(name,email,phone,phone_e164,password_hash,role,staff_role,staff_position,must_change_password) VALUES(?,?,?,?,?,'customer','manager','manager',0)")
  .run("Playwright Manager", "playwright-manager@example.test", managerPhone, managerPhone, managerHash).lastInsertRowid);
const addMembership = db.prepare("INSERT INTO tenant_memberships(tenant_id,user_id,tenant_role,status) VALUES(?,?,?,'active')");
addMembership.run(topavto.id, managerId, "manager");
addMembership.run(secondTenantId, managerId, "manager");
db.prepare("INSERT INTO cars(tenant_id,name,year,class,price_per_day,transmission,fuel,seats,image_url,active) VALUES(?,?,2025,'Test',1900,'Automatic','Petrol',5,'https://example.test/car.jpg',1)")
  .run(secondTenantId, "Second Tenant Exclusive Car");
db.close();

console.log("TopAvto Playwright E2E server ready on", port);
