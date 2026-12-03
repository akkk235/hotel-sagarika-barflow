/**
 * Printer connectivity for BarFlow.
 *
 * Two transports, deliberately different:
 *   - Wi-Fi / network printers: the server opens a raw TCP socket (usually port
 *     9100) and writes ESC/POS bytes. This is the reliable path for a shop LAN.
 *   - Bluetooth printers: Web Bluetooth only exists in the browser, so the
 *     server hands the same ESC/POS bytes to the client as base64 and the
 *     browser writes them over GATT.
 *
 * Both transports build the receipt with shared/escpos.js, so a bill looks
 * identical whichever printer it comes out of.
 */
import net from 'node:net';
import { db, getSetting, setSetting, audit } from './db.js';
import { HttpError, nowISO } from './util.js';
import { normalizeFormat, buildReceipt, toEscPos, receiptText } from '../shared/escpos.js';
import { billWithItems } from './billing.js';
import { ensurePrintSchema } from './print-schema.js';

ensurePrintSchema();

export const CONNECTIONS = ['bluetooth', 'wifi'];

const row = (r) =>
  r && {
    ...r,
    is_default: Boolean(r.is_default),
    is_active: Boolean(r.is_active),
  };

/* ------------------------------------------------------------------ format */

/** Receipt format: stored override, falling back to the hotel profile settings. */
export function getReceiptFormat() {
  let stored = {};
  const raw = getSetting('receipt_format');
  if (raw) {
    try {
      stored = JSON.parse(raw) || {};
    } catch {
      stored = {};
    }
  }
  const base = {
    hotel_name: getSetting('hotel_name') || 'HOTEL SAGARIKA',
    address: getSetting('hotel_address') || '',
    phone: getSetting('hotel_phone') || '',
    footer: getSetting('invoice_footer') || 'Thank you, visit again!',
  };
  return normalizeFormat(stored, base);
}

export function saveReceiptFormat(patch, user) {
  if (!patch || typeof patch !== 'object') throw new HttpError(400, 'Nothing to save');
  const current = getReceiptFormat();
  const next = normalizeFormat(
    { ...current, ...patch, show: { ...current.show, ...(patch.show || {}) } },
    {},
  );
  setSetting('receipt_format', JSON.stringify(next));
  audit(user, 'settings.receipt_format', 'setting', null, 'Receipt print format updated');
  return next;
}

/* ----------------------------------------------------------------- printers */

export function listPrinters() {
  return db
    .prepare('SELECT * FROM printers ORDER BY is_default DESC, is_active DESC, name COLLATE NOCASE')
    .all()
    .map(row);
}

export function getPrinter(id) {
  return row(db.prepare('SELECT * FROM printers WHERE id = ?').get(Number(id)));
}

export function defaultPrinter() {
  const active = db.prepare('SELECT * FROM printers WHERE is_active = 1').all().map(row);
  if (!active.length) return null;
  return active.find((p) => p.is_default) || active[0];
}

function validatePrinter(input, existing = {}) {
  const name = String(input.name ?? existing.name ?? '').trim();
  if (!name) throw new HttpError(400, 'Printer name is required');
  if (name.length > 60) throw new HttpError(400, 'Printer name is too long');

  const connection = String(input.connection ?? existing.connection ?? '').trim();
  if (!CONNECTIONS.includes(connection)) {
    throw new HttpError(400, 'Choose Bluetooth or Wi-Fi for the printer connection');
  }

  const width = Number(input.width_mm ?? existing.width_mm ?? 58) === 80 ? 80 : 58;

  let ip = null;
  let port = 9100;
  if (connection === 'wifi') {
    ip = String(input.ip ?? existing.ip ?? '').trim();
    if (!ip) throw new HttpError(400, 'Wi-Fi printers need an IP address');
    if (!/^[A-Za-z0-9.-]{3,64}$/.test(ip)) throw new HttpError(400, 'Enter a valid IP address or host name');
    const portRaw = Number(input.port ?? existing.port ?? 9100);
    if (!Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65535) {
      throw new HttpError(400, 'Port must be between 1 and 65535');
    }
    port = portRaw;
  }

  const deviceId = input.device_id !== undefined ? String(input.device_id || '').trim() || null : existing.device_id ?? null;
  const deviceName =
    input.device_name !== undefined ? String(input.device_name || '').trim() || null : existing.device_name ?? null;

  return { name, connection, ip, port, device_id: deviceId, device_name: deviceName, width_mm: width };
}

