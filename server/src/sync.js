import { call } from "./enablebanking.js";
import { DAY, HOUR, MIN, day, randomId, sha256, toCents } from "./util.js";

const EVERY = 6 * HOUR - 10 * MIN; // Banks allow about 4 background reads a day.
const OVERLAP = 14 * DAY;          // Recent days are read again to catch corrections.
const COOLDOWN = 2 * MIN;          // For the "refresh" button.
const LEASE = 6 * MIN;
const DEAD = ["EXPIRED_SESSION", "REVOKED_SESSION", "CLOSED_SESSION", "SESSION_DOES_NOT_EXIST"];

const clean = s => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 300);

/** Enable Banking transactions -> our rows. `counts` tells apart identical ones without reference. */
export async function normalise(accountId, list, counts, today) {
  const rows = [];
  for (const t of list) {
    const cents = toCents(t.transaction_amount?.amount), currency = t.transaction_amount?.currency;
    if (cents === null || !currency || ["CNCL", "RJCT", "SCHD"].includes(t.status)) continue;
    const out = t.credit_debit_indicator === "DBIT";
    const amount = out ? -Math.abs(cents) : Math.abs(cents);
    const status = t.status === "BOOK" || (t.status === "OTHR" && t.booking_date) ? "booked" : "pending";
    const counterparty = clean((out ? t.creditor : t.debtor)?.name) || null;
    const description = clean((t.remittance_information || []).filter(Boolean).join(" ")) || counterparty || clean(t.note);
    const given = t.booking_date || t.transaction_date || t.value_date;
    const ref = t.entry_reference || null;
    let key;
    if (ref) key = ["ref", ref, amount, currency];
    else {
      key = ["fp", status, given || "", amount, currency, description];
      const k = key.join("|"), n = counts[k] = (counts[k] || 0) + 1;
      key.push(n);
    }
    rows.push({ key: JSON.stringify([accountId, ...key]), ref, date: (given || today).slice(0, 10), amount, currency, status, description, counterparty, mcc: t.merchant_category_code || null });
  }
  const ids = await Promise.all(rows.map(r => sha256(r.key)));
  rows.forEach((r, i) => { r.id = ids[i].slice(0, 32); delete r.key; });
  return rows;
}

/** One statement for a whole page: cheap in CPU, which is what the free plan limits. */
const upsert = (db, accountId, run, now, rows) => db.prepare(
  `INSERT INTO transactions (id, account_id, entry_reference, date, amount, currency, status, description, counterparty, mcc, first_run, seen_run, created_at)
   SELECT value->>'id', ?1, value->>'ref', value->>'date', value->>'amount', value->>'currency', value->>'status', value->>'description', value->>'counterparty', value->>'mcc', ?2, ?2, ?3
   FROM json_each(?4) WHERE true
   ON CONFLICT (id) DO UPDATE SET date = excluded.date, description = excluded.description, counterparty = excluded.counterparty,
     mcc = excluded.mcc, seen_run = excluded.seen_run, status = CASE WHEN transactions.status = 'booked' THEN 'booked' ELSE excluded.status END`
).bind(accountId, run, now, JSON.stringify(rows));

/**
 * After reading a whole period: a row the bank no longer returns was a pending
 * payment that is now booked, or a booked one whose reference the bank changed.
 * Its category moves to the new row and the old one goes. A booked row without
 * a clear replacement is kept: money is never deleted on a doubt.
 */
