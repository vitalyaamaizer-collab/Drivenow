import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTenantColumns, ensureTenantScopedProfileDocumentUniqueness, ensureTenantScopedCatalogCodes } from "./tenant-schema.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const dbFile = path.resolve(process.env.DATABASE_FILE || path.join(here, "../data/drivenow.sqlite"));
fs.mkdirSync(path.dirname(dbFile), { recursive: true });
export const db = new Database(dbFile);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
 email TEXT NOT NULL UNIQUE COLLATE NOCASE, phone TEXT,
 password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'customer'
 CHECK(role IN ('customer','admin')), is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS cars (
 id INTEGER PRIMARY KEY, name TEXT NOT NULL, year INTEGER NOT NULL, class TEXT NOT NULL,
 price_per_day INTEGER NOT NULL CHECK(price_per_day>0), transmission TEXT NOT NULL,
 fuel TEXT NOT NULL, seats INTEGER NOT NULL DEFAULT 5, image_url TEXT NOT NULL,
 active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS bookings (
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id),
 car_id INTEGER NOT NULL REFERENCES cars(id), start_date TEXT NOT NULL, end_date TEXT NOT NULL,
 days INTEGER NOT NULL CHECK(days>0), price_per_day INTEGER NOT NULL, total_price INTEGER NOT NULL,
 status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status IN ('confirmed','cancelled','completed')),
 customer_name TEXT NOT NULL, customer_phone TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings(user_id);
