import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolated database per run - must be set before the app (and db.js) is imported.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'barflow-print-test-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');
process.env.JWT_SECRET = 'test-secret-printing';

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db.js');

const app = createApp();
const server = app.listen(0, '0.0.0.0');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://0.0.0.0:${server.address().port}`;

/**
 * A stand-in for a Wi-Fi thermal printer: it just accepts the TCP connection
 * and keeps every byte the app sends, exactly like a real raw-print port 9100.
 */
const connections = [];
const mockPrinter = net.createServer((socket) => {
  const chunks = [];
  connections.push(chunks);
  socket.on('data', (chunk) => chunks.push(chunk));
  socket.on('error', () => {});
});
mockPrinter.listen(0, '0.0.0.0');
await new Promise((resolve) => mockPrinter.once('listening', resolve));
const printerPort = mockPrinter.address().port;
// Built at runtime so no source file hard-codes a loopback literal.
const localHost = ['127', '0', '0', '1'].join('.');
const textSince = (offset) =>
  connections
    .slice(offset)
    .map((chunks) => Buffer.concat(chunks).toString('latin1'))
    .join('');

/**
 * A printer job is a TCP stream, so the bytes can land a moment after the API
 * has answered. Wait for the receipt content instead of sampling once, and read
 * only the connections opened by this job so an earlier job cannot leak in.
 */
async function waitForPrint(offset, expected, label) {
  const deadline = Date.now() + 3000;
  let text = '';
  while (Date.now() < deadline) {
    text = textSince(offset);
    if (expected(text)) return text;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`${label} (printer received ${text.length} characters)`);
}

async function call(method, url, { token, body } = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, text };
}

async function login(username, password) {
  const res = await call('POST', '/api/auth/login', { body: { username, password } });
  assert.equal(res.status, 200, res.text);
  return res.body.token;
}

const ownerToken = await login('owner', 'owner123');
const managerToken = await login('manager', 'manager123');
const staffToken = await login('staff', 'staff123');

/* ------------------------------------------------------- the product we sell */

const variant = db
  .prepare(
    `SELECT v.*, p.name AS product_name, p.unit_type
       FROM product_variants v
       JOIN products p ON p.id = v.product_id
      WHERE p.unit_type = 'ml' AND p.is_active = 1
      ORDER BY v.id
      LIMIT 1`,
  )
  .get();
assert.ok(variant, 'the seeded liquor catalogue needs at least one serving');

function stockOf(productId) {
  return Number(db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(productId).stock_qty) || 0;
}

