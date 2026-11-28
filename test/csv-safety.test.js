import test from "node:test";
import assert from "node:assert/strict";
import { csvCell } from "../src/csv.js";

test("CSV cells neutralize spreadsheet formulas after leading whitespace and control characters", () => {
  assert.equal(csvCell("=1+1"), "\"'=1+1\"");
  assert.equal(csvCell("   =1+1"), "\"'   =1+1\"");
  assert.equal(csvCell("\t@SUM(A1:A2)"), "\"'\\t@SUM(A1:A2)\"");
  assert.equal(csvCell("\r-1+2"), "\"'\\r-1+2\"");
  assert.equal(csvCell("\uFEFF+cmd"), "\"'\\uFEFF+cmd\"");
});

test("CSV cells quote and escape ordinary text without changing numeric values", () => {
  assert.equal(csvCell('A "quoted" value'), "\"A \"\"quoted\"\" value\"");
  assert.equal(csvCell("ordinary, text"), "\"ordinary, text\"");
  assert.equal(csvCell(-125), "\"-125\"");
  assert.equal(csvCell(null), "\"\"");
  assert.equal(csvCell(undefined), "\"\"");
});
