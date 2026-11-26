import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const css = await readFile(new URL("../public/css/admin.css", import.meta.url), "utf8");

test("audit filters use a responsive grid and labels contain their controls", () => {
  assert.match(css, /\.admin-style-9\{display:flex/);
  assert.match(css, /\.admin-style-9>\.field\{display:grid/);
  assert.match(css, /\.admin-style-9>\.field input,[\s\S]*?\.admin-style-9>\.field select\{display:block;width:100%/);
  assert.match(css, /@media\(max-width:600px\)\{[\s\S]*?\.admin-style-9\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
});

test("fleet calendar controls have non-overlapping mobile grid areas", () => {
  assert.match(css, /\.calendar-controls>\.field\{display:grid/);
  assert.match(css, /\.calendar-controls>#calendarPrev\{grid-column:1;grid-row:1\}/);
  assert.match(css, /\.calendar-controls>#calendarMonth\{grid-column:2;grid-row:1/);
  assert.match(css, /\.calendar-controls>#calendarNext\{grid-column:3;grid-row:1\}/);
  assert.match(css, /\.calendar-controls>#calendarCar\{grid-column:1\/-1;grid-row:2/);
  assert.match(css, /\.calendar-controls>\[data-action="loadFleetCalendar"\]\{grid-column:1\/-1;grid-row:3/);
});