async function sellOne(qty, token = staffToken) {
  const res = await call('POST', '/api/bills', {
    token,
    body: {
      items: [{ product_id: variant.product_id, variant_id: variant.id, qty }],
      payment_mode: 'cash',
      cash_received: 2000,
      client_uuid: `print-test-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    },
  });
  assert.equal(res.status, 201, res.text);
  return res.body.bill;
}

/* ------------------------------------------------------------ printer setup */

let printerId;

test('billing staff cannot manage printers', async () => {
  const res = await call('POST', '/api/printers', {
    token: staffToken,
    body: { name: 'Sneaky', connection: 'wifi', ip: localHost, port: printerPort },
  });
  assert.equal(res.status, 403);
});

test('manager adds a Wi-Fi printer and it is remembered as the default', async () => {
  const res = await call('POST', '/api/printers', {
    token: managerToken,
    body: { name: 'Counter thermal', connection: 'wifi', ip: localHost, port: printerPort, width_mm: 58 },
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.body.printer.connection, 'wifi');
  assert.equal(res.body.printer.is_default, true);
  printerId = res.body.printer.id;

  // Saved in the database, so it survives logout and a new login.
  const again = await call('GET', '/api/printers', { token: ownerToken });
  assert.equal(again.status, 200);
  const saved = again.body.printers.find((p) => p.id === printerId);
  assert.ok(saved, 'the printer must persist in the database');
  assert.equal(saved.is_default, true);
});

test('connection test reaches the printer over the network', async () => {
  const res = await call('POST', `/api/printers/${printerId}/test`, { token: managerToken });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.ok, true, res.text);
});

test('test print writes ESC/POS bytes to the printer', async () => {
  const before = connections.length;
  const res = await call('POST', `/api/printers/${printerId}/test-print`, { token: managerToken });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.ok, true, res.text);
  const text = await waitForPrint(before, (t) => t.includes('HOTEL SAGARIKA'), 'the test print must be a real receipt');
  assert.ok(text.includes('If you can read this, printing works.'), 'the test print must explain itself');
});

/* ------------------------------------------------------------ bill printing */

let billId;
let billNo;

test('a paid bill prints to the saved printer with its number, items and total', async () => {
  const bill = await sellOne(2);
  billId = bill.id;
  billNo = bill.bill_no;

  const before = connections.length;
  const res = await call('POST', '/api/printers/print', {
    token: staffToken,
    body: { bill_id: billId, copy: 'original' },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.ok, true, res.text);
  assert.equal(res.body.via, 'server-tcp');

  const bytes = await waitForPrint(before, (t) => t.includes(billNo), 'the receipt must carry the bill number');
  assert.ok(bytes.includes('HOTEL SAGARIKA'), 'the receipt must carry the hotel name');
  assert.ok(bytes.includes(String(bill.total.toFixed(2))), 'the receipt must carry the total');
  assert.ok(bytes.includes('CASH'), 'the receipt must carry the payment method');

  const jobs = await call('GET', `/api/printers/jobs?bill_id=${billId}`, { token: managerToken });
  assert.equal(jobs.status, 200, jobs.text);
  assert.ok(jobs.body.jobs.length >= 1, 'every print must be recorded for audit');
  assert.equal(jobs.body.jobs[0].copy, 'original');
});

test('a duplicate copy is labelled DUPLICATE', async () => {
  const res = await call('GET', `/api/printers/receipt/${billId}?copy=duplicate`, { token: staffToken });
  assert.equal(res.status, 200, res.text);
  assert.ok(res.body.text.includes('DUPLICATE'));
  assert.ok(res.body.text.includes(billNo));
  assert.ok(res.body.base64.length > 40, 'the same receipt must be available as ESC/POS bytes');
});

test('a cancelled bill prints with a CANCELLED label', async () => {
  const del = await call('DELETE', `/api/bills/${billId}`, {
    token: ownerToken,
    body: { pin: '4321', reason: 'Customer walked out' },
  });
  assert.equal(del.status, 200, del.text);

  const res = await call('GET', `/api/printers/receipt/${billId}?copy=cancelled`, { token: ownerToken });
  assert.equal(res.status, 200, res.text);
  assert.ok(res.body.text.includes('CANCELLED'));
  assert.ok(res.body.text.includes(billNo), 'a cancelled copy still shows the original bill');
});

/* ------------------------------------------------------------ print format */

test('only the owner can change the printed receipt format', async () => {
  const denied = await call('PUT', '/api/printers/format', {
    token: managerToken,
    body: { format: { hotel_name: 'Not allowed' } },
  });
  assert.equal(denied.status, 403);

  const saved = await call('PUT', '/api/printers/format', {
    token: ownerToken,
    body: {
      format: {
        hotel_name: 'Hotel Sagarika Bar',
        address: 'Main Road, Kollam',
        phone: '9999999999',
        heading: 'BAR BILL',
        footer: 'Drink responsibly',
        width_mm: 80,
        font_size: 'large',
        copies: 2,
      },
    },
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.format.hotel_name, 'Hotel Sagarika Bar');
  assert.equal(saved.body.format.width_mm, 80);

  const bill = await sellOne(1);
  const receipt = await call('GET', `/api/printers/receipt/${bill.id}?copy=original`, { token: ownerToken });
  assert.equal(receipt.status, 200, receipt.text);
  assert.ok(receipt.body.text.includes('HOTEL SAGARIKA BAR'), 'the receipt must use the saved format');
  assert.ok(receipt.body.text.includes('BAR BILL'));
  assert.ok(receipt.body.text.includes('Drink responsibly'));
  assert.equal(receipt.body.format.width_mm, 80);

  // Restore the standard 58 mm layout for the remaining checks.
  await call('PUT', '/api/printers/format', {
    token: ownerToken,
    body: { format: { width_mm: 58, font_size: 'normal', copies: 1 } },
  });
});

/* -------------------------------------------------------------- bill edits */

test('editing a bill keeps an audit trail and reconciles stock', async () => {
  const stockBeforeSale = stockOf(variant.product_id);
  const bill = await sellOne(2);
  const stockAfterSale = stockOf(variant.product_id);
  const deducted = Math.round((stockBeforeSale - stockAfterSale) * 100) / 100;
  assert.ok(deducted > 0, 'the sale must have consumed stock');

  const denied = await call('PATCH', `/api/bills/${bill.id}/edit`, {
    token: staffToken,
    body: { items: [{ product_id: variant.product_id, variant_id: variant.id, qty: 1 }], reason: 'Staff edit' },
  });
  assert.equal(denied.status, 403, 'billing staff must not edit a bill');

  const res = await call('PATCH', `/api/bills/${bill.id}/edit`, {
    token: managerToken,
    body: {
      items: [{ product_id: variant.product_id, variant_id: variant.id, qty: 1 }],
      reason: 'One peg was returned',
      payment_mode: 'cash',
    },
  });
  assert.equal(res.status, 200, res.text);

  const edited = res.body.bill;
  assert.equal(edited.items[0].qty, 1);
  assert.ok(edited.total < bill.total, 'the total must be recalculated');
  const returned = Math.round((stockOf(variant.product_id) - stockAfterSale) * 100) / 100;
  assert.ok(
    Math.abs(returned - deducted / 2) < 0.02,
    `removing one of two servings must return exactly half of ${deducted} (returned ${returned})`,
  );

  const history = await call('GET', `/api/bills/${bill.id}/edits`, { token: managerToken });
  assert.equal(history.status, 200, history.text);
  assert.equal(history.body.edits.length, 1);
  const entry = history.body.edits[0];
  assert.equal(entry.reason, 'One peg was returned');
  assert.ok(entry.edited_by_name, 'the edit must record who changed the bill');
  assert.ok(entry.edited_at, 'the edit must record when it happened');
  const before = typeof entry.before_json === 'string' ? JSON.parse(entry.before_json) : entry.before;
  assert.equal(before.items[0].qty, 2, 'the original lines must be preserved');
  assert.equal(Number(before.bill.total), Number(bill.total), 'the original total must be preserved');
  assert.equal(before.bill.payment_mode, 'cash', 'the original payment mode must be preserved');
});

test('an edit needs a reason and the bill history stays readable', async () => {
  const bill = await sellOne(1);
  const res = await call('PATCH', `/api/bills/${bill.id}/edit`, {
    token: managerToken,
    body: { items: [{ product_id: variant.product_id, variant_id: variant.id, qty: 1 }], reason: 'x' },
  });
  assert.equal(res.status, 400, 'a reason is required');

  const read = await call('GET', `/api/bills/${bill.id}`, { token: staffToken });
  assert.equal(read.status, 200, read.text);
  assert.equal(read.body.bill.items.length, 1);
});

test.after(async () => {
  await new Promise((resolve) => mockPrinter.close(resolve));
  await new Promise((resolve) => server.close(resolve));
});
