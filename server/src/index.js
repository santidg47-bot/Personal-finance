import { BankError, call, psuHeaders } from "./enablebanking.js";
import { BANKS, finishAuthorisation, permissions, startAuthorisation } from "./connect.js";
import { connectPage, esc, importPage, page, setupPage } from "./pages.js";
import { ensureSchema } from "./schema.js";
import { syncDue } from "./sync.js";
import { DAY, HOUR, HttpError, day, isDate, readJson, sameSecret, toCents } from "./util.js";

const BEST_BALANCE = ["ITAV", "ITBD", "XPCD", "CLAV", "CLBD"];
const CARD = Object.values(BANKS);
const SECRETS = ["EB_PRIVATE_KEY", "EB_APP_ID", "APP_TOKEN"];

async function checkToken(env, given) {
  if (!env.APP_TOKEN || env.APP_TOKEN.trim().length < 32) throw new HttpError(503, "not_configured", "APP_TOKEN is missing or shorter than 32 characters.");
  if (!given || !await sameSecret(given.trim(), env.APP_TOKEN.trim())) throw new HttpError(401, "unauthorized", "Wrong token.");
}

function pageParams(url) {
  const since = url.searchParams.get("since"), after = url.searchParams.get("after");
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit")) || 500, 1), 1000);
  if (!isDate(since)) throw new HttpError(400, "bad_date", "Use ?since=YYYY-MM-DD.");
  const [d, id] = after ? [after.slice(0, 10), after.slice(11)] : [since, ""];
  if (!isDate(d)) throw new HttpError(400, "bad_cursor", "Wrong value for after.");
  return { since: d < since ? since : d, id: d < since ? "" : id, limit };
}
const cut = (rows, limit) => {
  const next = rows.length > limit;
  if (next) rows.length = limit;
  const last = rows[rows.length - 1];
  return next ? `${last.date}_${last.id}` : null;
};

