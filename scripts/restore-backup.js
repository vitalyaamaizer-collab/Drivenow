import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { decryptBackupFile } from "../src/backup-crypto.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const archivePath = process.argv[2] ? path.resolve(process.argv[2]) : "";
const apply = process.argv.includes("--apply");
const databaseFile = path.resolve(process.env.DATABASE_FILE || path.join(projectRoot, "data/drivenow.sqlite"));
const uploadsDir = path.resolve(process.env.PRIVATE_UPLOADS_DIR || path.join(projectRoot, "private_uploads"));

function fail(message) {
  console.error("Ошибка:", message);
  process.exitCode = 1;
}

function runTar(args) {
  const result = spawnSync("tar", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || "Команда tar завершилась с ошибкой").trim());
  return result.stdout || "";
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function safeRelative(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || path.posix.isAbsolute(value)) return false;
  const normalized = path.posix.normalize(value);
  return normalized === value && normalized !== "." && !normalized.split("/").some(part => part === ".." || part === ".");
}

function listFiles(root) {
  const files = [];
  const visit = (directory, relative = "") => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      const relPath = relative ? path.posix.join(relative, entry.name) : entry.name;
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) throw new Error("В архиве обнаружена символическая ссылка");
      if (stat.isDirectory()) visit(fullPath, relPath);
      else if (stat.isFile()) files.push(relPath);
      else throw new Error("В архиве обнаружен неподдерживаемый тип файла");
    }
  };
  if (fs.existsSync(root)) visit(root);
  return files.sort();
}

function verifyArchive(source) {
  if (!fs.existsSync(source) || !fs.statSync(source).isFile()) throw new Error("Файл резервной копии не найден");
  const names = runTar(["-tzf", source]).split("\n").filter(Boolean).map(name => name.replace(/\/+$/, ""));
  if (!names.length) throw new Error("Архив пуст");
  for (const name of names) {
    if (!safeRelative(name)) throw new Error("Недопустимый путь внутри архива: " + name);
  }
  const roots = [...new Set(names.map(name => name.split("/")[0]))];
  if (!roots.includes("manifest.json") || !roots.includes("database.sqlite") || roots.length !== 3) {
    throw new Error("Архив должен содержать manifest.json, database.sqlite и один каталог документов");
  }
  const uploadDirectory = roots.find(name => !["manifest.json", "database.sqlite"].includes(name));
  if (!uploadDirectory || uploadDirectory.includes("/")) throw new Error("Некорректный каталог документов в архиве");

  const verbose = runTar(["-tvzf", source]).split("\n").filter(Boolean);
  for (const line of verbose) {
    if (!["-", "d"].includes(line[0])) throw new Error("Архив содержит ссылку или неподдерживаемый тип объекта");
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "topavto-restore-check-"));
  try {
    runTar(["-xzf", source, "-C", tempDir, "--no-same-owner", "--no-same-permissions", "manifest.json"]);
    const manifest = JSON.parse(fs.readFileSync(path.join(tempDir, "manifest.json"), "utf8"));
    if (manifest.format !== "topavto-backup" || manifest.version !== 1) throw new Error("Неизвестный формат резервной копии");
    if (manifest.uploads?.directory !== uploadDirectory || !Array.isArray(manifest.uploads.files)) {
      throw new Error("Манифест не соответствует содержимому архива");
    }
    if (manifest.database?.file !== "database.sqlite" || !/^[a-f0-9]{64}$/.test(manifest.database.sha256 || "")) {
      throw new Error("В манифесте отсутствует контрольная сумма базы данных");
    }
    for (const item of manifest.uploads.files) {
      if (!safeRelative(item.path) || !Number.isSafeInteger(item.size) || item.size < 0 || !/^[a-f0-9]{64}$/.test(item.sha256 || "")) {
        throw new Error("Некорректная запись файла в манифесте");
      }
    }
    const duplicatePaths = new Set(manifest.uploads.files.map(item => item.path));
    if (duplicatePaths.size !== manifest.uploads.files.length) throw new Error("В манифесте есть повторяющиеся файлы");

    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.mkdirSync(tempDir, { recursive: true });
    runTar(["-xzf", source, "-C", tempDir, "--no-same-owner", "--no-same-permissions"]);
    const dbPath = path.join(tempDir, "database.sqlite");
    if (!fs.existsSync(dbPath) || fs.statSync(dbPath).size !== manifest.database.size || sha256(dbPath) !== manifest.database.sha256) {
      throw new Error("Контрольная сумма или размер базы данных не совпадают");
    }
    const extractedUploads = path.join(tempDir, uploadDirectory);
    const actualFiles = listFiles(extractedUploads);
    const expectedFiles = manifest.uploads.files.map(item => item.path).sort();
    if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) throw new Error("Список файлов документов не совпадает с манифестом");
    for (const item of manifest.uploads.files) {
      const file = path.join(extractedUploads, ...item.path.split("/"));
      if (fs.statSync(file).size !== item.size || sha256(file) !== item.sha256) {
        throw new Error("Контрольная сумма файла не совпадает: " + item.path);
      }
    }

    const checkDb = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const integrity = checkDb.pragma("integrity_check");
      if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") throw new Error("SQLite integrity_check не пройден");
      const foreignKeys = checkDb.pragma("foreign_key_check");
      if (foreignKeys.length) throw new Error("В базе обнаружены нарушения внешних ключей: " + foreignKeys.length);
    } finally {
      checkDb.close();
    }
    return { tempDir, manifest, dbPath, extractedUploads, uploadDirectory };
  } catch (error) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function applyRestore(verified) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  fs.mkdirSync(path.dirname(databaseFile), { recursive: true });
  fs.mkdirSync(path.dirname(uploadsDir), { recursive: true });
  const stagedDb = databaseFile + ".restore-" + stamp;
  const stagedUploads = uploadsDir + ".restore-" + stamp;
  const previousDb = databaseFile + ".before-restore-" + stamp;
  const previousUploads = uploadsDir + ".before-restore-" + stamp;
  const safetyDb = databaseFile + ".safety-copy-" + stamp;

  fs.copyFileSync(verified.dbPath, stagedDb);
  fs.cpSync(verified.extractedUploads, stagedUploads, { recursive: true });

  let oldDbMoved = false;
  let oldUploadsMoved = false;
  let newDbMoved = false;
  let newUploadsMoved = false;
  try {
    if (fs.existsSync(databaseFile)) {
      const currentDb = new Database(databaseFile);
      try {
        currentDb.pragma("wal_checkpoint(TRUNCATE)");
        currentDb.backup(safetyDb);
      } finally {
        currentDb.close();
      }
      fs.renameSync(databaseFile, previousDb);
      oldDbMoved = true;
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = databaseFile + suffix;
        if (fs.existsSync(sidecar)) fs.renameSync(sidecar, previousDb + suffix);
      }
    }
    if (fs.existsSync(uploadsDir)) {
      fs.renameSync(uploadsDir, previousUploads);
      oldUploadsMoved = true;
    }
    fs.renameSync(stagedDb, databaseFile);
    newDbMoved = true;
    fs.renameSync(stagedUploads, uploadsDir);
    newUploadsMoved = true;
  } catch (error) {
    if (newUploadsMoved && fs.existsSync(uploadsDir)) fs.rmSync(uploadsDir, { recursive: true, force: true });
    if (oldUploadsMoved && fs.existsSync(previousUploads)) fs.renameSync(previousUploads, uploadsDir);
    if (newDbMoved && fs.existsSync(databaseFile)) fs.rmSync(databaseFile, { force: true });
    if (oldDbMoved && fs.existsSync(previousDb)) {
      fs.renameSync(previousDb, databaseFile);
      for (const suffix of ["-wal", "-shm"]) {
        if (fs.existsSync(previousDb + suffix)) fs.renameSync(previousDb + suffix, databaseFile + suffix);
      }
    }
    throw error;
  } finally {
    for (const candidate of [stagedDb, stagedUploads]) {
      if (fs.existsSync(candidate)) fs.rmSync(candidate, { recursive: true, force: true });
    }
  }
  return { previousDb: oldDbMoved ? previousDb : null, previousUploads: oldUploadsMoved ? previousUploads : null, safetyDb: fs.existsSync(safetyDb) ? safetyDb : null };
}

