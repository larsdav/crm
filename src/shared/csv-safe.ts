/**
 * Spreadsheet formula-injection guard for CSV exports. A cell starting with
 * = + - @ (or tab/CR) can run as a formula when the file is opened in Excel or
 * Sheets, and text from public forms ends up in exports. Plain numbers and
 * phone numbers ("-12.5", "+15551234567", "+1 (555) 123-4567") are left alone
 * so the data stays exact; anything else that could be a formula gets a
 * leading apostrophe, which spreadsheets show as text.
 */
const RISKY_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[+-]?[\d\s().-]*\d[\d\s().-]*$/;

export function neutralizeFormula(s: string): string {
  return RISKY_START.test(s) && !(PLAIN_NUMBER.test(s) && !/[=@]/.test(s)) ? `'${s}` : s;
}
