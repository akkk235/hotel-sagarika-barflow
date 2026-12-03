/**
 * Bill editing with a permanent audit trail.
 *
 * An edit never destroys history: the previous items, totals and payment split
 * are stored as JSON in bill_edits before anything changes, and the old payment
 * rows are marked superseded rather than deleted. Stock is reconciled by the
 * difference only, so a bill edited from 2 pegs to 1 peg returns exactly one
 * peg to the shelf and never double-deducts.
 */
import { db, audit, getSetting, roundBottles } from './db.js';
import { HttpError, money, nowISO } from './util.js';
import { resolveItems, computeTotals, billWithItems } from './billing.js';
import { ensurePrintSchema } from './print-schema.js';

ensurePrintSchema();

const EDITABLE_MODES = ['cash', 'upi', 'card', 'split'];

function columnsOf(table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
}

/** Update only columns this database actually has (older installs differ). */
function updateRow(table, id, values) {
  const allowed = columnsOf(table);
  const keys = Object.keys(values).filter((k) => allowed.has(k));
  if (!keys.length) return;
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...keys.map((k) => values[k]), id);
}

const keyOf = (line) => `${line.product_id}:${line.variant_id ?? 0}`;

/** Apply signed stock deltas: positive returns stock, negative takes more. */
function adjustStock(deltas, { billId, userId, at }) {
  const allowNegative = getSetting('allow_negative_stock', '1') === '1';
  const warnings = [];
  const updateBottle = db.prepare('UPDATE products SET stock_bottles = ?, stock_qty = ?, updated_at = ? WHERE id = ?');
  const updateUnit = db.prepare('UPDATE products SET stock_qty = ?, updated_at = ? WHERE id = ?');
  const ledger = db.prepare(
    `INSERT INTO stock_ledger (product_id, change_qty, balance_qty, movement, ref_type, ref_id, note, created_by, created_at)
     VALUES (?, ?, ?, 'adjustment', 'bill-edit', ?, ?, ?, ?)`,
  );
  const ledgerVariant = db.prepare(
    `INSERT INTO stock_ledger (product_id, variant_id, change_qty, balance_qty, movement, ref_type, ref_id, note, created_by, created_at)
     VALUES (?, ?, ?, ?, 'adjustment', 'bill-edit', ?, ?, ?, ?)`,
  );

  for (const item of deltas) {
    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id);
    if (!product) continue;
    const delta = Number(item.delta) || 0;
    if (!delta) continue;
    const variant = item.variant_id
      ? db.prepare('SELECT * FROM product_variants WHERE id = ?').get(item.variant_id)
      : null;
    const label = delta > 0 ? 'returned' : 'taken';

    // Beer and other per-bottle-size products.
    if (product.stock_mode === 'variant') {
      if (!variant) continue;
      const current = Number(variant.stock_qty) || 0;
      const next = Math.round((current + delta) * 10000) / 10000;
      if (next < 0 && !allowNegative) {
        throw new HttpError(400, `Not enough stock for ${product.name} ${variant.label} (${current} bottles left)`);
      }
      db.prepare('UPDATE product_variants SET stock_qty = ? WHERE id = ?').run(next, variant.id);
      const total = db.prepare('SELECT COALESCE(SUM(stock_qty), 0) AS t FROM product_variants WHERE product_id = ?').get(product.id).t;
      db.prepare('UPDATE products SET stock_qty = ?, updated_at = ? WHERE id = ?').run(
        Math.round((Number(total) || 0) * 10000) / 10000,
        at,
        product.id,
      );
      ledgerVariant.run(
        product.id,
        variant.id,
        delta,
        next,
        billId,
        `Bill edit: ${label} ${Math.abs(delta)} x ${variant.label}`,
        userId,
        at,
      );
      if (next <= 0) warnings.push(`${product.name} ${variant.label} is out of stock`);
      continue;
    }

    // Liquor: sealed 180 ml bottles, loose pours are a fraction of a bottle.
    if (product.unit_type === 'ml') {
      const size = Number(product.bottle_size_ml) || 180;
      const bottles = roundBottles(((Number(item.consume_qty) || 0) / size) * delta);
      const nextBottles = roundBottles(Number(product.stock_bottles) + bottles);
      if (nextBottles < 0 && !allowNegative) {
        throw new HttpError(400, `Not enough stock for ${product.name} (${product.stock_bottles} bottles left)`);
      }
      updateBottle.run(nextBottles, money(nextBottles * size), at, product.id);
      ledger.run(
        product.id,
        bottles,
        nextBottles,
        billId,
        `Bill edit: ${label} ${Math.abs(bottles)} bottles (${product.name})`,
        userId,
        at,
      );
      if (nextBottles <= 0) warnings.push(`${product.name} is out of stock`);
      continue;
    }

    const used = money((Number(item.consume_qty) || 0) * delta);
    const next = money(Number(product.stock_qty) + used);
    if (next < 0 && !allowNegative) {
      throw new HttpError(400, `Not enough stock for ${product.name} (${product.stock_qty} left)`);
    }
    updateUnit.run(next, at, product.id);
    ledger.run(product.id, used, next, billId, `Bill edit: ${label} ${Math.abs(used)} (${product.name})`, userId, at);
    if (next <= 0) warnings.push(`${product.name} is out of stock`);
  }
  return warnings;
}

