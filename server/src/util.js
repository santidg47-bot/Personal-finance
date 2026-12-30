const enc = new TextEncoder();

export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

export class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export async function sha256(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
  let s = "";
  for (const b of d) s += b.toString(16).padStart(2, "0");
  return s;
}

export function randomId(bytes = 32) {
  let s = "";
  for (const b of crypto.getRandomValues(new Uint8Array(bytes))) s += b.toString(16).padStart(2, "0");
  return s;
}

/** Compares two secrets without revealing by timing how much of them matches. */
export async function sameSecret(a, b) {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

export const day = ms => new Date(ms).toISOString().slice(0, 10);

export function isDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(s + "T00:00:00Z");
  return !Number.isNaN(t) && day(t) === s;
}

/** "-12.345" -> -1235. Works on text, so no floating point surprises. */
export function toCents(value) {
  const m = /^\s*([+-]?)(\d*)(?:\.(\d*))?\s*$/.exec(String(value ?? ""));
  if (!m || !(m[2] || m[3])) return null;
  const f = ((m[3] || "") + "000").slice(0, 3);
  const c = Number(m[2] || 0) * 100 + Number(f.slice(0, 2)) + (f[2] >= "5" ? 1 : 0);
  if (!Number.isSafeInteger(c)) return null;
  return m[1] === "-" && c ? -c : c;
}

export async function readJson(request, maxBytes) {
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, "too_large", "The request is too large; send it in smaller parts.");
  try { return JSON.parse(text); } catch { throw new HttpError(400, "bad_json", "The body is not valid JSON."); }
}