export const createPrinter = db.transaction((input, user) => {
  const data = validatePrinter(input);
  const now = nowISO();
  const count = db.prepare('SELECT COUNT(*) AS c FROM printers').get().c;
  const wantsDefault = input.is_default === true || count === 0;
  if (wantsDefault) db.prepare('UPDATE printers SET is_default = 0').run();
  const info = db
    .prepare(
      `INSERT INTO printers
        (name, connection, ip, port, device_id, device_name, width_mm, paper_width, is_default, is_active,
         last_status, last_message, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'unknown', NULL, ?, ?, ?)`,
    )
    .run(
      data.name,
      data.connection,
      data.ip,
      data.port,
      data.device_id,
      data.device_name,
      data.width_mm,
      data.width_mm,
      wantsDefault ? 1 : 0,
      user?.id ?? null,
      now,
      now,
    );
  audit(user, 'printer.create', 'printer', info.lastInsertRowid, `Added ${data.connection} printer ${data.name}`);
  return getPrinter(info.lastInsertRowid);
});

export const updatePrinter = db.transaction((id, input, user) => {
  const existing = getPrinter(id);
  if (!existing) throw new HttpError(404, 'Printer not found');
  const data = validatePrinter({ ...existing, ...input }, existing);
  const now = nowISO();
  const active = input.is_active === undefined ? existing.is_active : Boolean(input.is_active);
  db.prepare(
    `UPDATE printers SET name = ?, connection = ?, ip = ?, port = ?, device_id = ?, device_name = ?,
       width_mm = ?, paper_width = ?, is_active = ?, updated_at = ? WHERE id = ?`,
  ).run(
    data.name,
    data.connection,
    data.ip,
    data.port,
    data.device_id,
    data.device_name,
    data.width_mm,
    data.width_mm,
    active ? 1 : 0,
    now,
    existing.id,
  );
  audit(user, 'printer.update', 'printer', existing.id, `Updated printer ${data.name}`);
  return getPrinter(existing.id);
});

export const deletePrinter = db.transaction((id, user) => {
  const existing = getPrinter(id);
  if (!existing) throw new HttpError(404, 'Printer not found');
  db.prepare('DELETE FROM printers WHERE id = ?').run(existing.id);
  if (existing.is_default) {
    const next = db.prepare('SELECT id FROM printers WHERE is_active = 1 ORDER BY id LIMIT 1').get();
    if (next) db.prepare('UPDATE printers SET is_default = 1 WHERE id = ?').run(next.id);
  }
  audit(user, 'printer.delete', 'printer', existing.id, `Removed printer ${existing.name}`);
  return { removed: existing.id };
});

export const setDefaultPrinter = db.transaction((id, user) => {
  const existing = getPrinter(id);
  if (!existing) throw new HttpError(404, 'Printer not found');
  db.prepare('UPDATE printers SET is_default = 0').run();
  db.prepare('UPDATE printers SET is_default = 1, is_active = 1, updated_at = ? WHERE id = ?').run(nowISO(), existing.id);
  audit(user, 'printer.default', 'printer', existing.id, `${existing.name} set as default printer`);
  return getPrinter(existing.id);
});

export function markPrinterStatus(id, status, message) {
  const allowed = ['unknown', 'connected', 'error', 'offline', 'needs_pairing'];
  const value = allowed.includes(status) ? status : 'unknown';
  db.prepare('UPDATE printers SET last_status = ?, last_message = ?, last_checked_at = ?, updated_at = ? WHERE id = ?').run(
    value,
    message ? String(message).slice(0, 300) : null,
    nowISO(),
    nowISO(),
    Number(id),
  );
  return getPrinter(id);
}

/* ---------------------------------------------------------------- transports */

function friendlyNetworkError(error, printer) {
  const code = error?.code;
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'EACCES') {
    return `The server could not reach ${printer.ip}:${printer.port}. A cloud-hosted app cannot see your shop's local network — run BarFlow on a device on the same Wi-Fi, or use a Bluetooth printer.`;
  }
  if (code === 'ECONNREFUSED') {
    return `${printer.ip}:${printer.port} refused the connection. Check the printer's raw-print port (usually 9100) and that raw printing is enabled.`;
  }
  if (code === 'ETIMEDOUT' || code === 'EHOSTDOWN') {
    return `${printer.ip} did not respond. Confirm the printer is powered on and on the same network.`;
  }
  if (code === 'ENOTFOUND') return `Unknown printer address ${printer.ip}.`;
  return error?.message || 'The printer connection failed';
}

