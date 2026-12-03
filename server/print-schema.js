/**
 * Additive schema for printer connectivity, print jobs and bill editing.
 *
 * Every statement is CREATE IF NOT EXISTS or a guarded ALTER, so an existing
 * BarFlow database keeps all bills, products, stock and users untouched.
 */
import { db } from './db.js';

function hasColumn(table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((c) => c.name === column);
}

export function ensurePrintSchema() {
  db.exec(`
    -- Saved receipt printers. Bluetooth printers keep the paired device id so a
    -- phone can reconnect to the same printer after logout; Wi-Fi printers keep
    -- the network address used for raw ESC/POS over TCP.
    CREATE TABLE IF NOT EXISTS printers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      connection TEXT NOT NULL CHECK (connection IN ('bluetooth','wifi')),
      ip TEXT,
      port INTEGER NOT NULL DEFAULT 9100,
      device_id TEXT,
      device_name TEXT,
      width_mm INTEGER NOT NULL DEFAULT 58,
      is_default INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      last_status TEXT NOT NULL DEFAULT 'unknown',
      last_message TEXT,
      last_checked_at TEXT,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- One row per print attempt (successful or failed) for both transports.
    CREATE TABLE IF NOT EXISTS print_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bill_id INTEGER,
      bill_no TEXT,
      printer_id INTEGER,
      printer_name TEXT,
      connection TEXT,
      copy_type TEXT NOT NULL DEFAULT 'original',
      status TEXT NOT NULL DEFAULT 'sent',
      message TEXT,
      bytes INTEGER NOT NULL DEFAULT 0,
      via TEXT,
      requested_by INTEGER REFERENCES users(id),
      requested_by_name TEXT,
      created_at TEXT NOT NULL
    );

    -- Permanent edit history: the original items/totals are stored as JSON and
    -- are never overwritten, so the financial trail survives later edits.
    CREATE TABLE IF NOT EXISTS bill_edits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bill_id INTEGER NOT NULL REFERENCES bills(id),
      bill_no TEXT NOT NULL,
      edited_by INTEGER REFERENCES users(id),
      edited_by_name TEXT,
      edited_at TEXT NOT NULL,
      reason TEXT,
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      total_before REAL NOT NULL DEFAULT 0,
      total_after REAL NOT NULL DEFAULT 0,
      stock_json TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_printers_default ON printers(is_default, is_active);
    CREATE INDEX IF NOT EXISTS idx_print_jobs_bill ON print_jobs(bill_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_print_jobs_created ON print_jobs(created_at);
    CREATE INDEX IF NOT EXISTS idx_bill_edits_bill ON bill_edits(bill_id, edited_at);
  `);

  // A superseded payment row stays on file; it simply stops counting as current.
  if (!hasColumn('payments', 'superseded_at')) {
    db.exec('ALTER TABLE payments ADD COLUMN superseded_at TEXT');
  }
  if (!hasColumn('printers', 'paper_width')) {
    // Kept for forward compatibility with older installs of this module.
    db.exec('ALTER TABLE printers ADD COLUMN paper_width INTEGER NOT NULL DEFAULT 58');
  }
}
