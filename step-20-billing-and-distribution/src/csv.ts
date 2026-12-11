// A small CSV reader for bulk_import_orders (step 12), written here rather
// than added as a dependency because the import needs only the common rules
// (RFC 4180): commas between fields, one record per line (\n or \r\n), and
// double quotes around a field that holds a comma, a quote ("" inside quotes)
// or a line break.
//
// It only splits text into fields. It never decides what a field means: the
// tool checks the header, and the queue consumer validates each row.

/** The CSV couldn't be read at all, such as a quote that is never closed. */
export class CsvError extends Error {
  // Logs and traces record the class name (step 17), so it must be set.
  override name = "CsvError";
}

/** One record and the line of the file it starts on (line 1 is the header), as a spreadsheet numbers its rows. */
export interface CsvRecord {
  line: number;
  fields: string[];
}

/** Splits CSV text into records. Blank lines are dropped but still counted, so line numbers match the file. */
export function parseCsv(text: string): CsvRecord[] {
  // A file saved by Excel can start with a byte-order mark; it isn't data.
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: CsvRecord[] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let start = 1;
  let i = 0;

  const endField = () => {
    record.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    // A line with nothing on it (or only spaces) isn't a row.
    if (!(record.length === 1 && record[0]?.trim() === "")) records.push({ line: start, fields: record });
    record = [];
    start = line;
  };

  while (i < input.length) {
    const c = input[i];
    if (quoted) {
      if (c === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      if (c === "\n") line += 1;
      field += c;
      i += 1;
      continue;
    }
    if (c === '"') {
      // A quote is only special at the start of a field, as in RFC 4180.
      if (field.trim() !== "") {
        throw new CsvError(`Line ${line} has a quote in the middle of a field. Put the whole field in quotes and write the quote as "".`);
      }
      field = "";
      quoted = true;
    } else if (c === ",") {
      endField();
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && input[i + 1] === "\n") i += 1;
      line += 1;
      endRecord();
    } else {
      field += c;
    }
    i += 1;
  }
  if (quoted) throw new CsvError("The CSV ends inside a quoted field: a quote was opened and never closed.");
  if (field !== "" || record.length) endRecord();
  return records;
}