CREATE INDEX IF NOT EXISTS idx_bookings_car_dates ON bookings(car_id,start_date,end_date);
CREATE TABLE IF NOT EXISTS documents (
 id INTEGER PRIMARY KEY AUTOINCREMENT, booking_id INTEGER NOT NULL REFERENCES bookings(id),
 user_id INTEGER NOT NULL REFERENCES users(id), document_type TEXT NOT NULL CHECK(document_type IN ('passport','driver_license')),
 original_name TEXT NOT NULL, stored_name TEXT NOT NULL UNIQUE, mime_type TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 review_note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 reviewed_at TEXT
);
CREATE TABLE IF NOT EXISTS payments (
 id INTEGER PRIMARY KEY AUTOINCREMENT, booking_id INTEGER NOT NULL REFERENCES bookings(id),
 user_id INTEGER NOT NULL REFERENCES users(id), provider TEXT NOT NULL DEFAULT 'manual',
 provider_session_id TEXT UNIQUE, amount INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT 'RUB',
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','failed','refunded')),
 provider_order_id TEXT UNIQUE, payment_url TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, paid_at TEXT
);
CREATE TABLE IF NOT EXISTS notifications (
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id),
 title TEXT NOT NULL, body TEXT NOT NULL, read_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS profile_documents (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 document_type TEXT NOT NULL CHECK(document_type IN ('passport','driver_license')),
 original_name TEXT NOT NULL,
 stored_name TEXT NOT NULL UNIQUE,
 mime_type TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(user_id,document_type)
);
CREATE INDEX IF NOT EXISTS idx_profile_documents_user ON profile_documents(user_id);
CREATE INDEX IF NOT EXISTS idx_documents_booking ON documents(booking_id);
CREATE INDEX IF NOT EXISTS idx_payments_booking ON payments(booking_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id,created_at);
`);

// Fixed long-rental daily prices are configured per vehicle. Existing bookings keep their stored totals.
const rentalPriceColumns = new Set(db.prepare("PRAGMA table_info(cars)").all().map(column => column.name));
if (!rentalPriceColumns.has("price_7_13")) db.exec("ALTER TABLE cars ADD COLUMN price_7_13 INTEGER CHECK(price_7_13 IS NULL OR price_7_13>0)");
if (!rentalPriceColumns.has("price_14_plus")) db.exec("ALTER TABLE cars ADD COLUMN price_14_plus INTEGER CHECK(price_14_plus IS NULL OR price_14_plus>0)");

// Phone/password authentication migration; user IDs and booking relations remain unchanged.
const phoneUserColumns=new Set(db.prepare("PRAGMA table_info(users)").all().map(c=>c.name));
if(!phoneUserColumns.has("phone_e164"))db.exec("ALTER TABLE users ADD COLUMN phone_e164 TEXT");
const normalizeRuPhone=value=>{let d=String(value||"").replace(/\D/g,"");if(d.length===11&&d[0]==="8")d="7"+d.slice(1);if(d.length===10)d="7"+d;return /^7\d{10}$/.test(d)?"+"+d:null;};
const existingPhones=db.prepare("SELECT id,phone FROM users WHERE phone IS NOT NULL AND TRIM(phone)<>''").all();const counts=new Map();for(const u of existingPhones){const p=normalizeRuPhone(u.phone);if(p)counts.set(p,(counts.get(p)||0)+1);}const setPhone=db.prepare("UPDATE users SET phone_e164=? WHERE id=?");for(const u of existingPhones){const p=normalizeRuPhone(u.phone);if(p&&counts.get(p)===1)setPhone.run(p,u.id);}
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_e164 ON users(phone_e164) WHERE phone_e164 IS NOT NULL");

// Safe additive migration for existing demo databases.
const paymentColumns = new Set(db.prepare("PRAGMA table_info(payments)").all().map(column => column.name));
if (!paymentColumns.has("provider_order_id")) db.exec("ALTER TABLE payments ADD COLUMN provider_order_id TEXT");
if (!paymentColumns.has("payment_url")) db.exec("ALTER TABLE payments ADD COLUMN payment_url TEXT");

 if (db.prepare("SELECT COUNT(*) AS count FROM cars").get().count === 0) {
 const rows = [
 [1,"Kia Rio",2022,"Эконом",3500,"Автомат","6.1 л/100 км",5,"https://images.unsplash.com/photo-1552519507-da3b142c6e3d?auto=format&fit=crop&w=1100&q=85"],
 [2,"Hyundai Solaris",2023,"Эконом",4000,"Автомат","6.4 л/100 км",5,"https://images.unsplash.com/photo-1619767886558-efdc259cde1a?auto=format&fit=crop&w=1100&q=85"],
 [3,"Toyota Corolla",2023,"Комфорт",5500,"Автомат","6.7 л/100 км",5,"https://images.unsplash.com/photo-1621007947382-bb3c3994e3fb?auto=format&fit=crop&w=1100&q=85"],
 [4,"Volkswagen Jetta",2022,"Комфорт",6000,"Автомат","7.0 л/100 км",5,"https://images.unsplash.com/photo-1590362891991-f776e747a588?auto=format&fit=crop&w=1100&q=85"],
 [5,"Kia Sportage",2023,"Кроссовер",7500,"Автомат","8.2 л/100 км",5,"https://images.unsplash.com/photo-1519641471654-76ce0107ad1b?auto=format&fit=crop&w=1100&q=85"],
 [6,"Toyota RAV4",2024,"Кроссовер",8500,"Автомат","7.8 л/100 км",5,"https://images.unsplash.com/photo-1533473359331-0135ef1b58bf?auto=format&fit=crop&w=1100&q=85"],
 [7,"BMW 5 Series",2022,"Бизнес",14000,"Автомат","8.5 л/100 км",5,"https://images.unsplash.com/photo-1555215695-3004980ad54e?auto=format&fit=crop&w=1100&q=85"],
 [8,"Mercedes-Benz E-Class",2023,"Бизнес",16000,"Автомат","8.1 л/100 км",5,"https://images.unsplash.com/photo-1618843479313-40f8afb4b4d8?auto=format&fit=crop&w=1100&q=85"]
 ];
 const ins = db.prepare(`INSERT INTO cars(id,name,year,class,price_per_day,transmission,fuel,seats,image_url)
 VALUES(?,?,?,?,?,?,?,?,?)`);
 const tx = db.transaction(items => items.forEach(r => ins.run(...r)));
 tx(rows);
}
if (process.env.ADMIN_EMAIL || process.env.ADMIN_PASSWORD) {
 const adminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
 const adminPassword = String(process.env.ADMIN_PASSWORD || "");
 if (!adminEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) {
  throw new Error("ADMIN_EMAIL must be a valid email when configuring the admin account.");
 }
 if (adminPassword.length < 12 || adminPassword.length > 100) {
  throw new Error("ADMIN_PASSWORD must be between 12 and 100 characters when configuring the admin account.");
 }
 const found = db.prepare("SELECT id,role FROM users WHERE email=?").get(adminEmail);
 const passwordHash = bcrypt.hashSync(adminPassword,12);
 if (found && found.role !== "admin") {
  throw new Error("ADMIN_EMAIL belongs to a non-admin account. Choose a dedicated administrator email.");
 }
 if (found) {
  db.prepare("UPDATE users SET name=?,password_hash=? WHERE id=?")
   .run(process.env.ADMIN_NAME || "DriveNow Admin", passwordHash, found.id);
 } else {
  db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,'admin')")
   .run(process.env.ADMIN_NAME || "DriveNow Admin", adminEmail, passwordHash);
 }
}

// Stage 6: vehicle operations, inspections and penalties (safe additive migration)
db.exec(`
CREATE TABLE IF NOT EXISTS vehicle_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 booking_id INTEGER NOT NULL REFERENCES bookings(id),
 car_id INTEGER NOT NULL REFERENCES cars(id),
 event_type TEXT NOT NULL CHECK(event_type IN ('handover','return')),
 odometer_km INTEGER NOT NULL CHECK(odometer_km>=0),
 fuel_level INTEGER NOT NULL CHECK(fuel_level BETWEEN 0 AND 100),
 condition_notes TEXT NOT NULL DEFAULT '',
 photo_name TEXT,
 signed_by TEXT NOT NULL,
 signature_text TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(booking_id,event_type)
);
CREATE TABLE IF NOT EXISTS vehicle_event_photos (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 vehicle_event_id INTEGER NOT NULL REFERENCES vehicle_events(id) ON DELETE CASCADE,
 original_name TEXT NOT NULL,
 stored_name TEXT NOT NULL UNIQUE,
 mime_type TEXT NOT NULL CHECK(mime_type IN ('image/jpeg','image/png')),
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_vehicle_event_photos_event ON vehicle_event_photos(vehicle_event_id);
CREATE TABLE IF NOT EXISTS penalties (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 booking_id INTEGER NOT NULL REFERENCES bookings(id),
 reason TEXT NOT NULL,
 amount INTEGER NOT NULL CHECK(amount>0),
 status TEXT NOT NULL DEFAULT 'unpaid' CHECK(status IN ('unpaid','paid','waived')),
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TEXT
);
CREATE TABLE IF NOT EXISTS contract_signatures (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id),
 user_id INTEGER NOT NULL REFERENCES users(id),
 signer_name TEXT NOT NULL,
 accepted INTEGER NOT NULL CHECK(accepted=1),
 signed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 ip_hash TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_vehicle_events_booking ON vehicle_events(booking_id);
CREATE INDEX IF NOT EXISTS idx_penalties_booking ON penalties(booking_id);
`);

// Extend inspection records additively; existing events remain readable and printable.
const vehicleEventColumns = db.pragma("table_info(vehicle_events)");
if (!vehicleEventColumns.some(column => column.name === "signature_data")) {
 db.exec("ALTER TABLE vehicle_events ADD COLUMN signature_data TEXT NOT NULL DEFAULT ''");
}
if (!vehicleEventColumns.some(column => column.name === "damage_marks_json")) {
 db.exec("ALTER TABLE vehicle_events ADD COLUMN damage_marks_json TEXT NOT NULL DEFAULT '[]'");
}
if (!vehicleEventColumns.some(column => column.name === "inventory_json")) {
 db.exec("ALTER TABLE vehicle_events ADD COLUMN inventory_json TEXT NOT NULL DEFAULT '[]'");
}



// Odometer corrections are append-only: the original inspection reading is never overwritten.
db.exec(`
CREATE TABLE IF NOT EXISTS vehicle_event_odometer_corrections (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 vehicle_event_id INTEGER NOT NULL REFERENCES vehicle_events(id),
 odometer_km INTEGER NOT NULL CHECK(odometer_km>=0),
 reason TEXT NOT NULL,
 corrected_by INTEGER NOT NULL REFERENCES users(id),
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_vehicle_event_odometer_corrections_event ON vehicle_event_odometer_corrections(vehicle_event_id,id);
`);

// Stage 8 uses the safe additive payment migration defined above.

// Stage 7: one-time conversion of legacy demo prices to Russian rubles.
 db.exec(`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
 // One-time TopAvto fleet replacement. Keep cars referenced by bookings for history,
 // but deactivate them; remove only cars that have never been booked.
 const fleetMigration = db.prepare("SELECT value FROM app_settings WHERE key='topavto_fleet_v1'").get();
 if (!fleetMigration) {
  const newFleet = [
   ["Honda Freed",2022,"Минивэн",2300,"Автомат","Бензин · расход уточняется",6,"https://images.unsplash.com/photo-1519641471654-76ce0107ad1b?auto=format&fit=crop&w=1100&q=85"],
   ["Хендай Солярис",2022,"Эконом",2700,"Автомат","Бензин · расход уточняется",5,"https://images.unsplash.com/photo-1619767886558-efdc259cde1a?auto=format&fit=crop&w=1100&q=85"],
   ["Хендай Крета",2022,"Кроссовер",3500,"Автомат","Бензин · расход уточняется",5,"https://images.unsplash.com/photo-1533473359331-0135ef1b58bf?auto=format&fit=crop&w=1100&q=85"],
   ["Тойота Пассо",2022,"Эконом",1800,"Автомат","Бензин · расход уточняется",5,"https://images.unsplash.com/photo-1552519507-da3b142c6e3d?auto=format&fit=crop&w=1100&q=85"],
   ["Тойота Королла",2022,"Комфорт",2700,"Автомат","Бензин · расход уточняется",5,"https://images.unsplash.com/photo-1621007947382-bb3c3994e3fb?auto=format&fit=crop&w=1100&q=85"],
   ["Дайхатсу Мира",2022,"Эконом",1800,"Автомат","Бензин · расход уточняется",4,"https://images.unsplash.com/photo-1590362891991-f776e747a588?auto=format&fit=crop&w=1100&q=85"],
   ["Рено Логан",2022,"Эконом",2000,"Механика","Бензин · расход уточняется",5,"https://images.unsplash.com/photo-1552519507-da3b142c6e3d?auto=format&fit=crop&w=1100&q=85"],
   ["Лада Веста",2022,"Комфорт",2000,"Механика","Бензин · расход уточняется",5,"https://images.unsplash.com/photo-1590362891991-f776e747a588?auto=format&fit=crop&w=1100&q=85"],
   ["Киа Рио",2022,"Эконом",2000,"Автомат","Бензин · расход уточняется",5,"https://images.unsplash.com/photo-1619767886558-efdc259cde1a?auto=format&fit=crop&w=1100&q=85"],
   ["Ниссан Блюберд",2022,"Комфорт",1600,"Автомат","Бензин · расход уточняется",5,"https://images.unsplash.com/photo-1621007947382-bb3c3994e3fb?auto=format&fit=crop&w=1100&q=85"],
   ["Киа Сид",2022,"Комфорт",2700,"Автомат","Бензин · расход уточняется",5,"https://images.unsplash.com/photo-1552519507-da3b142c6e3d?auto=format&fit=crop&w=1100&q=85"]
  ];
  const replaceFleet = db.transaction(() => {
   const existing = db.prepare("SELECT id FROM cars").all();
   for (const car of existing) {
    const history = db.prepare("SELECT COUNT(*) count FROM bookings WHERE car_id=?").get(car.id).count;
    if (history) db.prepare("UPDATE cars SET active=0 WHERE id=?").run(car.id);
    else db.prepare("DELETE FROM cars WHERE id=?").run(car.id);
   }
   const add = db.prepare("INSERT INTO cars(name,year,class,price_per_day,transmission,fuel,seats,image_url,active) VALUES(?,?,?,?,?,?,?,?,1)");
   for (const car of newFleet) add.run(...car);
   db.prepare("INSERT INTO app_settings(key,value) VALUES('topavto_fleet_v1','done')").run();
  });
  replaceFleet();
 }
 // One-time replacement of temporary stock images with real model photographs.
 const photoMigration = db.prepare("SELECT value FROM app_settings WHERE key='topavto_real_photos_v1'").get();
 if (!photoMigration) {
  const photos = [
   ["Honda Freed","https://commons.wikimedia.org/wiki/Special:FilePath/2014-2016_Honda_Freed.jpg?width=1200"],
   ["Хендай Солярис","https://upload.wikimedia.org/wikipedia/commons/6/63/Hyundai_Solaris_%28HC%29.jpg"],
   ["Хендай Крета","https://commons.wikimedia.org/wiki/Special:FilePath/2021_Hyundai_Creta_2.0_HTRAC_Prestige_%28Russia%3B_SU2r%29_front_view.jpg?width=1200"],
   ["Тойота Пассо","https://commons.wikimedia.org/wiki/Special:FilePath/2010_Toyota_Passo_%2849882338428%29.jpg?width=1200"],
   ["Тойота Королла","https://commons.wikimedia.org/wiki/Special:FilePath/2002_Toyota_Corolla_T3_VVTi_-_1398cc_1.4_%2895PS%29_Petrol_-_Magma_Red_-_02-2024%2C_Front.jpg?width=1200"],
   ["Дайхатсу Мира","https://commons.wikimedia.org/wiki/Special:FilePath/2002-2004_Daihatsu_Mira.jpg?width=1200"],
   ["Рено Логан","https://commons.wikimedia.org/wiki/Special:FilePath/Renault_Logan_1.6_Expression_2011.jpg?width=1200"],
   ["Лада Веста","https://commons.wikimedia.org/wiki/Special:FilePath/2018_Lada_Vesta_GFL110_silver_front.jpg?width=1200"],
   ["Киа Рио","https://commons.wikimedia.org/wiki/Special:FilePath/Kia_Rio_Sedan_YB.jpg?width=1200"],
   ["Ниссан Блюберд","https://commons.wikimedia.org/wiki/Special:FilePath/Nissan_BLUEBIRD_2.0_SSS_%28HU14%29_front.JPG?width=1200"],
   ["Киа Сид","https://commons.wikimedia.org/wiki/Special:FilePath/2023_Kia_Ceed_Hatchback_1.5_T-GDi_GT_Line_S_%28Front%29.jpg?width=1200"]
  ];
  const updatePhoto = db.prepare("UPDATE cars SET image_url=? WHERE name=? AND active=1");
  db.transaction(() => {
   for (const [name,url] of photos) updatePhoto.run(url,name);
   db.prepare("INSERT INTO app_settings(key,value) VALUES('topavto_real_photos_v1','done')").run();
  })();
 }

// TopAvto: display fleet names in their original Latin-script model names.
// This only renames car records; IDs, bookings, prices and history remain unchanged.
const englishFleetNamesMigration = db.prepare("SELECT value FROM app_settings WHERE key='topavto_english_names_v1'").get();
if (!englishFleetNamesMigration) {
 const names = [
  ["Хендай Солярис","Hyundai Solaris"],
  ["Хендай Крета","Hyundai Creta"],
  ["Тойота Пассо","Toyota Passo"],
  ["Тойота Королла","Toyota Corolla"],
  ["Дайхатсу Мира","Daihatsu Mira"],
  ["Рено Логан","Renault Logan"],
  ["Лада Веста","Lada Vesta"],
  ["Киа Рио","Kia Rio"],
  ["Ниссан Блюберд","Nissan Bluebird"],
  ["Киа Сид","Kia Ceed"]
 ];
 const rename = db.prepare("UPDATE cars SET name=? WHERE name=? AND active=1");
 db.transaction(() => {
  for (const [oldName,newName] of names) rename.run(newName,oldName);
  db.prepare("INSERT INTO app_settings(key,value) VALUES('topavto_english_names_v1','done')").run();
 })();
}

 const currencyMigration = db.prepare("SELECT value FROM app_settings WHERE key='currency_rub_migration_v1'").get();
 if (!currencyMigration) {
  const legacy = db.prepare("SELECT COUNT(*) count FROM cars WHERE price_per_day < 1000").get().count;
  if (legacy > 0) {
   db.transaction(() => {
    db.prepare("UPDATE cars SET price_per_day=price_per_day*100 WHERE price_per_day < 1000").run();
    db.prepare("UPDATE bookings SET price_per_day=price_per_day*100,total_price=total_price*100 WHERE price_per_day < 1000").run();
    db.prepare("UPDATE penalties SET amount=amount*100").run();
    db.prepare("UPDATE payments SET amount=amount*100,currency='RUB'").run();
   })();
  } else {
   db.prepare("UPDATE payments SET currency='RUB'").run();
  }
  db.prepare("INSERT INTO app_settings(key,value) VALUES('currency_rub_migration_v1','done')").run();
 }

 // Fleet maintenance schedule and service history.
 db.exec(`
 CREATE TABLE IF NOT EXISTS vehicle_maintenance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  car_id INTEGER NOT NULL REFERENCES cars(id),
  maintenance_type TEXT NOT NULL,
  description TEXT NOT NULL,
  due_date TEXT NOT NULL,
  odometer_km INTEGER,
  cost INTEGER NOT NULL DEFAULT 0 CHECK(cost>=0),
  status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','completed','cancelled')),
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE INDEX IF NOT EXISTS idx_vehicle_maintenance_car ON vehicle_maintenance(car_id,due_date);
 CREATE INDEX IF NOT EXISTS idx_vehicle_maintenance_status ON vehicle_maintenance(status,due_date);
 `);

 
 // Additional per-vehicle operating expenses (maintenance costs are recorded in vehicle_maintenance).
 db.exec(`
 CREATE TABLE IF NOT EXISTS vehicle_expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  car_id INTEGER NOT NULL REFERENCES cars(id),
  category TEXT NOT NULL CHECK(category IN ('fuel','insurance','wash','tax','parking','fine','other')),
  expense_date TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount>0),
  description TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE INDEX IF NOT EXISTS idx_vehicle_expenses_car_date ON vehicle_expenses(car_id,expense_date);
 CREATE INDEX IF NOT EXISTS idx_vehicle_expenses_date ON vehicle_expenses(expense_date);
 `);

 
 // Staff roles are stored separately from the customer/admin account role to preserve the existing users table constraint.
 const userColumns = db.pragma("table_info(users)");
 if (!userColumns.some(column => column.name === "staff_role")) {
  db.exec("ALTER TABLE users ADD COLUMN staff_role TEXT CHECK(staff_role IS NULL OR staff_role IN ('manager','operator','mechanic','accountant'))");
 }
 const staffPositionColumns=db.pragma("table_info(users)");
 if(!staffPositionColumns.some(column=>column.name==="staff_position"))db.exec("ALTER TABLE users ADD COLUMN staff_position TEXT CHECK(staff_position IS NULL OR staff_position IN ('owner','manager'))");
 // Legacy specialist roles become full-access manager accounts without deleting accounts or history.
 db.exec("UPDATE users SET staff_position=COALESCE(staff_position,'manager'),staff_role='manager' WHERE staff_role IS NOT NULL");

 
 // Promo campaigns and one-time booking redemptions.
 const bookingColumns = db.pragma("table_info(bookings)");
 if (!bookingColumns.some(column => column.name === "review_status")) {
  db.exec("ALTER TABLE bookings ADD COLUMN review_status TEXT NOT NULL DEFAULT 'approved' CHECK(review_status IN ('pending','approved','rejected'))");
 }
 if (!bookingColumns.some(column => column.name === "rejection_reason")) db.exec("ALTER TABLE bookings ADD COLUMN rejection_reason TEXT NOT NULL DEFAULT ''");
 db.exec(`CREATE TABLE IF NOT EXISTS booking_status_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id),
  from_status TEXT,
  to_status TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  actor_user_id INTEGER REFERENCES users(id),
  actor_role TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE INDEX IF NOT EXISTS idx_booking_status_history_booking ON booking_status_history(booking_id,id DESC);`);
 if (!bookingColumns.some(column => column.name === "discount_amount")) {
  db.exec("ALTER TABLE bookings ADD COLUMN discount_amount INTEGER NOT NULL DEFAULT 0");
 }
 if (!bookingColumns.some(column => column.name === "promo_code")) {
  db.exec("ALTER TABLE bookings ADD COLUMN promo_code TEXT");
 }
 db.exec(`
 CREATE TABLE IF NOT EXISTS promo_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  discount_type TEXT NOT NULL CHECK(discount_type IN ('percent','fixed')),
  discount_value INTEGER NOT NULL CHECK(discount_value>0),
  max_uses INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0,
  starts_at TEXT,
  ends_at TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE TABLE IF NOT EXISTS promo_redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  promo_code_id INTEGER NOT NULL REFERENCES promo_codes(id),
  booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  discount_amount INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE INDEX IF NOT EXISTS idx_promo_redemptions_code ON promo_redemptions(promo_code_id);
 `);

 
 // Maintenance windows can reserve a vehicle out of the rental fleet.
 const maintenanceColumns = db.pragma("table_info(vehicle_maintenance)");
 if (!maintenanceColumns.some(column => column.name === "end_date")) {
  db.exec("ALTER TABLE vehicle_maintenance ADD COLUMN end_date TEXT");
 }
 if (!maintenanceColumns.some(column => column.name === "blocks_booking")) {
  db.exec("ALTER TABLE vehicle_maintenance ADD COLUMN blocks_booking INTEGER NOT NULL DEFAULT 0 CHECK(blocks_booking IN (0,1))");
 }
 if (!maintenanceColumns.some(column => column.name === "completed_odometer_km")) {
  db.exec("ALTER TABLE vehicle_maintenance ADD COLUMN completed_odometer_km INTEGER CHECK(completed_odometer_km IS NULL OR completed_odometer_km BETWEEN 0 AND 10000000)");
 }
 if (!maintenanceColumns.some(column => column.name === "block_until_completed")) {
  db.exec("ALTER TABLE vehicle_maintenance ADD COLUMN block_until_completed INTEGER NOT NULL DEFAULT 0 CHECK(block_until_completed IN (0,1))");
 }

 
 // Optional rental services and immutable price snapshots per booking.
 const bookingExtraColumns = db.pragma("table_info(bookings)");
 if (!bookingExtraColumns.some(column => column.name === "extras_total")) {
  db.exec("ALTER TABLE bookings ADD COLUMN extras_total INTEGER NOT NULL DEFAULT 0");
 }
 db.exec(`
 CREATE TABLE IF NOT EXISTS extra_services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_type TEXT NOT NULL CHECK(price_type IN ('daily','fixed')),
  price INTEGER NOT NULL CHECK(price>=0),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE TABLE IF NOT EXISTS booking_extras (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id),
  service_id INTEGER NOT NULL REFERENCES extra_services(id),
  service_name TEXT NOT NULL,
  price_type TEXT NOT NULL CHECK(price_type IN ('daily','fixed')),
  price_each INTEGER NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity BETWEEN 1 AND 10),
  total_price INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE INDEX IF NOT EXISTS idx_booking_extras_booking ON booking_extras(booking_id);
 CREATE INDEX IF NOT EXISTS idx_extra_services_active ON extra_services(active);
 `);

 
 // Per-booking savings from each vehicle's configured 7–13 and 14+ day rates.
 const longRentalColumns = db.pragma("table_info(bookings)");
 if (!longRentalColumns.some(column => column.name === "long_rental_discount")) {
  db.exec("ALTER TABLE bookings ADD COLUMN long_rental_discount INTEGER NOT NULL DEFAULT 0");
 }
 // The legacy rental_discount_rules table is intentionally not created or used.
 // Existing installations may retain the old table; it is left untouched for data safety.

 
 // Append-only operational audit trail. Details must contain identifiers and non-sensitive metadata only.
 db.exec(`
 CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER REFERENCES users(id),
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON audit_logs(entity_type,entity_id);
 `);

 
 // Configurable customer loyalty programme. Disabled until the operator chooses rates.
 const loyaltyUserColumns = db.pragma("table_info(users)");
 if (!loyaltyUserColumns.some(column => column.name === "loyalty_points")) {
  db.exec("ALTER TABLE users ADD COLUMN loyalty_points INTEGER NOT NULL DEFAULT 0 CHECK(loyalty_points>=0)");
 }
 const loyaltyBookingColumns = db.pragma("table_info(bookings)");
 if (!loyaltyBookingColumns.some(column => column.name === "loyalty_points_used")) {
  db.exec("ALTER TABLE bookings ADD COLUMN loyalty_points_used INTEGER NOT NULL DEFAULT 0");
 }
 if (!loyaltyBookingColumns.some(column => column.name === "loyalty_discount")) {
  db.exec("ALTER TABLE bookings ADD COLUMN loyalty_discount INTEGER NOT NULL DEFAULT 0");
 }
 db.exec(`
 CREATE TABLE IF NOT EXISTS loyalty_settings (
  id INTEGER PRIMARY KEY CHECK(id=1),
  earn_percent INTEGER NOT NULL DEFAULT 0 CHECK(earn_percent BETWEEN 0 AND 20),
  max_redeem_percent INTEGER NOT NULL DEFAULT 0 CHECK(max_redeem_percent BETWEEN 0 AND 50),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 INSERT OR IGNORE INTO loyalty_settings(id,earn_percent,max_redeem_percent) VALUES(1,0,0);
 CREATE TABLE IF NOT EXISTS loyalty_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  booking_id INTEGER REFERENCES bookings(id),
  event_type TEXT NOT NULL CHECK(event_type IN ('earn','redeem','refund')),
  points INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  amount_rub INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_user ON loyalty_ledger(user_id,id DESC);
 CREATE UNIQUE INDEX IF NOT EXISTS idx_loyalty_ledger_booking_event ON loyalty_ledger(booking_id,event_type) WHERE booking_id IS NOT NULL;
 `);

 
 // Incident reports connect vehicle condition, evidence and any customer charge.
 db.exec(`
 CREATE TABLE IF NOT EXISTS vehicle_incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id),
  car_id INTEGER NOT NULL REFERENCES cars(id),
  incident_type TEXT NOT NULL CHECK(incident_type IN ('damage','accident','traffic_fine','fuel','other')),
  description TEXT NOT NULL,
  amount INTEGER NOT NULL DEFAULT 0 CHECK(amount>=0),
  charge_customer INTEGER NOT NULL DEFAULT 0 CHECK(charge_customer IN (0,1)),
  status TEXT NOT NULL DEFAULT 'reported' CHECK(status IN ('reported','charged','resolved','waived')),
  penalty_id INTEGER REFERENCES penalties(id),
  photo_stored_name TEXT,
  photo_original_name TEXT,
  repair_status TEXT NOT NULL DEFAULT 'not_assessed' CHECK(repair_status IN ('not_assessed','planned','in_progress','completed','not_required')),
  repair_completed_at TEXT,
  repair_completed_by INTEGER REFERENCES users(id),
  repair_maintenance_id INTEGER REFERENCES vehicle_maintenance(id),
  reported_by INTEGER REFERENCES users(id),
  resolved_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
 );
 CREATE INDEX IF NOT EXISTS idx_vehicle_incidents_booking ON vehicle_incidents(booking_id,created_at DESC);
 CREATE INDEX IF NOT EXISTS idx_vehicle_incidents_car ON vehicle_incidents(car_id,created_at DESC);
 CREATE INDEX IF NOT EXISTS idx_vehicle_incidents_status ON vehicle_incidents(status,created_at DESC);
 `);

 const incidentColumns=db.pragma("table_info(vehicle_incidents)");
 if(!incidentColumns.some(column=>column.name==="incident_date"))db.exec("ALTER TABLE vehicle_incidents ADD COLUMN incident_date TEXT");
 if(!incidentColumns.some(column=>column.name==="fine_reference"))db.exec("ALTER TABLE vehicle_incidents ADD COLUMN fine_reference TEXT NOT NULL DEFAULT ''");
 if(!incidentColumns.some(column=>column.name==="repair_cost"))db.exec("ALTER TABLE vehicle_incidents ADD COLUMN repair_cost INTEGER NOT NULL DEFAULT 0 CHECK(repair_cost>=0)");
 if(!incidentColumns.some(column=>column.name==="repair_actual_cost"))db.exec("ALTER TABLE vehicle_incidents ADD COLUMN repair_actual_cost INTEGER NOT NULL DEFAULT 0 CHECK(repair_actual_cost>=0)");
 if(!incidentColumns.some(column=>column.name==="repair_description"))db.exec("ALTER TABLE vehicle_incidents ADD COLUMN repair_description TEXT NOT NULL DEFAULT ''");
 if(!incidentColumns.some(column=>column.name==="repair_expense_id"))db.exec("ALTER TABLE vehicle_incidents ADD COLUMN repair_expense_id INTEGER REFERENCES vehicle_expenses(id)");
 if(!incidentColumns.some(column=>column.name==="repair_status"))db.exec("ALTER TABLE vehicle_incidents ADD COLUMN repair_status TEXT NOT NULL DEFAULT 'not_assessed' CHECK(repair_status IN ('not_assessed','planned','in_progress','completed','not_required'))");
 if(!incidentColumns.some(column=>column.name==="repair_completed_at"))db.exec("ALTER TABLE vehicle_incidents ADD COLUMN repair_completed_at TEXT");
 if(!incidentColumns.some(column=>column.name==="repair_completed_by"))db.exec("ALTER TABLE vehicle_incidents ADD COLUMN repair_completed_by INTEGER REFERENCES users(id)");
 if(!incidentColumns.some(column=>column.name==="repair_maintenance_id"))db.exec("ALTER TABLE vehicle_incidents ADD COLUMN repair_maintenance_id INTEGER REFERENCES vehicle_maintenance(id)");
 db.exec("CREATE INDEX IF NOT EXISTS idx_vehicle_incidents_date ON vehicle_incidents(incident_date,incident_type)");


 
 // Token version invalidates all previously issued sessions after a password change.
 const tokenVersionColumns = db.pragma("table_info(users)");
 if (!tokenVersionColumns.some(column => column.name === "token_version")) {
  db.exec("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0");
 }

 // Newly created staff accounts must replace their temporary password before using operations.
 const mustChangePasswordColumns = db.pragma("table_info(users)");
 if (!mustChangePasswordColumns.some(column => column.name === "must_change_password")) {
  db.exec("ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK(must_change_password IN (0,1))");
 }

 // Active status allows administrators to suspend staff accounts without deleting their history.
 const activeColumns = db.pragma("table_info(users)");
 if (!activeColumns.some(column => column.name === "is_active")) {
  db.exec("ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1))");
 }
 db.exec("CREATE INDEX IF NOT EXISTS idx_users_staff_active ON users(staff_role,is_active)");

 // Security deposits are tracked separately from rental revenue and payment provider charges.
 db.exec(`
 CREATE TABLE IF NOT EXISTS booking_deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount INTEGER NOT NULL CHECK(amount>0),
  status TEXT NOT NULL DEFAULT 'awaiting' CHECK(status IN ('awaiting','held','returned','retained')),
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  received_at TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
 );
 CREATE INDEX IF NOT EXISTS idx_booking_deposits_status ON booking_deposits(status,created_at DESC);
 CREATE INDEX IF NOT EXISTS idx_booking_deposits_user ON booking_deposits(user_id,created_at DESC);
 `);

 // Manual refund ledger: records requests and evidence without calling a payment provider.
 db.exec(`
 CREATE TABLE IF NOT EXISTS payment_refunds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  amount INTEGER NOT NULL CHECK(amount>0),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','approved','rejected','processed')),
  requested_by INTEGER REFERENCES users(id),
  reviewed_by INTEGER REFERENCES users(id),
  provider_refund_id TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT,
  processed_at TEXT
 );
 CREATE INDEX IF NOT EXISTS idx_payment_refunds_payment ON payment_refunds(payment_id,status);
 CREATE INDEX IF NOT EXISTS idx_payment_refunds_status ON payment_refunds(status,created_at DESC);
 `);

 // Paid bookings can be cancelled by customer request, with a separate finance review.
 db.exec(`
 CREATE TABLE IF NOT EXISTS booking_cancellation_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','approved','rejected')),
  reviewed_by INTEGER REFERENCES users(id),
  review_note TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
 );
 CREATE INDEX IF NOT EXISTS idx_booking_cancellation_requests_status ON booking_cancellation_requests(status,created_at DESC);
 CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_cancellation_requests_pending ON booking_cancellation_requests(booking_id) WHERE status='requested';
 `);

 // Deduplicates in-app reminders for upcoming and overdue vehicle maintenance.
 db.exec(`
 CREATE TABLE IF NOT EXISTS maintenance_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  maintenance_id INTEGER NOT NULL REFERENCES vehicle_maintenance(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  alert_type TEXT NOT NULL CHECK(alert_type IN ('due_soon','overdue')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(maintenance_id,user_id,alert_type)
 );
 CREATE INDEX IF NOT EXISTS idx_maintenance_alerts_user ON maintenance_alerts(user_id,created_at DESC);
 `);

// Idempotency ledger for customer rental reminders; target_date allows a new reminder after an approved extension.
db.exec(`
 CREATE TABLE IF NOT EXISTS booking_reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  reminder_type TEXT NOT NULL CHECK(reminder_type IN ('pickup_tomorrow','return_tomorrow','return_overdue')),
  target_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(booking_id,reminder_type,target_date)
 );
 CREATE INDEX IF NOT EXISTS idx_booking_reminders_booking ON booking_reminders(booking_id,created_at DESC);
`);

 
 // Customer rental extension requests require explicit staff approval.
 db.exec(`
 CREATE TABLE IF NOT EXISTS booking_extension_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  base_end_date TEXT NOT NULL,
  requested_end_date TEXT NOT NULL,
  quoted_total_price INTEGER NOT NULL CHECK(quoted_total_price>=0),
  additional_amount INTEGER NOT NULL CHECK(additional_amount>=0),
  status TEXT NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','approved','rejected')),
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
 );
 CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_extension_pending ON booking_extension_requests(booking_id) WHERE status='requested';
 CREATE INDEX IF NOT EXISTS idx_booking_extension_status ON booking_extension_requests(status,created_at DESC);
 `);

 // Latest vehicle preparation checklist; one current readiness snapshot per vehicle.
 db.exec(`
 CREATE TABLE IF NOT EXISTS vehicle_preparation_checks (
  car_id INTEGER PRIMARY KEY REFERENCES cars(id),
  checklist_json TEXT NOT NULL DEFAULT '{}',
  notes TEXT NOT NULL DEFAULT '',
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE INDEX IF NOT EXISTS idx_vehicle_preparation_updated ON vehicle_preparation_checks(updated_at DESC);
 `);

 // Vehicle archive metadata and document expiry tracking.
 const carColumns = db.pragma("table_info(cars)");
 if (!carColumns.some(column => column.name === "archived_at")) db.exec("ALTER TABLE cars ADD COLUMN archived_at TEXT");
 db.exec(`
 CREATE TABLE IF NOT EXISTS vehicle_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  car_id INTEGER NOT NULL REFERENCES cars(id),
  document_type TEXT NOT NULL CHECK(document_type IN ('osago','kasko','sts','pts','diagnostic_card','other')),
  document_number TEXT NOT NULL DEFAULT '',
  issuer TEXT NOT NULL DEFAULT '',
  issued_on TEXT,
  expires_on TEXT,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
 );
 CREATE INDEX IF NOT EXISTS idx_vehicle_documents_car ON vehicle_documents(car_id,status,expires_on);
 CREATE INDEX IF NOT EXISTS idx_vehicle_documents_expiry ON vehicle_documents(status,expires_on);
 CREATE TABLE IF NOT EXISTS vehicle_document_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vehicle_document_id INTEGER NOT NULL REFERENCES vehicle_documents(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  alert_type TEXT NOT NULL CHECK(alert_type IN ('due_30','due_7','overdue')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(vehicle_document_id,user_id,alert_type)
 );
 CREATE INDEX IF NOT EXISTS idx_vehicle_document_alerts_user ON vehicle_document_alerts(user_id,created_at DESC);
 `);


// Internal CRM notes are visible only to authorized staff and are append-only.
db.exec(`
 CREATE TABLE IF NOT EXISTS customer_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  author_user_id INTEGER REFERENCES users(id),
  author_name TEXT NOT NULL,
  note TEXT NOT NULL CHECK(length(note) BETWEEN 3 AND 1000),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE INDEX IF NOT EXISTS idx_customer_notes_customer ON customer_notes(customer_id,created_at DESC,id DESC);
`);


// SaaS foundation: create tenant registry and attach all existing accounts to TopAvto.
// Existing business values and primary keys are preserved; tenant ownership columns
// are added in a separate additive migration after memberships are backfilled.
db.exec(`
 CREATE TABLE IF NOT EXISTS tenants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('trial','active','suspended')),
  plan_code TEXT NOT NULL DEFAULT 'starter',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
 );
 CREATE TABLE IF NOT EXISTS tenant_memberships (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_role TEXT NOT NULL CHECK(tenant_role IN ('owner','manager','customer')),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended','invited')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(tenant_id,user_id)
 );
 CREATE INDEX IF NOT EXISTS idx_tenant_memberships_user_status
  ON tenant_memberships(user_id,status);
 CREATE INDEX IF NOT EXISTS idx_tenant_memberships_tenant_role
  ON tenant_memberships(tenant_id,tenant_role,status);
 CREATE TABLE IF NOT EXISTS platform_admins (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE TABLE IF NOT EXISTS platform_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_type TEXT NOT NULL CHECK(actor_type IN ('operator','service')),
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE INDEX IF NOT EXISTS idx_platform_audit_created ON platform_audit_logs(created_at,id);
 CREATE INDEX IF NOT EXISTS idx_platform_audit_action ON platform_audit_logs(action,created_at);
 CREATE TABLE IF NOT EXISTS tenant_domains (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  hostname TEXT NOT NULL COLLATE NOCASE UNIQUE,
  verification_token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','active','disabled')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  verified_at TEXT
 );
 CREATE INDEX IF NOT EXISTS idx_tenant_domains_tenant_status ON tenant_domains(tenant_id,status);
`);
db.prepare(`
 INSERT OR IGNORE INTO tenants(name,slug,status,plan_code)
 VALUES('TopAvto','topavto','active','founding')
`).run();
const topAvtoTenant = db.prepare("SELECT id FROM tenants WHERE slug='topavto'").get();
if (!topAvtoTenant) throw new Error("Не удалось создать организацию TopAvto");

db.exec(`
 CREATE TABLE IF NOT EXISTS tenant_settings (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY(tenant_id,key)
 );
`);
db.prepare("INSERT OR IGNORE INTO tenant_settings(tenant_id,key,value) SELECT ?,key,value FROM app_settings WHERE key='require_approved_documents'").run(topAvtoTenant.id);


const membershipColumns = new Set(db.pragma("table_info(tenant_memberships)").map(column => column.name));
if (!membershipColumns.has("loyalty_points")) {
 db.exec("ALTER TABLE tenant_memberships ADD COLUMN loyalty_points INTEGER NOT NULL DEFAULT 0 CHECK(loyalty_points>=0)");
}

db.prepare(`
 INSERT OR IGNORE INTO tenant_memberships(tenant_id,user_id,tenant_role,status)
 SELECT ?, id,
  CASE
   WHEN role='admin' THEN 'owner'
   WHEN COALESCE(staff_position,staff_role)='owner' THEN 'owner'
   WHEN COALESCE(staff_position,staff_role)='manager' THEN 'manager'
   ELSE 'customer'
  END,
  'active'
 FROM users
`).run(topAvtoTenant.id);
// Transfer legacy global balances exactly once; never overwrite tenant balances on later startups.
if (!db.prepare("SELECT value FROM app_settings WHERE key='tenant_loyalty_v1'").get()) {
 db.prepare("UPDATE tenant_memberships SET loyalty_points=COALESCE((SELECT loyalty_points FROM users WHERE users.id=tenant_memberships.user_id),0) WHERE tenant_id=?").run(topAvtoTenant.id);
 db.prepare("INSERT INTO app_settings(key,value) VALUES('tenant_loyalty_v1','done')").run();
}

// Add tenant ownership to all existing business tables. This migration is
// additive, preserves every primary key, and defaults legacy writes to the
// sole TopAvto tenant until all route SQL is tenant-scoped.
ensureTenantColumns(db, topAvtoTenant.id);
ensureTenantScopedProfileDocumentUniqueness(db);
// Reinstall tenant ownership/FK guards on the rebuilt profile_documents table.
ensureTenantColumns(db, topAvtoTenant.id, ["profile_documents"]);
ensureTenantScopedCatalogCodes(db);
// Rebuilds remove parent-side triggers; reinstall all cross-table guards afterwards.
ensureTenantColumns(db, topAvtoTenant.id);

db.prepare("INSERT OR IGNORE INTO tenant_settings(tenant_id,key,value) SELECT tenant_id,'loyalty_earn_percent',CAST(earn_percent AS TEXT) FROM loyalty_settings WHERE tenant_id=?").run(topAvtoTenant.id);
db.prepare("INSERT OR IGNORE INTO tenant_settings(tenant_id,key,value) SELECT tenant_id,'loyalty_max_redeem_percent',CAST(max_redeem_percent AS TEXT) FROM loyalty_settings WHERE tenant_id=?").run(topAvtoTenant.id);




// One-time Preview owner bootstrap. Clear the environment values after provisioning.
const bootstrapOwnerPhone = normalizeRuPhone(process.env.TOPAVTO_BOOTSTRAP_OWNER_PHONE);
const bootstrapOwnerPassword = String(process.env.TOPAVTO_BOOTSTRAP_OWNER_PASSWORD || "");
const bootstrapOwnerName = String(process.env.TOPAVTO_BOOTSTRAP_OWNER_NAME || "Владелец TopAvto").trim();
const ownerBootstrapKey = "topavto_owner_bootstrap_" + (bootstrapOwnerPhone || "invalid");
if ((process.env.TOPAVTO_BOOTSTRAP_OWNER_PHONE || process.env.TOPAVTO_BOOTSTRAP_OWNER_PASSWORD) && !db.prepare("SELECT value FROM app_settings WHERE key=?").get(ownerBootstrapKey)) {
 if (!bootstrapOwnerPhone || bootstrapOwnerPassword.length < 14 || bootstrapOwnerPassword.length > 100 || !bootstrapOwnerName) throw new Error("TopAvto owner bootstrap configuration is invalid.");
 const provisionOwner = db.transaction(() => {
  let owner = db.prepare("SELECT id,role,email FROM users WHERE phone_e164=?").get(bootstrapOwnerPhone);
  const passwordHash = bcrypt.hashSync(bootstrapOwnerPassword, 12);
  if (owner) {
   if (owner.role !== "customer") throw new Error("The requested phone belongs to a non-customer account.");
   db.prepare("UPDATE users SET name=?,phone=?,password_hash=?,is_active=1,must_change_password=0,token_version=token_version+1 WHERE id=?").run(bootstrapOwnerName, bootstrapOwnerPhone, passwordHash, owner.id);
  } else {
   const email = "owner+" + bootstrapOwnerPhone.replace(/\\D/g, "") + "@topavto.local";
   const id = Number(db.prepare("INSERT INTO users(name,email,phone,phone_e164,password_hash,role,is_active,must_change_password) VALUES(?,?,?,?,?,'customer',1,0)").run(bootstrapOwnerName, email, bootstrapOwnerPhone, bootstrapOwnerPhone, passwordHash).lastInsertRowid);
   owner = { id, role: "customer", email };
  }
  db.prepare("INSERT INTO tenant_memberships(tenant_id,user_id,tenant_role,status) VALUES(?,?,'owner','active') ON CONFLICT(tenant_id,user_id) DO UPDATE SET tenant_role='owner',status='active'").run(topAvtoTenant.id, owner.id);
 });
 provisionOwner();
 db.prepare("INSERT INTO app_settings(key,value) VALUES(?,?)").run(ownerBootstrapKey, "done");
}


// One-time grant for the SaaS platform owner account. The phone must belong
// to an existing active ordinary user; no account or password is created here.
const platformOwnerPhone = normalizeRuPhone(process.env.TOPAVTO_PLATFORM_OWNER_PHONE);
if (process.env.TOPAVTO_PLATFORM_OWNER_PHONE) {
 if (!platformOwnerPhone) throw new Error("TopAvto platform owner phone is invalid.");
 const platformBootstrapKey = "topavto_platform_owner_bootstrap_" + platformOwnerPhone;
 if (!db.prepare("SELECT value FROM app_settings WHERE key=?").get(platformBootstrapKey)) {
  const grant = db.transaction(() => {
   const owner = db.prepare("SELECT id,role,is_active FROM users WHERE phone_e164=?").get(platformOwnerPhone);
   if (!owner || owner.role !== "customer" || !owner.is_active) throw new Error("Platform owner phone must belong to an existing active customer account.");
   db.prepare("INSERT INTO platform_admins(user_id,status) VALUES(?,'active') ON CONFLICT(user_id) DO UPDATE SET status='active'").run(owner.id);
   db.prepare("INSERT INTO app_settings(key,value) VALUES(?,?)").run(platformBootstrapKey,"done");
  });
  grant();
 }
}