/** Write raw bytes to a network printer over TCP. */
export function sendToNetworkPrinter(printer, buffer, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    if (!printer?.ip) {
      reject(new HttpError(400, 'This printer has no IP address configured'));
      return;
    }
    const socket = new net.Socket();
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('error', (error) => finish(new HttpError(502, friendlyNetworkError(error, printer))));
    socket.once('timeout', () =>
      finish(new HttpError(504, `${printer.ip}:${printer.port} did not respond within ${Math.round(timeoutMs / 1000)} seconds`)),
    );
    // Resolve only once the writable side has flushed and sent FIN. Destroying
    // the socket straight after the write callback can reset the connection and
    // hand the printer a truncated receipt.
    socket.once('finish', () => finish(null, { ok: true, bytes: buffer.length }));
    socket.connect(Number(printer.port) || 9100, printer.ip, () => {
      socket.setNoDelay(true);
      socket.end(buffer, (error) => {
        if (error) finish(new HttpError(502, friendlyNetworkError(error, printer)));
      });
    });
  });
}

/* ------------------------------------------------------------------ receipts */

export function receiptPayload(billId, { copy } = {}) {
  const bill = billWithItems(Number(billId));
  if (!bill) throw new HttpError(404, 'Bill not found');
  const cancelled = bill.status === 'void' || Boolean(bill.deleted_at);
  const copyType = cancelled ? 'cancelled' : copy === 'duplicate' ? 'duplicate' : 'original';
  const format = getReceiptFormat();
  const receipt = buildReceipt(bill, format, { copy: copyType, cancelled });
  const bytes = toEscPos(receipt);
  return {
    bill,
    format,
    copy: copyType,
    cancelled,
    text: receiptText(receipt),
    bytes: bytes.length,
    base64: Buffer.from(bytes).toString('base64'),
  };
}

