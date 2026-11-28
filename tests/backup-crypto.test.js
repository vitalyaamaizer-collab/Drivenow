import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { encryptBackupFile, decryptBackupFile, parseBackupEncryptionKey } from "../src/backup-crypto.js";

test("encrypted backup round-trips and does not expose plaintext", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "topavto-crypto-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, "source.tar.gz");
  const encrypted = path.join(directory, "backup.tavbak");
  const restored = path.join(directory, "restored.tar.gz");
  const original = crypto.randomBytes(128 * 1024);
  const key = crypto.randomBytes(32).toString("base64");
  await fs.writeFile(source, original);
  await encryptBackupFile(source, encrypted, key);
  assert.notDeepEqual(await fs.readFile(encrypted), original);
  await decryptBackupFile(encrypted, restored, key);
  assert.deepEqual(await fs.readFile(restored), original);
});

test("encrypted backup rejects wrong keys and tampering", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "topavto-crypto-invalid-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, "source.tar.gz");
  const encrypted = path.join(directory, "backup.tavbak");
  const wrongKeyOutput = path.join(directory, "wrong-key-output.tar.gz");
  const tamperedOutput = path.join(directory, "tampered-output.tar.gz");
  const key = crypto.randomBytes(32);
  await fs.writeFile(source, "synthetic test backup only");
  await encryptBackupFile(source, encrypted, key.toString("hex"));
  await assert.rejects(decryptBackupFile(encrypted, wrongKeyOutput, crypto.randomBytes(32).toString("hex")), /неверный ключ или архив повреждён/);
  const bytes = await fs.readFile(encrypted);
  bytes[Math.floor(bytes.length / 2)] ^= 0x01;
  await fs.writeFile(encrypted, bytes);
  await assert.rejects(decryptBackupFile(encrypted, tamperedOutput, key.toString("base64")), /неверный ключ или архив повреждён/);
});

test("backup key must be exactly 32 bytes", () => {
  assert.throws(() => parseBackupEncryptionKey("short"), /32 случайных байта/);
  assert.equal(parseBackupEncryptionKey("ab".repeat(32)).length, 32);
});
