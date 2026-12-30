// The only file that talks to Enable Banking.
const BASE = "https://api.enablebanking.com";
const UUID = "[0-9a-fA-F-]{36}";

// READ ONLY. Anything that is not on this list is refused before leaving the
// Worker, so payments are impossible even by mistake. The two POSTs only ask
// for and confirm the permission to read.
const ALLOWED = [
  ["GET", /^\/application$/],
  ["GET", /^\/aspsps$/],
  ["POST", /^\/auth$/],
  ["POST", /^\/sessions$/],
  ["GET", new RegExp(`^/accounts/${UUID}/balances$`)],
  ["GET", new RegExp(`^/accounts/${UUID}/transactions$`)]
];

export class BankError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

const b64url = bytes => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64urlText = t => b64url(new TextEncoder().encode(t));

/** Accepts PKCS#8 and PKCS#1 keys, also when pasting has eaten the line breaks. */
export async function importKey(pem) {
  const bad = () => new BankError(0, "BAD_PRIVATE_KEY");
  const m = /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (?:RSA )?PRIVATE KEY-----/.exec(String(pem || "").replace(/\\n/g, "\n"));
  if (!m) throw bad();
  try {
    let der = Uint8Array.from(atob(m[2].replace(/\s+/g, "")), c => c.charCodeAt(0));
    if (m[1]) {
      const len = n => n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
      const head = [2, 1, 0, 0x30, 13, 6, 9, 0x2a, 0x86, 0x48, 0x86, 0xf7, 13, 1, 1, 1, 5, 0, 4, ...len(der.length)];
      der = Uint8Array.from([0x30, ...len(head.length + der.length), ...head, ...der]);
    }
    return await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  } catch { throw bad(); }
}

let cached = null; // Signing is the most expensive step, so one JWT is reused for an hour.

async function jwt(env) {
  const now = Math.floor(Date.now() / 1000);
  const appId = String(env.EB_APP_ID || "").trim();
  if (!appId || !env.EB_PRIVATE_KEY) throw new BankError(0, "MISSING_SECRETS");
  if (cached && cached.appId === appId && cached.pem === env.EB_PRIVATE_KEY && cached.exp - now > 300) return cached.token;
  const key = await importKey(env.EB_PRIVATE_KEY);
  const exp = now + 3600;
  const body = b64urlText(JSON.stringify({ typ: "JWT", alg: "RS256", kid: appId })) + "." +
    b64urlText(JSON.stringify({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat: now, exp }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body));
  cached = { appId, pem: env.EB_PRIVATE_KEY, exp, token: body + "." + b64url(new Uint8Array(sig)) };
  return cached.token;
}

export async function call(env, method, path, { query, body, headers } = {}) {
  if (!ALLOWED.some(([m, re]) => m === method && re.test(path))) throw new BankError(0, "NOT_ALLOWED_READ_ONLY");
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query || {})) if (v != null) url.searchParams.set(k, v);
  const init = { method, headers: { ...headers, Authorization: "Bearer " + await jwt(env), Accept: "application/json" }, signal: AbortSignal.timeout(60_000) };
  if (body) { init.body = JSON.stringify(body); init.headers["Content-Type"] = "application/json"; }
  let res;
  try { res = await fetch(url, init); } catch { throw new BankError(0, "NETWORK_ERROR"); }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    const code = typeof data?.error === "string" ? data.error : res.status === 429 ? "ASPSP_RATE_LIMIT_EXCEEDED" : "HTTP_" + res.status;
    throw new BankError(res.status, code);
  }
  return data;
}

/**
 * Headers that tell the bank the user is present, so the request does not count
 * towards the daily background limit. Only for requests the user has started.
 * Returns null when one that the bank requires is not available (all or none).
 */
export function psuHeaders(request, required, appOrigin) {
  const h = n => request.headers.get(n);
  const { latitude, longitude } = request.cf || {};
  const all = {
    "Psu-Ip-Address": h("CF-Connecting-IP"),
    "Psu-User-Agent": h("User-Agent"),
    "Psu-Referer": h("Referer") || appOrigin,
    "Psu-Accept": h("Accept") || "*/*",
    "Psu-Accept-Charset": h("Accept-Charset") || "utf-8",
    "Psu-Accept-Encoding": h("Accept-Encoding") || "gzip",
    "Psu-Accept-Language": h("Accept-Language") || "es"
  };
  const out = {}, need = new Set((required || []).map(x => x.toLowerCase()));
  for (const [k, v] of Object.entries(all)) if (v) { out[k] = v; need.delete(k.toLowerCase()); }
  // Location is only shared when the bank insists on it.
  if (need.has("psu-geo-location") && latitude && longitude) { out["Psu-Geo-Location"] = `${latitude},${longitude}`; need.delete("psu-geo-location"); }
  return need.size || !out["Psu-Ip-Address"] ? null : out;
}