export function recordJob({ bill, printer, copy, status, message, bytes, via, user }) {
  const now = nowISO();
  const info = db
    .prepare(
      `INSERT INTO print_jobs
        (bill_id, bill_no, printer_id, printer_name, connection, copy_type, status, message, bytes, via,
         requested_by, requested_by_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      bill?.id ?? null,
      bill?.bill_no ?? null,
      printer?.id ?? null,
      printer?.name ?? null,
      printer?.connection ?? null,
      copy || 'original',
      status,
      message ? String(message).slice(0, 500) : null,
      Number(bytes) || 0,
      via || null,
      user?.id ?? null,
      user?.name ?? null,
      now,
    );
  return Number(info.lastInsertRowid);
}

export function listJobs({ billId, limit = 25 } = {}) {
  const take = Math.min(200, Math.max(1, Number(limit) || 25));
  const rows = billId
    ? db.prepare('SELECT * FROM print_jobs WHERE bill_id = ? ORDER BY id DESC LIMIT ?').all(Number(billId), take)
    : db.prepare('SELECT * FROM print_jobs ORDER BY id DESC LIMIT ?').all(take);
  // `copy` is the friendly name used by the API and the print history screen.
  return rows.map((row) => ({ ...row, copy: row.copy_type || 'original' }));
}

/**
 * Send a saved bill to a printer. Wi-Fi prints happen here; Bluetooth returns
 * the bytes so the browser can write them to the paired device.
 */
export async function printBill({ billId, printerId, copy, user }) {
  const printer = printerId ? getPrinter(printerId) : defaultPrinter();
  if (!printer) {
    throw new HttpError(400, 'No printer configured yet. Open Settings → Printer settings to add one.');
  }
  if (!printer.is_active) throw new HttpError(400, `${printer.name} is disconnected. Reconnect it in Printer settings.`);

  const payload = receiptPayload(billId, { copy });
  const bytes = Buffer.from(payload.base64, 'base64');

  if (printer.connection === 'wifi') {
    try {
      const result = await sendToNetworkPrinter(printer, bytes);
      markPrinterStatus(printer.id, 'connected', 'Last print sent successfully');
      const jobId = recordJob({
        bill: payload.bill,
        printer,
        copy: payload.copy,
        status: 'sent',
        message: 'Sent over the network (raw ESC/POS)',
        bytes: result.bytes,
        via: 'server-tcp',
        user,
      });
      return {
        ok: true,
        via: 'server-tcp',
        printer,
        copy: payload.copy,
        cancelled: payload.cancelled,
        bytes: result.bytes,
        job_id: jobId,
        text: payload.text,
      };
    } catch (error) {
      markPrinterStatus(printer.id, 'error', error.message);
      recordJob({
        bill: payload.bill,
        printer,
        copy: payload.copy,
        status: 'failed',
        message: error.message,
        bytes: 0,
        via: 'server-tcp',
        user,
      });
      throw error;
    }
  }

  markPrinterStatus(printer.id, 'connected', 'Ready for Bluetooth printing from this device');
  return {
    ok: false,
    needs_client: true,
    via: 'web-bluetooth',
    printer,
    copy: payload.copy,
    cancelled: payload.cancelled,
    bytes: payload.bytes,
    base64: payload.base64,
    text: payload.text,
    message: 'Bluetooth printers are sent from this device’s browser over Web Bluetooth.',
  };
}

/** Connection test: TCP handshake for network printers, pairing hint for Bluetooth. */
export async function testPrinter(printer) {
  if (!printer) throw new HttpError(404, 'Printer not found');
  if (printer.connection === 'wifi') {
    const init = Uint8Array.from([0x1b, 0x40, 0x1b, 0x61, 0x00]);
    try {
      const result = await sendToNetworkPrinter(printer, Buffer.from(init), 5000);
      markPrinterStatus(printer.id, 'connected', 'Connection test succeeded');
      return { ok: true, message: `Connected to ${printer.ip}:${printer.port}`, bytes: result.bytes };
    } catch (error) {
      markPrinterStatus(printer.id, 'error', error.message);
      throw error;
    }
  }
  markPrinterStatus(printer.id, 'needs_pairing', 'Pairing happens in the browser on this device');
  return {
    ok: false,
    needs_client: true,
    message:
      'Bluetooth printers must be paired from the browser on this device. Use “Connect Bluetooth printer” — the result is saved here.',
  };
}

/** A short self-test receipt so staff can confirm paper, width and alignment. */
export function testReceipt() {
  const format = getReceiptFormat();
  const bill = {
    bill_no: 'TEST',
    created_at: nowISO(),
    table_label: 'TEST PRINT',
    cashier_name: 'BarFlow',
    payment_mode: 'cash',
    total: 0,
    items: [{ product_name: 'Printer test', variant_label: '', qty: 1, unit_price: 0, line_total: 0 }],
  };
  const receipt = buildReceipt(bill, format, { copy: 'original' });
  receipt.lines.push({ text: '-'.repeat(receipt.width), align: 'left', bold: false, size: 'md' });
  receipt.lines.push({ text: 'If you can read this, printing works.', align: 'center', bold: false, size: 'sm' });
  const bytes = toEscPos(receipt);
  return { receipt, text: receiptText(receipt), base64: Buffer.from(bytes).toString('base64'), bytes: bytes.length, format };
}

export async function testPrint(printer, user) {
  if (!printer) throw new HttpError(404, 'Printer not found');
  const test = testReceipt();
  if (printer.connection === 'wifi') {
    try {
      const result = await sendToNetworkPrinter(printer, Buffer.from(test.base64, 'base64'));
      markPrinterStatus(printer.id, 'connected', 'Test print sent');
      recordJob({ bill: null, printer, copy: 'test', status: 'sent', message: 'Test print', bytes: result.bytes, via: 'server-tcp', user });
      return { ok: true, via: 'server-tcp', message: `Test print sent to ${printer.name}`, bytes: result.bytes, text: test.text };
    } catch (error) {
      markPrinterStatus(printer.id, 'error', error.message);
      recordJob({ bill: null, printer, copy: 'test', status: 'failed', message: error.message, bytes: 0, via: 'server-tcp', user });
      throw error;
    }
  }
  return {
    ok: false,
    needs_client: true,
    via: 'web-bluetooth',
    printer,
    base64: test.base64,
    bytes: test.bytes,
    text: test.text,
    message: 'Send this test print from the browser to the paired Bluetooth printer.',
  };
}