async function listTransactions(env, url) {
  const p = pageParams(url);
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.account_id, a.bank, t.date, t.amount, t.currency, t.status, t.description, t.counterparty, t.mcc, c.category
     FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.transaction_id = t.id
     WHERE (t.date, t.id) > (?1, ?2) ORDER BY t.date, t.id LIMIT ?3`).bind(p.since, p.id, p.limit + 1).all();
  const next = cut(results, p.limit);
  for (const t of results) t.amount /= 100;
  return { transactions: results, next };
}

/** Hand-written entries, marking those that look like something the bank also sent. */
async function listManual(env, url) {
  const p = pageParams(url);
  const { results } = await env.DB.prepare(`SELECT * FROM manual WHERE (date, id) > (?1, ?2) ORDER BY date, id LIMIT ?3`).bind(p.since, p.id, p.limit + 1).all();
  const next = cut(results, p.limit);
  let bank = [];
  if (results.length) bank = (await env.DB.prepare(
    `SELECT t.id, a.bank, t.date, t.amount FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE t.currency = 'EUR' AND t.date BETWEEN ?1 AND ?2 ORDER BY t.date`
  ).bind(day(Date.parse(results[0].date) - 3 * DAY), day(Date.parse(results[results.length - 1].date) + 3 * DAY)).all()).results;
  const index = new Map(), used = new Set();
  for (const b of bank) { const k = b.bank + b.amount; index.has(k) ? index.get(k).push(b) : index.set(k, [b]); }
  const manual = results.map(m => {
    const entry = { ...JSON.parse(m.data), possible_duplicate_of: null };
    if (CARD.includes(m.card) && !entry.adj && m.category !== "Opening") {
      const gap = b => Math.abs(Date.parse(b.date) - Date.parse(m.date));
      const hit = (index.get(m.card + (m.category === "Income" ? m.amount : -m.amount)) || [])
        .filter(b => !used.has(b.id) && gap(b) <= 3 * DAY).sort((x, y) => gap(x) - gap(y))[0];
      if (hit) { used.add(hit.id); entry.possible_duplicate_of = hit.id; }
    }
    return entry;
  });
  return { manual, next };
}

async function listBalances(env) {
  const [acc, bal] = await env.DB.batch([
    env.DB.prepare(`SELECT id, bank, name, iban_last4, currency, last_success_at, last_error, backfilled FROM accounts ORDER BY bank, name, id`),
    env.DB.prepare(`SELECT * FROM balances`)
  ]);
  return { accounts: acc.results.map(a => {
    const rank = b => { const i = BEST_BALANCE.indexOf(b.type); return (b.currency === a.currency ? 0 : 100) + (i < 0 ? 50 : i); };
    const b = bal.results.filter(x => x.account_id === a.id).sort((x, y) => rank(x) - rank(y))[0];
    return {
      id: a.id, bank: a.bank, name: a.name, iban_last4: a.iban_last4, balance: b ? b.amount / 100 : null, currency: b?.currency || a.currency,
      balance_at: b ? new Date(b.updated_at).toISOString() : null, last_sync: a.last_success_at ? new Date(a.last_success_at).toISOString() : null,
      history_complete: !!a.backfilled, error: a.last_error
    };
  }) };
}

async function setCategory(env, id, request) {
  const body = await readJson(request, 2000), c = body?.category;
  if (c !== null && (typeof c !== "string" || !c.trim() || c.length > 60)) throw new HttpError(400, "bad_category", "category must be a text of up to 60 characters, or null to clear it.");
  if (!await env.DB.prepare(`SELECT 1 FROM transactions WHERE id = ?1`).bind(id).first()) throw new HttpError(404, "not_found", "That transaction does not exist.");
  await (c === null
    ? env.DB.prepare(`DELETE FROM categories WHERE transaction_id = ?1`).bind(id)
    : env.DB.prepare(`INSERT INTO categories VALUES (?1, ?2, ?3) ON CONFLICT (transaction_id) DO UPDATE SET category = excluded.category, updated_at = excluded.updated_at`).bind(id, c.trim(), Date.now())).run();
  return { id, category: c === null ? null : c.trim() };
}

async function saveManual(env, request) {
  const body = await readJson(request, 1_000_000), list = body?.entries;
  if (!Array.isArray(list) || list.length > 500) throw new HttpError(400, "bad_entries", "Send { entries: [...] } with up to 500 entries.");
  const rows = list.map((t, i) => {
    const amount = typeof t?.amt === "number" && Number.isFinite(t.amt) ? toCents(t.amt.toFixed(2)) : null;
    const ok = typeof t?.id === "string" && t.id && t.id.length <= 100 && isDate(t.date) && amount !== null &&
      typeof t.cat === "string" && typeof t.card === "string" && JSON.stringify(t).length <= 4000;
    // All or nothing, so that the app never believes something was saved when it was not.
    if (!ok) throw new HttpError(400, "bad_entry", `Entry number ${i + 1} needs id, date (YYYY-MM-DD), amt, card and cat.`);
    const { possible_duplicate_of, ...data } = t;
    return { id: t.id, date: t.date, amount, card: t.card, cat: t.cat, data: JSON.stringify(data) };
  });
  if (rows.length) await env.DB.prepare(
    `INSERT INTO manual SELECT value->>'id', value->>'date', value->>'amount', value->>'card', value->>'cat', value->>'data', ?1 FROM json_each(?2) WHERE true
     ON CONFLICT (id) DO UPDATE SET date = excluded.date, amount = excluded.amount, card = excluded.card, category = excluded.category, data = excluded.data, updated_at = excluded.updated_at`
  ).bind(Date.now(), JSON.stringify(rows)).run();
  return { saved: rows.length };
}

const userSync = (env, request, extra) => syncDue(env, {
  user: { psuFor: required => psuHeaders(request, required, env.APP_ORIGIN + "/") }, maxAccounts: 4, maxPages: 2, ...extra
});

async function api(request, env, url) {
  const route = request.method + " " + url.pathname;
  const auth = /^Bearer (.+)$/.exec(request.headers.get("Authorization") || "");
  await checkToken(env, auth?.[1]);
  await ensureSchema(env.DB);
  let m, data;
  if (route === "GET /transactions") data = await listTransactions(env, url);
  else if (route === "GET /balances") data = await listBalances(env);
  else if (route === "GET /manual") data = await listManual(env, url);
  else if (route === "POST /manual") data = await saveManual(env, request);
  else if (route === "POST /sync") data = await userSync(env, request);
  else if ((m = /^PUT \/transactions\/([0-9a-f]{32})\/category$/.exec(route))) data = await setCategory(env, m[1], request);
  else if ((m = /^DELETE \/manual\/([^/]{1,300})$/.exec(route))) {
    let id; try { id = decodeURIComponent(m[1]); } catch { throw new HttpError(400, "bad_id", "Wrong id."); }
    data = { deleted: (await env.DB.prepare(`DELETE FROM manual WHERE id = ?1`).bind(id).run()).meta.changes };
  } else throw new HttpError(404, "not_found", "No such address.");
  return { ...data, permissions: await permissions(env.DB, url.origin) };
}

const EXPLAIN = {
  MISSING_SECRETS: "Faltan EB_APP_ID o EB_PRIVATE_KEY en Cloudflare.",
  BAD_PRIVATE_KEY: "EB_PRIVATE_KEY no es una clave válida. Copia el .pem entero, con las líneas BEGIN y END.",
  REDIRECT_URI_NOT_ALLOWED: "Falta añadir la dirección /callback de este servidor en tu aplicación de Enable Banking.",
  NO_ACCOUNTS_ADDED: "Tu aplicación no tiene cuentas vinculadas en el panel de Enable Banking."
};
const explain = e => e instanceof HttpError ? e.message
  : e instanceof BankError ? EXPLAIN[e.code] || (e.status === 401 || e.status === 403
    ? `Enable Banking no acepta las credenciales (${e.code}). Revisa que EB_APP_ID y la clave sean de la misma aplicación.`
    : `Enable Banking ha respondido con un error: ${e.code}.`)
  : "Error interno del servidor.";

async function connect(request, env, url) {
  const missing = SECRETS.filter(s => !env[s]);
  if (missing.length) return setupPage(missing);
  if (request.method === "GET") return connectPage();
  const form = await request.formData(), get = k => String(form.get(k) || "").trim();
  try {
    await checkToken(env, get("token"));
    await ensureSchema(env.DB);
    if (get("action") !== "check")
      return new Response(null, { status: 303, headers: { Location: await startAuthorisation(env, url.origin, get("bank"), get("country").toUpperCase()), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    const app = await call(env, "GET", "/application"), back = url.origin + "/callback";
    const lines = [
      ["Las claves funcionan", true], ["La aplicación está activa", app.active], ["Está en Production", app.environment === "PRODUCTION"],
      [`La dirección ${back} está añadida`, (app.redirect_urls || []).includes(back)]
    ].map(([t, ok]) => `<li class="${ok ? "ok" : "bad"}">${ok ? "✓" : "✗"} ${esc(t)}</li>`).join("");
    const perms = (await permissions(env.DB, url.origin)).map(p => `<li>${esc(p.bank)}: ${p.status === "expired" ? "caducado" : `quedan ${p.days_left} días`}</li>`).join("");
    return connectPage(`<ul>${lines}</ul>${perms && `<p>Permisos:</p><ul>${perms}</ul>`}`);
  } catch (e) {
    if (!(e instanceof HttpError || e instanceof BankError)) console.error("connect failed", e.message);
    const text = e.code === "unauthorized" ? "El token no es correcto." : e.code === "not_configured" ? "APP_TOKEN debe tener al menos 32 caracteres. Crea uno en /setup." : explain(e);
    return connectPage(`<p class="bad">${esc(text)}</p>`, e.code === "unauthorized" ? 401 : 400);
  }
}

async function handle(request, env) {
  const url = new URL(request.url), at = request.method + " " + url.pathname;
  if (at === "GET /") return Response.redirect(url.origin + "/connect", 302);
  if (at === "GET /setup") return setupPage(SECRETS.filter(s => !env[s]));
  if (at === "GET /connect" || at === "POST /connect") return connect(request, env, url);
  if (at === "GET /callback") {
    try {
      await ensureSchema(env.DB);
      return importPage(await finishAuthorisation(env, url.searchParams));
    } catch (e) {
      if (!(e instanceof HttpError || e instanceof BankError)) console.error("callback failed", e.message);
      return page("No se ha podido conectar", `<p class="bad">${esc(explain(e))}</p><p><a href="/connect">Volver a intentarlo</a></p>`, { status: 400 });
    }
  }

  const cors = request.headers.get("Origin") === env.APP_ORIGIN
    ? { "Access-Control-Allow-Origin": env.APP_ORIGIN, "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400" }
    : {};
  const headers = { ...cors, Vary: "Origin", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  try {
    if (at === "POST /import") { // Called by the page shown after authorising a bank.
      await ensureSchema(env.DB);
      const { key } = await readJson(request, 1000) || {};
      const st = typeof key === "string" && key && await env.DB.prepare(`SELECT session_id FROM auth_states WHERE import_key = ?1 AND used_at > ?2`).bind(key, Date.now() - HOUR).first();
      if (!st) throw new HttpError(401, "unauthorized", "Este enlace ha caducado.");
      const r = await userSync(env, request, { sessionId: st.session_id, maxAccounts: 1 });
      const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.session_id = ?1`).bind(st.session_id).first();
      return Response.json({ ...r, transactions: n.n }, { headers });
    }
    return Response.json(await api(request, env, url), { headers });
  } catch (e) {
    if (e instanceof HttpError) return Response.json({ error: e.code, message: e.message }, { status: e.status, headers });
    console.error("request failed", e.message);
    return Response.json({ error: "internal", message: "Internal error." }, { status: 500, headers });
  }
}

export default {
  fetch: handle,
  async scheduled(event, env) {
    await ensureSchema(env.DB);
    const r = await syncDue(env);
    if (r.updated || r.errors.length) console.log(JSON.stringify({ updated: r.updated, errors: r.errors.map(e => e.bank + ":" + e.error) }));
  }
};