async function reconcile(db, accountId, run, from) {
  const gone = (await db.prepare(
    `SELECT t.*, c.category FROM transactions t LEFT JOIN categories c ON c.transaction_id = t.id
     WHERE t.account_id = ?1 AND t.seen_run <> ?2 AND (t.status = 'pending' OR t.date > ?3) ORDER BY t.date LIMIT 200`
  ).bind(accountId, run, from || "0000").all()).results;
  if (!gone.length) return;
  const fresh = (await db.prepare(
    `SELECT id, entry_reference, date, amount, currency, description FROM transactions WHERE account_id = ?1 AND first_run = ?2 AND status = 'booked'`
  ).bind(accountId, run).all()).results;
  const used = new Set(), todo = [];
  for (const g of gone) {
    const pending = g.status === "pending";
    let best = null, bestScore = Infinity;
    for (const f of fresh) {
      if (used.has(f.id) || f.currency !== g.currency) continue;
      const sameRef = pending && g.entry_reference && f.entry_reference === g.entry_reference;
      const d = (Date.parse(f.date) - Date.parse(g.date)) / DAY;
      if (!sameRef && (f.amount !== g.amount || d < -3 || d > (pending ? 10 : 3))) continue;
      const score = sameRef ? -1 : Math.abs(d) + (f.description === g.description ? 0 : 20);
      if (score < bestScore) { best = f; bestScore = score; }
    }
    if (best) {
      used.add(best.id);
      if (g.category) todo.push(db.prepare(`UPDATE OR IGNORE categories SET transaction_id = ?1 WHERE transaction_id = ?2`).bind(best.id, g.id));
    }
    if (best || pending) todo.push(
      db.prepare(`DELETE FROM categories WHERE transaction_id = ?1`).bind(g.id),
      db.prepare(`DELETE FROM transactions WHERE id = ?1`).bind(g.id));
  }
  if (todo.length) await db.batch(todo);
}

async function startRun(db, a, now) {
  let from = null;
  if (a.backfilled) {
    const p = await db.prepare(`SELECT MIN(date) AS d FROM transactions WHERE account_id = ?1 AND status = 'pending'`).bind(a.id).first();
    from = day((a.last_success_at || now - 70 * DAY) - OVERLAP);
    const floor = day(now - 30 * DAY);
    if (p?.d && p.d < from) from = from < floor ? from : p.d > floor ? p.d : floor;
  }
  return { id: randomId(8), from, key: null, counts: {} };
}

// "longest" for the first import and for gaps so old that the normal one can be refused.
const strategyFor = (from, now) => !from || from < day(now - 85 * DAY) ? "longest" : undefined;

/** Reads one account. Returns true when it is up to date, false when pages are left. */
async function syncAccount(env, a, psu, maxPages) {
  const db = env.DB, now = Date.now(), opts = psu ? { headers: psu } : {};
  const path = `/accounts/${a.uid}`;
  let run = a.run_id
    ? { id: a.run_id, from: a.run_from, key: a.run_key, counts: JSON.parse(a.run_counts || "{}") }
    : null;

  if (!run) {
    const { balances } = await call(env, "GET", path + "/balances", opts);
    const rows = (balances || []).map(b => ({ type: b.balance_type, amount: toCents(b.balance_amount?.amount), currency: b.balance_amount?.currency }))
      .filter(b => b.amount !== null && b.currency);
    if (rows.length) await db.batch([
      db.prepare(`DELETE FROM balances WHERE account_id = ?1`).bind(a.id),
      ...rows.map(b => db.prepare(`INSERT OR REPLACE INTO balances VALUES (?1, ?2, ?3, ?4, ?5)`).bind(a.id, b.type, b.amount, b.currency, now))
    ]);
    run = await startRun(db, a, now);
  }

  for (let page = 0; page < maxPages; page++) {
    const data = await call(env, "GET", path + "/transactions", {
      ...opts, query: { date_from: run.from, strategy: strategyFor(run.from, now), continuation_key: run.key }
    });
    const rows = await normalise(a.id, data.transactions || [], run.counts, day(now));
    run.key = data.continuation_key || null;
    const stmts = rows.length ? [upsert(db, a.id, run.id, now, rows)] : [];
    if (run.key) stmts.push(db.prepare(`UPDATE accounts SET run_id = ?2, run_from = ?3, run_key = ?4, run_counts = ?5 WHERE id = ?1`)
      .bind(a.id, run.id, run.from, run.key, JSON.stringify(run.counts)));
    if (stmts.length) await db.batch(stmts);
    if (!run.key) {
      await reconcile(db, a.id, run.id, run.from);
      await db.prepare(
        `UPDATE accounts SET run_id = NULL, run_from = NULL, run_key = NULL, run_counts = NULL, backfilled = 1,
         last_success_at = ?2, next_sync_at = ?3, failures = 0, last_error = NULL, lease_until = 0 WHERE id = ?1`
      ).bind(a.id, now, now + EVERY).run();
      return true;
    }
  }
  await db.prepare(`UPDATE accounts SET next_sync_at = 0, lease_until = 0, failures = 0, last_error = NULL WHERE id = ?1`).bind(a.id).run();
  return false;
}

