import "dotenv/config";
import { db } from "../src/db.js";

const userId = Number(process.argv[2]);
const rawPhone = String(process.argv[3] || "").trim();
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
const phone = normalizePhone(rawPhone);
if (!Number.isSafeInteger(userId) || userId < 1 || !phone || !confirmed) {
  console.error("Usage: npm run phone:assign -- <user-id> <phone-in-E.164> --confirm");
  process.exit(2);
}
const user = db.prepare("SELECT id,is_active FROM users WHERE id=?").get(userId);
if (!user || !user.is_active) {
  console.error("An active account with this user ID was not found.");
  process.exit(1);
}
const existing = db.prepare("SELECT id,phone,phone_e164 FROM users WHERE id<>?").all(userId).find(row => normalizePhone(row.phone_e164 || row.phone) === phone);
if (existing) {
  console.error("This phone number is already assigned to another account. Accounts will not be merged.");
  process.exit(1);
}
db.prepare("UPDATE users SET phone=?,phone_e164=?,token_version=token_version+1 WHERE id=?").run(phone,phone,userId);
console.log("Phone login assigned to account " + userId + ". Existing sessions were revoked; the password and account roles were preserved.");
