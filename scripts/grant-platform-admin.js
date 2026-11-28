import "dotenv/config";
import { db } from "../src/db.js";

const phoneInput = String(process.argv[2] || "").trim();
const digits = phoneInput.replace(/\D/g, "");
const phone = (phoneInput.startsWith("+") || phoneInput.startsWith("00") || (digits.length === 11 && digits[0] === "7")) ? "+" + (phoneInput.startsWith("00") ? digits.slice(2) : digits) : null;
const confirmed = process.argv.includes("--confirm");
if (!email || !confirmed) {
  console.error("Usage: npm run platform:grant-admin -- <existing-account-email> --confirm");
  process.exit(2);
}
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error("A valid account email is required.");
  process.exit(2);
}
const user = db.prepare("SELECT id,name,email,role,is_active FROM users WHERE email=? COLLATE NOCASE").get(email);
if (!user || user.role !== "customer" || !user.is_active) {
  console.error("No active ordinary user account found. Platform privileges were not changed.");
  process.exit(1);
}
const existing = db.prepare("SELECT status FROM platform_admins WHERE user_id=?").get(user.id);
if (existing?.status === "active") {
  console.log("This account is already an active platform operator.");
  process.exit(0);
}
db.prepare("INSERT INTO platform_admins(user_id,status) VALUES(?,'active') ON CONFLICT(user_id) DO UPDATE SET status='active'").run(user.id);
console.log("Granted platform-operator access to account " + user.id + " (" + (user.phone || user.phone_e164) + ").");
console.log("The account can now sign in through the isolated platform login. Protect the server and database; run this command only as an authorized operator.");
