import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";

test("data integrity verifier detects broken references and missing private files", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "topavto-integrity-"));
  const databaseFile = path.join(directory, "test.sqlite");
  const uploadsDir = path.join(directory, "uploads");
  await mkdir(uploadsDir);
  await writeFile(path.join(uploadsDir, "passport-demo.bin"), "test-only");
  const database = new Database(databaseFile);
  database.exec(`
    CREATE TABLE parent_items(id INTEGER PRIMARY KEY);
    CREATE TABLE child_items(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent_items(id));
    CREATE TABLE documents(id INTEGER PRIMARY KEY, stored_name TEXT);
    INSERT INTO parent_items(id) VALUES(1);
    INSERT INTO child_items(id,parent_id) VALUES(1,1);
    INSERT INTO documents(id,stored_name) VALUES(1,'passport-demo.bin');
  `);
  database.close();

  const run = () => spawnSync(process.execPath, ["scripts/verify-data.js"], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, DATABASE_FILE: databaseFile, PRIVATE_UPLOADS_DIR: uploadsDir }
  });

  t.after(async () => rm(directory, { recursive: true, force: true }));
  const healthy = run();
  assert.equal(healthy.status, 0, healthy.stderr || healthy.stdout);
  assert.match(healthy.stdout, /"ok": true/);
  assert.match(healthy.stdout, /"fileReferences": 1/);

  const damaged = new Database(databaseFile);
  damaged.pragma("foreign_keys = OFF");
  damaged.prepare("INSERT INTO child_items(id,parent_id) VALUES(2,999)").run();
  damaged.prepare("INSERT INTO documents(id,stored_name) VALUES(2,'missing-document.bin')").run();
  damaged.close();

  const unhealthy = run();
  assert.equal(unhealthy.status, 1, unhealthy.stdout);
  assert.match(unhealthy.stdout, /"ok": false/);
  assert.match(unhealthy.stdout, /"missingOrUnsafeReferences": 2/);
});
