/**
 * Output encoding for outbound email.
 *
 * Workflow emails carry values from events that tenants' own users control
 * (store names, product titles, buyer names), so an HTML body escapes each
 * value it inserts, and header-bound values (subject, addresses) never carry a
 * line break that could start a new header
 */

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

/**
 * Escape text for HTML, safe in element content and in quoted attribute values
 */
export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"'`]/g, (ch) => HTML_ESCAPES[ch] ?? ch);

/** CR, LF, and every other control or line separator character */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f\u2028\u2029]+/g;

/**
 * Flatten text to one header line: CR, LF, and other control characters
 * become single spaces
 */
export const toHeaderLine = (text: string): string =>
  text.replace(CONTROL_CHARACTERS, " ").replace(/\s+/g, " ").trim();

/**
 * Whether any address in a header value carries a line break
 */
export const hasLineBreak = (value: unknown): boolean =>
  (Array.isArray(value) ? value : [value]).some(
    (v) => typeof v === "string" && /[\r\n\u2028\u2029]/.test(v),
  );
