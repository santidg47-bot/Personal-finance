// Runs the real Worker in Cloudflare's local runtime against a make-believe bank.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { buildSync } from "esbuild";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";

const TOKEN = "t".repeat(64), APP = "https://santidg47-bot.github.io", ME = "https://pf.example.workers.dev";
const U1 = "11111111-1111-4111-8111-111111111111", U2 = "22222222-2222-4222-8222-222222222222";
const DAY = 86400e3, ago = n => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
const keys = generateKeyPairSync("rsa", { modulusLength: 4096 });
const pkcs8 = keys.privateKey.export({ type: "pkcs8", format: "pem" }), pkcs1 = keys.privateKey.export({ type: "pkcs1", format: "pem" });
const script = buildSync({ entryPoints: ["src/index.js"], bundle: true, format: "esm", write: false }).outputFiles[0].text;

let mf, db, bank, calls;
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fail = (error, status) => reply({ message: "x", error }, status);
const tx = (ref, amount, date, extra = {}) => ({
  entry_reference: ref, transaction_amount: { currency: "EUR", amount }, credit_debit_indicator: "DBIT", status: "BOOK",
  booking_date: date, creditor: { name: "Albert Heijn" }, remittance_information: ["Compra"], ...extra
});

function outbound(request) {
  const url = new URL(request.url), at = request.method + " " + url.pathname;
  calls.push({ at, query: url.searchParams, headers: request.headers });
  if (url.hostname !== "api.enablebanking.com") return new Response("unexpected host", { status: 599 });
  const [h, p, s] = request.headers.get("Authorization").slice(7).split(".");
  if (!createVerify("RSA-SHA256").update(h + "." + p).verify(keys.publicKey, s, "base64url")) return fail("UNAUTHORIZED_ACCESS", 401);
  return bank(at, url, request);
}
const options = pem => convertV4MiniflareOptions({
  modules: true, script, compatibilityDate: "2026-07-01", d1Databases: ["DB"], outboundService: outbound,
  bindings: { APP_ORIGIN: APP, APP_TOKEN: TOKEN, EB_APP_ID: "app-id", EB_PRIVATE_KEY: pem }
});

let pages, balances, sessionAccounts, transactionsError;
const defaultBank = async (at, url, request) => {
  if (at === "GET /application") return reply({ active: true, environment: "PRODUCTION", redirect_urls: [ME + "/callback"] });
  if (at === "GET /aspsps") return reply({ aspsps: [{ name: "Revolut", country: "NL", maximum_consent_validity: 180 * 86400, required_psu_headers: ["Psu-Ip-Address"] }] });
  if (at === "POST /auth") { const b = await request.json(); calls.at(-1).body = b; return reply({ url: "https://bank.example/ok?state=" + b.state }); }
  if (at === "POST /sessions") { const b = await request.json(); return b.code === "good" ? reply({ session_id: crypto.randomUUID(), accounts: sessionAccounts, access: { valid_until: new Date(Date.now() + 100.5 * DAY).toISOString() } }) : fail("WRONG_AUTHORIZATION_CODE", 400); }
  if (at.endsWith("/balances")) return reply({ balances });
  if (at.endsWith("/transactions")) return transactionsError ? fail(...transactionsError) : reply(pages[url.searchParams.get("continuation_key") || ""]);
  return fail("X", 404);
};

