/**
 * Escape CSV text cells against spreadsheet formula injection.
 * Numeric values remain numeric; untrusted text is prefixed when leading
 * whitespace/control characters conceal a formula marker.
 */
export function csvCell(value) {
  let text = value === null || value === undefined ? "" : String(value);
  if (typeof value === "string" && /^[\s\uFEFF]*[=+\-@]/u.test(text)) {
    text = "'" + text;
  }
  return '"' + text.replace(/"/g, '""') + '"';
}
