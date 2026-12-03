import "dotenv/config";
import bcrypt from "bcryptjs";
import { db } from "../src/db.js";

const confirmed = process.argv.includes("--confirm");
const phoneInput = String(process.env.PLATFORM_ADMIN_PHONE || "").trim();
const name = String(process.env.PLATFORM_ADMIN_NAME || "").trim();
const password = String(process.env.PLATFORM_ADMIN_PASSWORD || "");

function normalizePhone(value) {
  const raw = String(value || "").trim();
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 11 && digits[0] === "8" && !raw.startsWith("+")) digits = "7" + digits.slice(1);
  if (digits.length === 10 && !raw.startsWith("+")) digits = "7" + digits;
  const explicit = raw.startsWith("+") || raw.startsWith("00") ||
    (digits.length === 11 && digits[0] === "7" && raw.replace(/\D/g, "").length === 11);
  return explicit && /^\d{8,15}$/.test(digits) ? "+" + digits : null;
}

const phone = normalizePhone(phoneInput);
if (!confirmed || !phone || !name || name.length > 80 || password.length < 12 || password.length > 100) {
  console.error("Required: PLATFORM_ADMIN_PHONE, PLATFORM_ADMIN_NAME, PLATFORM_ADMIN_PASSWORD (12-100 chars), and --confirm.");
  console.error("Example: PLATFORM_ADMIN_PHONE=+79990000000 PLATFORM_ADMIN_NAME='Platform Owner' PLATFORM_ADMIN_PASSWORD set only for this shell session.");
  process.exitCode = 2;
} else {
  try {
    const email = "phone." + phone.replace(/\D/g, "") + "@phone.topavto.local";
    const run = db.transaction(() => {
      let user = db.prepare("SELECT id,name,role,is_active FROM users WHERE phone_e164=?").get(phone);
      let created = false;
      if (user) {
        if (user.role !== "customer" || !user.is_active) {
          throw new Error("This phone belongs to an inactive or protected account. No changes were made.");
        }
      } else {
        const result = db.prepare(`
          INSERT INTO users(name,email,phone,phone_e164,password_hash,role,is_active,must_change_password)
          VALUES(?,?,?,?,?,'customer',1,1)
        `).run(name, email, phone, phone, bcrypt.hashSync(password, 12));
        user = { id: Number(result.lastInsertRowid), name, role: "customer", is_active: 1 };
        created = true;
      }
      db.prepare("INSERT INTO platform_admins(user_id,status) VALUES(?,'active') ON CONFLICT(user_id) DO UPDATE SET status='active'").run(user.id);
      db.prepare(`
        INSERT INTO platform_audit_logs(actor_user_id,actor_type,action,entity_type,entity_id,details_json)
        VALUES(?,'service','platform.operator.bootstrap','user',? ,?)
      `).run(user.id, String(user.id), JSON.stringify({ created, phone }));
      return { id: user.id, name: user.name, created };
    });
    const result = run();
    console.log(JSON.stringify({
      ok: true,
      userId: result.id,
      name: result.name,
      phone,
      accountCreated: result.created,
      platformOperator: "active",
      mustChangePassword: result.created
    }, null, 2));
    if (result.created) console.log("The new operator must change the temporary password after first sign-in.");
    else console.log("Existing account password was not changed.");
  } catch (error) {
    console.error("Platform operator bootstrap failed: " + error.message);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
