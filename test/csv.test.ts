import { describe, expect, it } from "vitest";
import { guessField, IMPORT_FIELDS, parseCsv } from "../src/web/lib/csv";

describe("CSV import parsing", () => {
  it("handles quotes, escaped quotes, embedded newlines, CRLF and a BOM", () => {
    const rows = parseCsv('﻿Name,Notes\r\n"Acme, Inc.","He said ""hi""\nthen left"\r\n\r\nGlobex,\n');
    expect(rows).toEqual([
      ["Name", "Notes"],
      ["Acme, Inc.", 'He said "hi"\nthen left'],
      ["Globex", ""],
    ]);
  });

  it("maps common export headers to CRM fields", () => {
    const fields = IMPORT_FIELDS.people as unknown as { key: string; aliases: string[] }[];
    expect(guessField("First Name", fields)).toBe("first_name");
    expect(guessField("E-mail", fields)).toBe("email");
    expect(guessField("Organization", fields)).toBe("company");
    expect(guessField("Favourite colour", fields)).toBe("");
  });
});
