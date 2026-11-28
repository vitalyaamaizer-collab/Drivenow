import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPrivateFileResolver } from "../src/private-file.js";

test("private file resolver accepts only regular files directly inside its directory", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "topavto-private-files-"));
  const privateDir = path.join(root, "private");
  const outsideFile = path.join(root, "outside.txt");
  fs.writeFileSync(outsideFile, "outside");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const resolve = createPrivateFileResolver(privateDir);
  const validFile = path.join(privateDir, "document.pdf");
  fs.writeFileSync(validFile, "%PDF-1.7");
  fs.mkdirSync(path.join(privateDir, "nested"));

  assert.equal(resolve("document.pdf"), validFile);
  assert.equal(resolve("missing.pdf"), path.join(privateDir, "missing.pdf"));
  assert.equal(resolve("nested"), null);
  assert.equal(resolve("nested/document.pdf"), null);
  assert.equal(resolve("../outside.txt"), null);
  assert.equal(resolve("..\\outside.txt"), null);
  assert.equal(resolve("."), null);
  assert.equal(resolve(".."), null);
  assert.equal(resolve("bad" + String.fromCharCode(0) + "name"), null);

  try {
    fs.symlinkSync(outsideFile, path.join(privateDir, "linked.pdf"));
    assert.equal(resolve("linked.pdf"), null);
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES" && error.code !== "ENOTSUP") throw error;
    t.diagnostic("Symlink creation is unavailable in this test environment; symlink assertion skipped");
  }
});
