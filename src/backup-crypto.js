import crypto from "node:crypto";
import fs from "node:fs";
import { open, appendFile, rm, writeFile } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";

const MAGIC = Buffer.from("TOPAVTO-BACKUP-ENC-V1\\n", "ascii");
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export function parseBackupEncryptionKey(value) {
  const raw = String(value || "").trim();
  if (/^[a-fA-F0-9]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  const decoded = Buffer.from(raw, "base64");
  if (decoded.length === 32 && decoded.toString("base64").replace(/=+$/, "") === raw.replace(/=+$/, "")) return decoded;
  throw new Error("BACKUP_ENCRYPTION_KEY должен содержать 32 случайных байта в hex или base64");
}

export async function encryptBackupFile(sourcePath, destinationPath, keyValue) {
  const key = parseBackupEncryptionKey(keyValue);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const header = Buffer.concat([MAGIC, nonce]);
  await writeFile(destinationPath, header, { flag: "wx", mode: 0o600 });
  try {
    await pipeline(createReadStream(sourcePath), cipher, createWriteStream(destinationPath, { flags: "a", mode: 0o600 }));
    await appendFile(destinationPath, cipher.getAuthTag(), { mode: 0o600 });
  } catch (error) {
    await rm(destinationPath, { force: true });
    throw error;
  }
}

export async function decryptBackupFile(sourcePath, destinationPath, keyValue) {
  const key = parseBackupEncryptionKey(keyValue);
  const handle = await open(sourcePath, "r");
  let nonce, tag, fileSize;
  try {
    fileSize = (await handle.stat()).size;
    const header = Buffer.alloc(MAGIC.length + NONCE_BYTES);
    const headerRead = await handle.read(header, 0, header.length, 0);
    if (headerRead.bytesRead !== header.length || !header.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new Error("Неизвестный формат зашифрованной резервной копии");
    }
    if (fileSize <= header.length + TAG_BYTES) throw new Error("Зашифрованная резервная копия повреждена или пуста");
    nonce = header.subarray(MAGIC.length);
    tag = Buffer.alloc(TAG_BYTES);
    const tagRead = await handle.read(tag, 0, TAG_BYTES, fileSize - TAG_BYTES);
    if (tagRead.bytesRead !== TAG_BYTES) throw new Error("Не удалось прочитать тег проверки резервной копии");
  } finally {
    await handle.close();
  }

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  try {
    await pipeline(
      createReadStream(sourcePath, { start: MAGIC.length + NONCE_BYTES, end: fileSize - TAG_BYTES - 1 }),
      decipher,
      createWriteStream(destinationPath, { flags: "wx", mode: 0o600 })
    );
  } catch (error) {
    await rm(destinationPath, { force: true });
    if (error.code === "EEXIST") throw error;
    throw new Error("Не удалось расшифровать резервную копию: неверный ключ или архив повреждён");
  }
}
