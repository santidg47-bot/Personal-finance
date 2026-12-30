// Created by the Worker itself, so nothing has to be run by hand.
const TABLES = [
  `CREATE TABLE IF NOT EXISTS connections (
    session_id TEXT PRIMARY KEY,
    bank TEXT NOT NULL,
    country TEXT NOT NULL,
    valid_until INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    psu_headers TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
  )`,
  // id is stable when a bank is authorised again; uid changes every time.
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    uid TEXT NOT NULL,
    session_id TEXT NOT NULL,
    bank TEXT NOT NULL,
    name TEXT,
    iban_last4 TEXT,
    currency TEXT NOT NULL,
    backfilled INTEGER NOT NULL DEFAULT 0,
    run_id TEXT,
    run_from TEXT,
    run_key TEXT,
    run_counts TEXT,
    next_sync_at INTEGER NOT NULL DEFAULT 0,
    last_attempt_at INTEGER NOT NULL DEFAULT 0,
    last_success_at INTEGER,
    lease_until INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS balances (
    account_id TEXT NOT NULL,
    type TEXT NOT NULL,
    amount INTEGER NOT NULL,
    currency TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, type, currency)
  )`,
  // amount is in cents: negative = money out.
  `CREATE TABLE IF NOT EXISTS transactions (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    entry_reference TEXT,
    date TEXT NOT NULL,
    amount INTEGER NOT NULL,
    currency TEXT NOT NULL,
    status TEXT NOT NULL,
    description TEXT NOT NULL,
    counterparty TEXT,
    mcc TEXT,
    first_run TEXT NOT NULL,
    seen_run TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS tx_date ON transactions (date, id)`,
  `CREATE INDEX IF NOT EXISTS tx_account ON transactions (account_id, date)`,
  // Separate from transactions, so that a sync can never overwrite a category.
  `CREATE TABLE IF NOT EXISTS categories (
    transaction_id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // data is the entry exactly as the app stores it (petrol, shares, etc.).
  `CREATE TABLE IF NOT EXISTS manual (
    id TEXT PRIMARY KEY,
    date TEXT NOT NULL,
    amount INTEGER NOT NULL,
    card TEXT NOT NULL,
    category TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS manual_date ON manual (date, id)`,
  `CREATE TABLE IF NOT EXISTS auth_states (
    state TEXT PRIMARY KEY,
    country TEXT NOT NULL,
    bank TEXT NOT NULL,
    psu_headers TEXT NOT NULL,
    valid_until INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    used_at INTEGER,
    import_key TEXT,
    session_id TEXT
  )`
];

let ready = null;

export function ensureSchema(db) {
  ready ??= db.batch(TABLES.map(t => db.prepare(t))).catch(e => { ready = null; throw e; });
  return ready;
}
