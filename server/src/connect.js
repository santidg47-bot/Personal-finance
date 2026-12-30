// Giving (or renewing) each bank's permission to be read.
import { call } from "./enablebanking.js";
import { DAY, HOUR, HttpError, randomId, sha256 } from "./util.js";

export const BANKS = { revolut: "Revolut", bunq: "Bunq" }; // Same names as the cards in the app.

export async function startAuthorisation(env, origin, bankKey, country) {
  const bank = BANKS[bankKey];
  if (!bank) throw new HttpError(400, "bad_bank", "Elige Revolut o bunq.");
  if (!/^[A-Z]{2}$/.test(country)) throw new HttpError(400, "bad_country", "El país son dos letras, por ejemplo NL o ES.");
  const { aspsps } = await call(env, "GET", "/aspsps", { query: { country, psu_type: "personal", service: "AIS" } });
  const found = (aspsps || []).filter(x => x.name.toLowerCase().includes(bankKey));
  const aspsp = found.find(x => x.name.toLowerCase() === bankKey) || found[0];
  if (!aspsp) throw new HttpError(404, "bank_not_found", `Enable Banking no ofrece ${bank} en ${country}. Prueba con el país con el que lo vinculaste en su panel.`);

  const now = Date.now();
  const seconds = Number(aspsp.maximum_consent_validity) || 90 * 86400;
  const validUntil = now + seconds * 1000 - Math.min(HOUR, seconds * 100);
  const state = randomId();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM auth_states WHERE created_at < ?1`).bind(now - DAY),
    env.DB.prepare(`INSERT INTO auth_states (state, country, bank, psu_headers, valid_until, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
      .bind(state, aspsp.country, bank, JSON.stringify(aspsp.required_psu_headers || []), validUntil, now)
  ]);
  const { url } = await call(env, "POST", "/auth", { body: {
    access: { balances: true, transactions: true, valid_until: new Date(validUntil).toISOString() },
    aspsp: { name: aspsp.name, country: aspsp.country },
    state, redirect_url: origin + "/callback", psu_type: "personal", language: "es"
  } });
  if (!/^https:\/\//.test(url || "")) throw new HttpError(502, "bad_reply", "Enable Banking no ha devuelto un enlace válido.");
  return url;
}

export async function finishAuthorisation(env, params) {
  const db = env.DB, now = Date.now();
  // Single use: only a permission started from /connect in the last hour counts.
  const st = await db.prepare(`UPDATE auth_states SET used_at = ?1 WHERE state = ?2 AND used_at IS NULL AND created_at > ?3 RETURNING *`)
    .bind(now, params.get("state") || "", now - HOUR).first();
  if (!st) throw new HttpError(400, "bad_state", "Este enlace ya se ha usado o ha caducado. Vuelve a empezar desde /connect.");
  if (params.get("error") || !params.get("code")) throw new HttpError(400, "denied", "El banco no ha dado el permiso o lo has cancelado. Puedes volver a intentarlo.");

  const s = await call(env, "POST", "/sessions", { body: { code: params.get("code") } });
  const usable = (s.accounts || []).filter(a => a.uid);
  if (!usable.length) throw new HttpError(409, "no_accounts", "El banco ha dado permiso, pero ninguna de esas cuentas está vinculada en el panel de Enable Banking. Vincúlala allí y repite.");

  const validUntil = Date.parse(s.access?.valid_until) || st.valid_until;
  const importKey = randomId(), ids = new Set(), stmts = [
    db.prepare(`INSERT OR REPLACE INTO connections VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?6)`).bind(s.session_id, st.bank, st.country, validUntil, st.psu_headers, now),
    db.prepare(`UPDATE auth_states SET import_key = ?2, session_id = ?3 WHERE state = ?1`).bind(st.state, importKey, s.session_id)
  ];
  for (const a of usable) {
    // Revolut pockets can share an IBAN, so the currency is part of the identity.
    let key = [a.identification_hash, a.currency].join("|");
    if (ids.has(key)) key += "|" + [a.product, a.details, a.cash_account_type].map(x => x || "").join("|");
    while (ids.has(key)) key += "+";
    ids.add(key);
    stmts.push(db.prepare(
      `INSERT INTO accounts (id, uid, session_id, bank, name, iban_last4, currency) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT (id) DO UPDATE SET uid = excluded.uid, session_id = excluded.session_id, name = excluded.name, run_id = NULL, run_from = NULL,
         run_key = NULL, run_counts = NULL, next_sync_at = 0, last_attempt_at = 0, lease_until = 0, failures = 0, last_error = NULL`
    ).bind((await sha256(key)).slice(0, 24), a.uid, s.session_id, st.bank, a.details || a.product || null, a.account_id?.iban?.slice(-4) || null, a.currency));
  }
  await db.batch(stmts);
  return { bank: st.bank, accounts: usable.length, validUntil, importKey };
}

/** One entry per bank: until when it can be read. */
export async function permissions(db, origin) {
  const { results } = await db.prepare(
    `SELECT c.bank, c.valid_until, c.status FROM connections c WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.session_id = c.session_id) ORDER BY c.created_at DESC`).all();
  const seen = new Set(), now = Date.now();
  return results.filter(r => !seen.has(r.bank) && seen.add(r.bank)).map(r => {
    const days = Math.max(0, Math.floor((r.valid_until - now) / DAY));
    const expired = r.status !== "active" || r.valid_until <= now;
    return {
      bank: r.bank, valid_until: new Date(r.valid_until).toISOString(), days_left: expired ? 0 : days,
      status: expired ? "expired" : days <= 14 ? "expiring" : "ok", renew_url: origin + "/connect"
    };
  });
}