const get = (path, init = {}) => mf.dispatchFetch(ME + path, { redirect: "manual", ...init, headers: { Authorization: "Bearer " + TOKEN, "CF-Connecting-IP": "203.0.113.7", "User-Agent": "test", ...init.headers } });
const json = async (path, method = "GET", body) => { const r = await get(path, { method, body: body && JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
const cron = async () => (await mf.getWorker()).scheduled({ cron: "17 * * * *" });
const list = async () => (await json("/transactions?since=2020-01-01")).transactions;
const makeDue = () => db.prepare("UPDATE accounts SET next_sync_at = 0, last_attempt_at = 0").run();
const form = f => get("/connect", { method: "POST", body: new URLSearchParams({ token: TOKEN, bank: "revolut", country: "nl", ...f }).toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" } });

async function connectBank() {
  const r = await form({ action: "authorise" });
  assert.equal(r.status, 303, await r.text());
  const state = new URL(r.headers.get("Location")).searchParams.get("state");
  const cb = await get(`/callback?code=good&state=${state}`);
  const html = await cb.text();
  return { state, status: cb.status, html, key: /"([0-9a-f]{64})"/.exec(html)?.[1] };
}
async function importAll(key) {
  for (let i = 0; i < 20; i++) { const r = await json("/import", "POST", { key }); assert.equal(r.status, 200); if (!r.more) return r; }
  assert.fail("import never ends");
}

before(async () => { calls = []; mf = new Miniflare(options(pkcs8)); db = await mf.getD1Database("DB"); await json("/balances"); });
after(() => mf.dispose());
beforeEach(async () => {
  calls = []; bank = defaultBank; transactionsError = null;
  sessionAccounts = [{ uid: U1, identification_hash: "hash1", currency: "EUR", product: "Current", account_id: { iban: "NL00REVO0123456789" } }];
  balances = [{ balance_type: "CLBD", balance_amount: { amount: "1.00", currency: "EUR" } }, { balance_type: "ITAV", balance_amount: { amount: "1234.56", currency: "EUR" } }];
  pages = { "": { transactions: [tx("a", "12.30", ago(3)), tx("b", "0.07", ago(2))] } };
  await db.batch(["connections", "accounts", "balances", "transactions", "categories", "manual", "auth_states"].map(t => db.prepare("DELETE FROM " + t)));
});

test("everything needs the token, and only the app's website may call from a browser", async () => {
  for (const [m, p] of [["GET", "/transactions?since=2026-01-01"], ["GET", "/balances"], ["GET", "/manual?since=2026-01-01"], ["POST", "/manual"], ["POST", "/sync"], ["PUT", `/transactions/${"a".repeat(32)}/category`], ["DELETE", "/manual/x"]])
    for (const Authorization of ["", "Bearer wrong"]) assert.equal((await get(p, { method: m, headers: { Authorization } })).status, 401, p);
  assert.equal((await form({ token: "wrong", action: "authorise" })).status, 401);
  assert.equal((await json("/import", "POST", { key: null })).status, 401);
  assert.equal(calls.length, 0);
  const pre = o => get("/balances", { method: "OPTIONS", headers: { Origin: o } });
  assert.equal((await pre(APP)).headers.get("Access-Control-Allow-Origin"), APP);
  assert.equal((await pre("https://evil.example")).headers.get("Access-Control-Allow-Origin"), null);
});

test("authorising a bank imports several pages, only with read calls", async () => {
  pages = {
    "": { transactions: [tx("a", "12.30", ago(400))], continuation_key: "p2" }, p2: { transactions: [], continuation_key: "p3" },
    p3: { transactions: [tx("b", "5", ago(300))], continuation_key: "p4" }, p4: { transactions: [tx("c", "2000.00", ago(1), { credit_debit_indicator: "CRDT", debtor: { name: "Employer" }, remittance_information: [] })] }
  };
  const c = await connectBank();
  assert.equal(c.status, 200);
  assert.deepEqual(calls.find(x => x.at === "POST /auth").body.access.balances, true);
  assert.equal((await importAll(c.key)).transactions, 3);
  const t = await list();
  assert.deepEqual(t.map(x => x.amount), [-12.3, -5, 2000]);
  assert.equal(t[2].description, "Employer");
  assert.equal(calls.find(x => x.at.endsWith("/transactions")).query.get("strategy"), "longest");
  assert.ok(calls.filter(x => x.at.includes("/accounts/")).every(x => x.headers.get("Psu-Ip-Address") === "203.0.113.7"));
  assert.ok(calls.every(x => /^(GET|POST) \/(application|aspsps|auth|sessions|accounts\/[^/]+\/(balances|transactions))$/.test(x.at)));
  const b = await json("/balances");
  assert.equal(b.accounts[0].balance, 1234.56);
  assert.equal(b.accounts[0].iban_last4, "6789");
  assert.deepEqual([b.permissions[0].bank, b.permissions[0].days_left, b.permissions[0].status], ["Revolut", 100, "ok"]);
  assert.equal((await get(`/callback?code=good&state=${c.state}`)).status, 400, "a link works only once");
});

test("cron: every 6 hours, as background, without duplicates", async () => {
  await importAll((await connectBank()).key);
  calls = []; await cron();
  assert.equal(calls.length, 0, "too early");
  const { next_sync_at } = await db.prepare("SELECT next_sync_at FROM accounts").first();
  assert.ok(Math.abs(next_sync_at - Date.now() - 6 * 3600e3) < 15 * 60e3);
  await makeDue(); await cron();
  assert.equal(calls.length, 2);
  assert.ok(calls.every(x => ![...x.headers.keys()].some(k => k.startsWith("psu-"))));
  assert.equal(calls[1].query.get("date_from"), ago(14));
  assert.equal((await list()).length, 2);
});

test("identical purchases without reference are all kept, once each", async () => {
  pages = { "": { transactions: [tx(null, "3.50", ago(1)), tx(null, "3.50", ago(1))] } };
  await importAll((await connectBank()).key);
  await makeDue(); await cron();
  assert.equal((await list()).length, 2);
});

test("a category survives syncs, booking and a changed reference", async () => {
  pages = { "": { transactions: [tx(null, "9.99", ago(1), { status: "PDNG", booking_date: null, transaction_date: ago(1) }), tx("old", "20.00", ago(2)), tx("keep", "7.00", ago(2))] } };
  await importAll((await connectBank()).key);
  let t = await list();
  const pend = t.find(x => x.amount === -9.99), old = t.find(x => x.amount === -20);
  assert.equal(pend.status, "pending");
  for (const x of [pend, old]) assert.equal((await json(`/transactions/${x.id}/category`, "PUT", { category: "Food" })).category, "Food");
  pages = { "": { transactions: [tx("n1", "9.99", ago(0)), tx("new", "20.00", ago(2))] } };
  await makeDue(); await cron();
  t = await list();
  assert.deepEqual(t.map(x => [x.amount, x.status, x.category]).sort((a, b) => a[0] - b[0]), [[-20, "booked", "Food"], [-9.99, "booked", "Food"], [-7, "booked", null]]);
  assert.equal((await json(`/transactions/${t[0].id}/category`, "PUT", { category: null })).status, 200);
  assert.equal((await json(`/transactions/${"0".repeat(32)}/category`, "PUT", { category: "Food" })).status, 404);
  assert.equal((await json(`/transactions/${t[0].id}/category`, "PUT", { category: 5 })).status, 400);
});

test("renewing the permission does not duplicate anything", async () => {
  await importAll((await connectBank()).key);
  await db.prepare("UPDATE connections SET valid_until = ?").bind(Date.now() - 1).run();
  assert.equal((await json("/balances")).permissions[0].status, "expired");
  calls = []; await makeDue(); await cron();
  assert.equal(calls.length, 0, "an expired bank is not asked");
  sessionAccounts[0].uid = U2;
  await importAll((await connectBank()).key);
  const b = await json("/balances");
  assert.equal(b.accounts.length, 1);
  assert.deepEqual(b.permissions.map(p => p.status), ["ok"]);
  assert.equal((await list()).length, 2);
});

test("pockets with the same IBAN stay separate accounts", async () => {
  const a = sessionAccounts[0];
  sessionAccounts = [a, { ...a, uid: U2, currency: "USD" }];
  await importAll((await connectBank()).key);
  assert.equal((await json("/balances")).accounts.length, 2);
  assert.equal((await list()).length, 4);
});

test("rate limit waits 6 hours; the refresh button still works; expiry is reported", async () => {
  await importAll((await connectBank()).key);
  transactionsError = ["ASPSP_RATE_LIMIT_EXCEEDED", 429];
  await makeDue(); await cron();
  let a = await db.prepare("SELECT * FROM accounts").first();
  assert.equal(a.last_error, "ASPSP_RATE_LIMIT_EXCEEDED");
  assert.ok(a.next_sync_at - Date.now() > 5 * 3600e3);
  transactionsError = null; calls = [];
  assert.equal((await json("/sync", "POST")).updated, 0, "2 minutes between refreshes");
  await db.prepare("UPDATE accounts SET last_attempt_at = 0").run();
  const r = await json("/sync", "POST");
  assert.deepEqual([r.updated, r.more, r.errors.length], [1, false, 0]);
  assert.equal(calls[0].headers.get("Psu-Ip-Address"), "203.0.113.7");
  transactionsError = ["EXPIRED_SESSION", 401];
  await makeDue(); await cron();
  assert.equal((await json("/balances")).permissions[0].status, "expired");
});

test("a broken bookmark during the import recovers by itself", async () => {
  pages = { "": { transactions: [tx("a", "1.00", ago(3))], continuation_key: "x" }, x: { transactions: [], continuation_key: "y" }, y: { transactions: [], continuation_key: "z" } };
  const { key } = await connectBank();
  bank = (at, url, rq) => url.searchParams.get("continuation_key") === "z" ? fail("WRONG_CONTINUATION_KEY", 400) : defaultBank(at, url, rq);
  for (let i = 0; i < 3; i++) await json("/import", "POST", { key });
  pages = { "": { transactions: [tx("a", "1.00", ago(3)), tx("b", "2.00", ago(1))] } };
  await makeDue(); await cron();
  assert.equal((await list()).length, 2);
  assert.equal((await json("/balances")).accounts[0].history_complete, true);
});

test("hand-written expenses: no duplicates, edits, matches and deletion", async () => {
  await importAll((await connectBank()).key);
  const e = { id: "m1", date: ago(4), amt: 12.3, desc: "AH", card: "Revolut", cat: "Food", ppl: 1.9 };
  assert.equal((await json("/manual", "POST", { entries: [e, { ...e, id: "m2" }, { ...e, id: "m3", card: "Cash" }] })).saved, 3);
  await json("/manual", "POST", { entries: [{ ...e, desc: "Albert" }] });
  const { manual } = await json("/manual?since=2020-01-01"), bankTx = (await list()).find(t => t.amount === -12.3);
  assert.deepEqual(manual.map(m => [m.id, m.possible_duplicate_of]), [["m1", bankTx.id], ["m2", null], ["m3", null]]);
  assert.deepEqual([manual[0].desc, manual[0].ppl], ["Albert", 1.9]);
  assert.equal((await json("/manual/m3", "DELETE")).deleted, 1);
  const bad = await json("/manual", "POST", { entries: [{ ...e, id: "m9" }, { ...e, id: "m8", date: "2026-02-31" }] });
  assert.equal(bad.status, 400);
  assert.equal((await json("/manual?since=2020-01-01")).manual.length, 2, "all or nothing");
});

test("long lists arrive in parts", async () => {
  pages = { "": { transactions: Array.from({ length: 25 }, (_, i) => tx("r" + i, "1.00", ago(i % 3))) } };
  await importAll((await connectBank()).key);
  const ids = new Set(); let next = "", n = 0;
  do { const r = await json(`/transactions?since=${ago(5)}&limit=10${next && "&after=" + next}`); r.transactions.forEach(t => ids.add(t.id)); next = r.next; n++; } while (next);
  assert.deepEqual([ids.size, n], [25, 3]);
  assert.equal((await json("/transactions?since=yesterday")).status, 400);
});

test("no linked account, cancelled permission and setup check give clear messages", async () => {
  sessionAccounts = [];
  assert.match((await connectBank()).html, /ninguna de esas cuentas/);
  const r = await form({ action: "check" }), html = await r.text();
  assert.equal((html.match(/✓/g) || []).length, 4);
  assert.match(await (await get("/setup")).text(), /ya están guardados/);
});

test("the key also works in the old format and with the line breaks lost", async () => {
  for (const pem of [pkcs1, pkcs8.replace(/\n/g, " "), pkcs8.replace(/\n/g, "\\n")]) {
    const other = new Miniflare(options(pem));
    const r = await other.dispatchFetch(ME + "/connect", { method: "POST", body: new URLSearchParams({ token: TOKEN, action: "check" }).toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    assert.match(await r.text(), /✓ Las claves funcionan/);
    await other.dispose();
  }
});
