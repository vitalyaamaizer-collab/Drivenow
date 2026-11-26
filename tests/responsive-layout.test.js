import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const paths = [
  "public/index.html",
  "public/admin.html",
  "public/operations.html",
  "public/css/customer.css",
  "public/css/admin.css",
  "public/css/operations.css",
  "public/css/contract.css"
];
const files = await Promise.all(paths.map(path => readFile(new URL("../" + path, import.meta.url), "utf8")));
const [customerHtml, adminHtml, operationsHtml, customerCss, adminCss, operationsCss, contractCss] = files;

test("all application entry pages declare a responsive, safe-area viewport", () => {
  for (const html of [customerHtml, adminHtml, operationsHtml]) {
    assert.match(html, /name="viewport"[^>]*width=device-width[^>]*initial-scale=1[^>]*viewport-fit=cover/i);
  }
});

test("customer app adapts from phone layout to multi-column desktop fleet", () => {
  assert.match(customerCss, /@media\(min-width:760px\)/);
  assert.match(customerCss, /@media\(min-width:1180px\)/);
  assert.match(customerCss, /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(customerCss, /grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
  assert.match(customerCss, /overflow-x:clip/);
});

test("admin sections constrain controls and tables without forcing page overflow", () => {
  assert.match(adminCss, /\.shell,\.main,\.content,\.panel,\.metric,\.form-box,\.table-wrap\{min-width:0/);
  assert.match(adminCss, /\.table-wrap\{width:100%;overflow-x:auto/);
  assert.match(adminCss, /\.form-grid\{grid-template-columns:repeat\(auto-fit/);
  assert.match(adminCss, /@media\(max-width:380px\)/);
});

test("operations dialogs and forms reflow on small devices", () => {
  assert.match(operationsCss, /\.dialog-grid\{grid-template-columns:minmax\(0,1fr\)\}/);
  assert.match(operationsCss, /@media\(max-width:650px\)/);
  assert.match(operationsCss, /max-height:calc\(100dvh - 16px\)/);
  assert.match(operationsCss, /\.table-scroll\{width:100%;max-width:100%;overflow-x:auto/);
});

test("contract and inspection documents support narrow and wide screens", () => {
  assert.match(contractCss, /@media\(min-width:1000px\)/);
  assert.match(contractCss, /@media\(max-width:360px\)/);
  assert.match(contractCss, /overflow-wrap:anywhere/);
});
