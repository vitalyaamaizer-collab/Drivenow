import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const databaseFile = path.resolve(process.env.DATABASE_FILE || path.join(projectRoot, "data/drivenow.sqlite"));
const uploadsDir = path.resolve(process.env.PRIVATE_UPLOADS_DIR || path.join(projectRoot, "private_uploads"));
const issues = [];
const warnings = [];

function tableColumns(database, table) {
  const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  return exists ? new Set(database.pragma(`table_info("${table}")`).map(column => column.name)) : null;
}

function safeStoredPath(value) {
  if (typeof value !== "string" || !value || value.includes("\\\\") || path.isAbsolute(value)) return false;
  const normalized = path.posix.normalize(value);
  return normalized === value && normalized !== "." && !normalized.split("/").some(part => part === ".." || part === ".");
}

function collectFiles(root) {
  const files = new Set();
  const visit = (directory, relative = "") => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      const rel = relative ? path.posix.join(relative, entry.name) : entry.name;
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        issues.push("В хранилище обнаружена символическая ссылка");
      } else if (stat.isDirectory()) {
        visit(full, rel);
      } else if (stat.isFile()) {
        files.add(rel);
      } else {
        issues.push("В хранилище обнаружен неподдерживаемый тип объекта");
      }
    }
  };
  visit(root);
  return files;
}

let database;
try {
  if (!fs.existsSync(databaseFile)) throw new Error("Файл базы данных не найден");
  database = new Database(databaseFile, { readonly: true, fileMustExist: true });
  const integrity = database.pragma("integrity_check");
  if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") {
    issues.push("SQLite integrity_check обнаружил повреждение базы данных");
  }
  const foreignKeys = database.pragma("foreign_key_check");
  if (foreignKeys.length) issues.push(`Нарушения внешних ключей: ${foreignKeys.length}`);

  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  const referenced = new Set();
  const references = [
    ["documents", "stored_name"],
    ["profile_documents", "stored_name"],
    ["vehicle_event_photos", "stored_name"],
    ["vehicle_events", "photo_name"],
    ["vehicle_incidents", "photo_stored_name"]
  ];
  let referenceCount = 0;
  for (const [table, column] of references) {
    const columns = tableColumns(database, table);
    if (!columns?.has(column)) continue;
    const rows = database.prepare(`SELECT "${column}" AS storedName FROM "${table}" WHERE "${column}" IS NOT NULL AND TRIM("${column}")<>''`).all();
    for (const row of rows) {
      referenceCount++;
      const storedName = row.storedName;
      if (!safeStoredPath(storedName)) {
        issues.push("В базе найден небезопасный путь к файлу");
        continue;
      }
      referenced.add(storedName);
      const full = path.resolve(uploadsDir, ...storedName.split("/"));
      if (!full.startsWith(uploadsDir + path.sep) || !fs.existsSync(full) || !fs.lstatSync(full).isFile()) {
        issues.push("Отсутствует файл, на который ссылается база данных");
      }
    }
  }

  const storedFiles = collectFiles(uploadsDir);
  let orphanFiles = 0;
  for (const file of storedFiles) if (!referenced.has(file)) orphanFiles++;
  if (orphanFiles) warnings.push(`Файлы без ссылки в базе: ${orphanFiles}`);

  console.log(JSON.stringify({
    ok: issues.length === 0,
    database: "checked",
    tables: tables.length,
    fileReferences: referenceCount,
    filesOnDisk: storedFiles.size,
    missingOrUnsafeReferences: issues.length,
    orphanFiles,
    issues,
    warnings
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message }));
  process.exitCode = 1;
} finally {
  database?.close();
}
if (issues.length) process.exitCode = 1;