if (!archivePath || process.argv.includes("--help")) {
  console.log("Использование: BACKUP_ENCRYPTION_KEY=... node scripts/restore-backup.js <backup.tavbak|backup.tar.gz> [--apply]");
  console.log("Без --apply выполняется только проверка. Для восстановления остановите приложение и повторите команду с --apply.");
} else {
  let verified;
  let decryptedDir;
  try {
    let sourceArchive=archivePath;
    if(archivePath.endsWith(".tavbak")){
      decryptedDir=fs.mkdtempSync(path.join(os.tmpdir(),"topavto-decrypt-"));
      sourceArchive=path.join(decryptedDir,"topavto-backup.tar.gz");
      await decryptBackupFile(archivePath,sourceArchive,process.env.BACKUP_ENCRYPTION_KEY);
    }
    verified = verifyArchive(sourceArchive);
    console.log("Резервная копия проверена:");
    console.log("- Создана:", verified.manifest.createdAt);
    console.log("- Файлов документов:", verified.manifest.uploads.files.length);
    console.log("- База данных: SQLite integrity_check и foreign_key_check пройдены");
    console.log("- Целевой файл БД:", databaseFile);
    console.log("- Каталог документов:", uploadsDir);
    if (!apply) {
      console.log("Режим проверки: файлы приложения не изменены. Для восстановления добавьте --apply.");
    } else {
      console.warn("ВНИМАНИЕ: приложение должно быть остановлено до восстановления.");
      const saved = applyRestore(verified);
      console.log("Восстановление завершено.");
      if (saved.previousDb) console.log("Предыдущая БД сохранена:", saved.previousDb);
      if (saved.safetyDb) console.log("Дополнительная резервная копия БД:", saved.safetyDb);
      if (saved.previousUploads) console.log("Предыдущие документы сохранены:", saved.previousUploads);
    }
  } catch (error) {
    fail(error.message || String(error));
  } finally {
    if (verified?.tempDir) fs.rmSync(verified.tempDir, { recursive: true, force: true });
    if (decryptedDir) fs.rmSync(decryptedDir, { recursive: true, force: true });
  }
}
