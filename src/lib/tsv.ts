/**
 * Rows copied from Excel / Google Sheets (tab-separated), or a CSV file (comma-separated: used when the text has
 * no tab at all). A cell that starts with a double quote is a quoted
 * cell: it may hold tabs and line breaks, and "" stands for one quote — that is how Excel copies cells with
 * line breaks or quotes. Other cells are taken as they are. Blank rows are dropped; cells are trimmed.
 */
export function parseTsv(text: string): string[][] {
  const s = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // Tab-separated when the first line has a tab (Excel copy), otherwise comma-separated (CSV file).
  const sep = s.slice(0, s.indexOf("\n") < 0 ? undefined : s.indexOf("\n")).includes("\t") ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;
  while (i <= s.length) {
    let cell = "";
    if (s[i] === '"') {
      i++;
      while (i < s.length) {
        if (s[i] === '"') {
          if (s[i + 1] === '"') {
            cell += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        cell += s[i++];
      }
      // Anything after the closing quote up to the next tab / line break belongs to the cell too.
      while (i < s.length && s[i] !== sep && s[i] !== "\n") cell += s[i++];
    } else {
      while (i < s.length && s[i] !== sep && s[i] !== "\n") cell += s[i++];
    }
    row.push(cell.trim());
    if (s[i] === sep) {
      i++;
      continue;
    }
    // End of line or end of text.
    if (row.some((c) => c !== "")) rows.push(row);
    row = [];
    i++;
  }
  return rows;
}
