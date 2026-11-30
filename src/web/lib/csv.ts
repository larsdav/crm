/** RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF/LF, BOM). */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((f) => f !== "")) rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f !== "")) rows.push(row);
  return rows;
}

/** Guess which CRM field a CSV header refers to. */
export function guessField(header: string, fields: { key: string; aliases: string[] }[]): string {
  const h = header.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const f of fields) if (f.aliases.some((a) => a.replace(/[^a-z0-9]/g, "") === h)) return f.key;
  return "";
}

export const IMPORT_FIELDS = {
  people: [
    { key: "first_name", label: "First name", aliases: ["first name", "firstname", "given name", "first"] },
    { key: "last_name", label: "Last name", aliases: ["last name", "lastname", "surname", "family name", "last"] },
    { key: "email", label: "Email", aliases: ["email", "email address", "e-mail", "work email"] },
    { key: "phone", label: "Phone", aliases: ["phone", "phone number", "mobile", "telephone"] },
    { key: "title", label: "Job title", aliases: ["title", "job title", "position", "role"] },
    { key: "company", label: "Company name", aliases: ["company", "company name", "organization", "organisation", "account"] },
    { key: "linkedin_url", label: "LinkedIn URL", aliases: ["linkedin", "linkedin url", "linkedin profile"] },
  ],
  companies: [
    { key: "name", label: "Name", aliases: ["name", "company", "company name", "organization", "account name"] },
    { key: "domain", label: "Domain", aliases: ["domain", "website", "company domain", "url"] },
    { key: "industry", label: "Industry", aliases: ["industry", "sector"] },
    { key: "size", label: "Size", aliases: ["size", "employees", "company size", "headcount"] },
    { key: "description", label: "Description", aliases: ["description", "about", "notes"] },
  ],
} as const;
