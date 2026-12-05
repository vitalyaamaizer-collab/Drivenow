import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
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

const env = {
  ...process.env,
  NODE_ENV: "development",
  TENANT_ISOLATION_PREFLIGHT_SKIP_FOR_TESTS: "true",
  PORT: String(port),
  AUTH_RATE_LIMIT: "100",
  DATABASE_FILE: databaseFile,
  PRIVATE_UPLOADS_DIR: uploadsDir,
  JWT_SECRET: "playwright-e2e-secret-that-is-longer-than-thirty-two-characters",
  ADMIN_EMAIL: "playwright-admin@example.test",
  ADMIN_PHONE: adminPhone,
  ADMIN_PASSWORD: adminPassword
};

const server = spawn(process.execPath, ["src/server.js"], {
  cwd: process.cwd(),
  env,
  stdio: "inherit"
});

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
  if (!stopping) {
    console.error("TopAvto E2E server exited unexpectedly:", code);
    process.exitCode = code || 1;
  }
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
if (!ready) {
  await stop();
  throw new Error("TopAvto E2E server did not become ready");
}

// Seed a platform-only operator in this disposable database. No tenant membership.
const db = new Database(databaseFile);
const hash = bcrypt.hashSync(operatorPassword, 10);
const operatorId = Number(db.prepare(
  "INSERT INTO users(name,email,phone,phone_e164,password_hash,role) VALUES(?,?,?,?,?,'customer')"
).run("Playwright Platform Operator", "playwright-operator@example.test", operatorPhone, operatorPhone, hash).lastInsertRowid);
db.prepare("INSERT INTO platform_admins(user_id,status) VALUES(?,'active')").run(operatorId);
db.close();

console.log("TopAvto Playwright E2E server ready on", port);