async function recordFailure(db, a, e) {
  const code = e.code || "INTERNAL_ERROR", now = Date.now();
  if (!e.code) console.error("sync failed", e.message);
  const wait = code === "ASPSP_RATE_LIMIT_EXCEEDED" || a.failures >= 2 ? EVERY : HOUR - 5 * MIN;
  const stmts = [db.prepare(`UPDATE accounts SET failures = failures + 1, last_error = ?2, next_sync_at = ?3, lease_until = 0 WHERE id = ?1`).bind(a.id, code, now + wait)];
  if (DEAD.includes(code)) stmts.push(db.prepare(`UPDATE connections SET status = 'expired' WHERE session_id = ?1`).bind(a.session_id));
  // The bookmark for the next page no longer works: start again. If the first
  // full import cannot finish, settle for the recent period.
  if (code.startsWith("WRONG_") || a.failures >= 2) stmts.push(db.prepare(
    `UPDATE accounts SET run_id = NULL, run_from = NULL, run_key = NULL, run_counts = NULL, backfilled = CASE WHEN run_id IS NULL THEN backfilled ELSE 1 END WHERE id = ?1`).bind(a.id));
  await db.batch(stmts);
  return code;
}

/**
 * Background (cron): accounts that are due. `user`: the person pressed refresh
 * or has just authorised a bank; { psuFor(required) } builds their headers.
 */
export async function syncDue(env, { user = null, sessionId = null, maxAccounts = 6, maxPages = 3 } = {}) {
  const db = env.DB, now = Date.now(), errors = [];
  const where = user ? `(a.run_id IS NOT NULL OR a.last_attempt_at < ?2)` : `a.next_sync_at <= ?2`;
  const sql = `FROM accounts a JOIN connections c ON c.session_id = a.session_id
    WHERE c.status = 'active' AND c.valid_until > ?1 AND a.lease_until < ?1 AND ${where} AND (?3 IS NULL OR a.session_id = ?3)`;
  const args = [now, user ? now - COOLDOWN : now, sessionId];
  const due = (await db.prepare(`SELECT a.*, c.psu_headers ${sql} ORDER BY a.last_attempt_at LIMIT ?4`).bind(...args, maxAccounts).all()).results;
  let updated = 0, unfinished = 0;
  for (const a of due) {
    // Reserve it first: no two readers at once, and if the Worker is cut off
    // half way this account waits its turn instead of blocking the others.
    const t = Date.now();
    const got = await db.prepare(`UPDATE accounts SET lease_until = ?2, last_attempt_at = ?1, next_sync_at = ?3 WHERE id = ?4 AND lease_until < ?1`)
      .bind(t, t + LEASE, t + HOUR - 5 * MIN, a.id).run();
    if (!got.meta.changes) continue;
    try {
      if (await syncAccount(env, a, user ? user.psuFor(JSON.parse(a.psu_headers)) : null, maxPages)) updated++;
      else unfinished++;
    } catch (e) { errors.push({ account_id: a.id, bank: a.bank, error: await recordFailure(db, a, e) }); }
  }
  const failed = new Set(errors.map(e => e.account_id));
  const left = (await db.prepare(`SELECT a.id ${sql}`).bind(...args).all()).results.filter(x => !failed.has(x.id)).length;
  return { updated, unfinished, errors, more: left > 0 };
}
