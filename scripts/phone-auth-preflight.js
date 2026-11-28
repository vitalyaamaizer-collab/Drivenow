import "dotenv/config";
import { db } from "../src/db.js";

const normalize=value=>{
 const raw=String(value||"").trim();let digits=raw.replace(/\D/g,"");
 if(digits.startsWith("00"))digits=digits.slice(2);
 if(digits.length===11&&digits[0]==="8"&&!raw.startsWith("+"))digits="7"+digits.slice(1);
 if(digits.length===10&&!raw.startsWith("+"))digits="7"+digits;
 const explicit=raw.startsWith("+")||raw.startsWith("00")||(digits.length===11&&digits[0]==="7"&&raw.replace(/\D/g,"").length===11);
 return explicit&&/^\d{8,15}$/.test(digits)?"+"+digits:null;
};
const users=db.prepare("SELECT id,name,phone,phone_e164 FROM users WHERE is_active=1 ORDER BY id").all();
const byPhone=new Map();
for(const user of users){const phone=normalize(user.phone_e164||user.phone);if(phone){if(!byPhone.has(phone))byPhone.set(phone,[]);byPhone.get(phone).push(user.id);}}
const duplicates=[...byPhone.entries()].filter(([,ids])=>ids.length>1);
const missing=users.filter(user=>!user.phone_e164||!normalize(user.phone_e164));
const staff=db.prepare("SELECT COUNT(DISTINCT u.id) count FROM users u JOIN tenant_memberships m ON m.user_id=u.id WHERE u.is_active=1 AND m.status='active' AND m.tenant_role IN ('owner','manager')").get().count;
const operators=db.prepare("SELECT COUNT(*) count FROM users u JOIN platform_admins p ON p.user_id=u.id WHERE u.is_active=1 AND p.status='active'").get().count;
const report={activeAccounts:users.length,activeStaffAccounts:staff,activePlatformOperators:operators,accountsReady:users.length-missing.length,accountsMissingUniquePhone:missing.length,duplicatePhoneGroups:duplicates.length,missingAccountIds:missing.map(user=>user.id),duplicateGroups:duplicates.map(([phone,ids])=>({phone,accountIds:ids}))};
console.log(JSON.stringify(report,null,2));
if(missing.length||duplicates.length){console.error("Phone-auth rollout blocked: assign a unique E.164 phone to every active account before enabling phone-only login.");process.exitCode=1;}
