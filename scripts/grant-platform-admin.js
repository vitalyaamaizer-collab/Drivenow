import "dotenv/config";
import { db } from "../src/db.js";

const rawPhone = String(process.argv[2] || "").trim();
const confirmed = process.argv.includes("--confirm");
const digits = rawPhone.replace(/\D/g, "");
const normalized = digits.length === 11 && digits[0] === "8" ? "7" + digits.slice(1)
  : digits.length === 10 ? "7" + digits
  : digits;
const phone = /^7\d{10}$/.test(normalized) ? "+" + normalized : null;

if (!phone || !confirmed) {
  console.error("Usage: npm run platform:grant-admin -- <existing-account-phone> --confirm");
  process.exit(2);
}
const user = db.prepare("SELECT id,name,phone,phone_e164,role,is_active FROM users WHERE phone_e164=?").get(phone);
if (!user || user.role !== "customer" || !user.is_active) {
  console.error("No active ordinary account found for this phone. Platform privileges were not changed.");
  process.exit(1);
}
const existing = db.prepare("SELECT status FROM platform_admins WHERE user_id=?").get(user.id);
if (existing?.status === "active") {
  console.log("This account is already an active platform operator.");
  process.exit(0);
}
db.prepare("INSERT INTO platform_admins(user_id,status) VALUES(?,'active') ON CONFLICT(user_id) DO UPDATE SET status='active'").run(user.id);
console.log("Granted platform-operator access to account " + user.id + " (" + user.phone_e164 + ").");
console.log("Run only against the intended environment after verifying the account owner.");