function snapshot(bill, items, payments) {
  return {
    bill: {
      id: bill.id,
      bill_no: bill.bill_no,
      total: bill.total,
      subtotal: bill.subtotal,
      payment_mode: bill.payment_mode,
      cash_amount: bill.cash_amount,
      upi_amount: bill.upi_amount,
      card_amount: bill.card_amount,
      status: bill.status,
    },
    items: items.map((i) => ({
      product_id: i.product_id,
      variant_id: i.variant_id,
      product_name: i.product_name,
      variant_label: i.variant_label,
      ml: i.ml,
      qty: i.qty,
      unit_price: i.unit_price,
      line_total: i.line_total,
    })),
    payments: payments.map((p) => ({ mode: p.mode, amount: p.amount, reference: p.reference })),
  };
}

export const editBill = db.transaction((billId, user, payload = {}) => {
  const bill = db.prepare('SELECT * FROM bills WHERE id = ?').get(Number(billId));
  if (!bill) throw new HttpError(404, 'Bill not found');
  if (bill.deleted_at) throw new HttpError(400, 'A deleted bill cannot be edited');
  if (bill.status === 'void') throw new HttpError(400, 'A cancelled bill cannot be edited — create a new bill instead');

  const reason = String(payload.reason || '').trim();
  if (reason.length < 3) throw new HttpError(400, 'Give a reason (at least 3 characters) for the edit');
  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    throw new HttpError(400, 'A bill needs at least one item');
  }
  const mode = String(payload.payment_mode || bill.payment_mode || 'cash').toLowerCase();
  if (!EDITABLE_MODES.includes(mode)) throw new HttpError(400, 'Payment must be Cash, UPI, Card or Split');

  const beforeItems = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(bill.order_id);
  const beforePayments = db.prepare('SELECT * FROM payments WHERE bill_id = ? AND superseded_at IS NULL').all(bill.id);
  const before = snapshot(bill, beforeItems, beforePayments);

  const lines = resolveItems(payload.items);
  const totals = computeTotals({ lines });
  const at = nowISO();
  const userId = user?.id ?? null;

  // Stock: reconcile only the difference between the old and the new bill.
  const merged = new Map();
  for (const item of beforeItems) {
    merged.set(keyOf(item), {
      product_id: item.product_id,
      variant_id: item.variant_id,
      consume_qty: item.ml,
      oldQty: Number(item.qty) || 0,
      newQty: 0,
    });
  }
  for (const line of lines) {
    const key = keyOf(line);
    const entry = merged.get(key) || {
      product_id: line.product_id,
      variant_id: line.variant_id,
      consume_qty: line.consume_qty,
      oldQty: 0,
      newQty: 0,
    };
    entry.newQty += Number(line.qty) || 0;
    entry.consume_qty = line.consume_qty;
    merged.set(key, entry);
  }
  const deltas = [...merged.values()]
    .map((e) => ({
      product_id: e.product_id,
      variant_id: e.variant_id,
      consume_qty: e.consume_qty,
      delta: Math.round((e.oldQty - e.newQty) * 10000) / 10000,
    }))
    .filter((d) => d.delta !== 0);
  const warnings = adjustStock(deltas, { billId: bill.id, userId, at });

  // Rewrite the lines.
  db.prepare('DELETE FROM order_items WHERE order_id = ?').run(bill.order_id);
  const insertItem = db.prepare(
    `INSERT INTO order_items (order_id, product_id, variant_id, product_name, variant_label, ml, qty, unit_price, line_total, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const line of lines) {
    insertItem.run(
      bill.order_id,
      line.product_id,
      line.variant_id,
      line.product_name,
      line.variant_label,
      line.ml ?? 0,
      line.qty,
      line.unit_price,
      line.line_total,
      at,
    );
  }

  // Payments: supersede the old split, then post the new one.
  let cash = 0;
  let upi = 0;
  let card = 0;
  if (mode === 'split') {
    cash = money(payload.cash_amount ?? 0);
    upi = money(payload.upi_amount ?? 0);
    card = money(payload.card_amount ?? 0);
    if (Math.abs(money(cash + upi + card) - totals.total) > 0.01) {
      throw new HttpError(400, `Split amounts must add up to ₹${totals.total.toFixed(2)}`);
    }
  } else if (mode === 'cash') cash = totals.total;
  else if (mode === 'upi') upi = totals.total;
  else card = totals.total;

  const reference = mode === 'upi' || upi > 0 ? payload.upi_ref ?? bill.upi_ref ?? null : null;
  db.prepare('UPDATE payments SET superseded_at = ? WHERE bill_id = ? AND superseded_at IS NULL').run(at, bill.id);
  const insertPayment = db.prepare('INSERT INTO payments (bill_id, mode, amount, reference, created_at) VALUES (?, ?, ?, ?, ?)');
  if (mode === 'split') {
    if (cash) insertPayment.run(bill.id, 'cash', cash, null, at);
    if (upi) insertPayment.run(bill.id, 'upi', upi, reference, at);
    if (card) insertPayment.run(bill.id, 'card', card, null, at);
  } else {
    insertPayment.run(bill.id, mode, totals.total, reference, at);
  }

  const cashReceived = mode === 'cash' ? money(payload.cash_received ?? totals.total) : 0;
  const change = mode === 'cash' ? money(Math.max(0, cashReceived - totals.total)) : 0;

  updateRow('bills', bill.id, {
    subtotal: totals.subtotal,
    total: totals.total,
    payment_mode: mode,
    cash_amount: cash,
    upi_amount: upi,
    card_amount: card,
    cash_received: cashReceived,
    change_returned: change,
    upi_ref: reference,
    updated_at: at,
  });
  if (bill.order_id) {
    updateRow('orders', bill.order_id, { subtotal: totals.subtotal, total: totals.total, updated_at: at });
  }

  const afterItems = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(bill.order_id);
  const afterPayments = db.prepare('SELECT * FROM payments WHERE bill_id = ? AND superseded_at IS NULL').all(bill.id);
  const afterBill = db.prepare('SELECT * FROM bills WHERE id = ?').get(bill.id);
  const after = snapshot(afterBill, afterItems, afterPayments);

  const editInfo = db
    .prepare(
      `INSERT INTO bill_edits
        (bill_id, bill_no, edited_by, edited_by_name, edited_at, reason, before_json, after_json, total_before, total_after, stock_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      bill.id,
      bill.bill_no,
      userId,
      user?.name ?? null,
      at,
      reason,
      JSON.stringify(before),
      JSON.stringify(after),
      Number(bill.total) || 0,
      totals.total,
      JSON.stringify(deltas),
    );

  audit(
    user,
    'bill.edit',
    'bill',
    bill.id,
    `Bill ${bill.bill_no} edited (${money(before.bill.total)} → ${money(totals.total)}): ${reason}`,
  );

  return {
    bill: billWithItems(bill.id),
    warnings,
    edit: db.prepare('SELECT * FROM bill_edits WHERE id = ?').get(editInfo.lastInsertRowid),
  };
});

export function billEdits(billId) {
  return db
    .prepare('SELECT * FROM bill_edits WHERE bill_id = ? ORDER BY id DESC')
    .all(Number(billId))
    .map((row) => ({
      ...row,
      before: safeParse(row.before_json),
      after: safeParse(row.after_json),
      stock: safeParse(row.stock_json),
    }));
}

function safeParse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
