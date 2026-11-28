import "dotenv/config";
import { db } from "../src/db.js";

const phoneInput = String(process.argv[2] || "").trim();
const confirmed = process.argv.includes("--confirm");
const normalizePhone = value => {
  const raw = String(value || "").trim();
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 11 && digits[0] === "8" && !raw.startsWith("+")) digits = "7" + digits.slice(1);
  if (digits.length === 10 && !raw.startsWith("+")) digits = "7" + digits;
  const explicit = raw.startsWith("+") || raw.startsWith("00") ||
    (digits.length === 11 && digits[0] === "7" && raw.replace(/\D/g, "").length === 11);
  return explicit && /^\d{8,15}$/.test(digits) ? "+" + digits : null;
};
const phone = normalizePhone(phoneInput);
if (!phone || !confirmed) {
  console.error("Usage: npm run platform:grant-admin -- <existing-account-phone-in-E.164> --confirm");
  process.exit(2);
}
const user = db.prepare("SELECT id,name,email,phone,phone_e164,role,is_active FROM users WHERE phone_e164=?").get(phone);
if (!user || user.role !== "customer" || !user.is_active) {
  console.error("No active ordinary user account with this phone number was found. Platform privileges were not changed.");
  process.exit(1);
}
const existing = db.prepare("SELECT status FROM platform_admins WHERE user_id=?").get(user.id);
if (existing?.status === "active") {
  console.log("This account is already an active platform operator.");
  process.exit(0);
}
db.prepare("INSERT INTO platform_admins(user_id,status) VALUES(?,'active') ON CONFLICT(user_id) DO UPDATE SET status='active'").run(user.id);
console.log("Granted platform-operator access to account " + user.id + " (" + (user.phone || user.phone_e164) + ").");
console.log("The account can now sign in through the isolated phone-based platform login. Protect the server and database; run this command only as an authorized operator.");
