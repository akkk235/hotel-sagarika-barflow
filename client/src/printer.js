/**
 * Browser-side printing for BarFlow.
 *
 * Three routes to paper, in the order the till should try them:
 *   1. Wi-Fi / network printer — the server writes ESC/POS to the printer's
 *      TCP port, so this works from any device including a phone.
 *   2. Bluetooth printer — Web Bluetooth (Chrome on Android, Chrome/Edge on
 *      Windows). The same ESC/POS bytes are built on the server and written
 *      from the browser, because only the browser can reach the BLE device.
 *   3. Browser print / PDF — always available, so a bill can never be stuck
 *      unprintable. This is the documented fallback when neither radio path
 *      is available (iOS Safari, Firefox, no paired printer).
 *
 * Nothing here fakes success: a print is only reported as sent when the bytes
 * actually reached the transport.
 */
import { Printers } from './api.js';
import { buildReceiptHtml, printReceiptHtml } from './receipt.js';

// Common ESC/POS BLE services and write characteristics across cheap printers.
const BLE_SERVICES = [0x18f0, 0xffe0, 0xff00, 0xfff0, 0xae30, 0x1101];
const BLE_CHUNK = 100;

const connections = new Map();

export function bluetoothSupported() {
  return typeof navigator !== 'undefined' && Boolean(navigator.bluetooth);
}

export function bluetoothStatus(printer) {
  if (!printer || printer.connection !== 'bluetooth') return 'not_applicable';
  if (!bluetoothSupported()) return 'unsupported_browser';
  const entry = connections.get(String(printer.id));
  if (!entry) return 'not_connected';
  return entry.device?.gatt?.connected ? 'connected' : 'disconnected';
}

export function connectionFor(printerId) {
  return connections.get(String(printerId)) || null;
}

async function findWritableCharacteristic(server) {
  const services = await server.getPrimaryServices();
  for (const service of services) {
    const characteristics = await service.getCharacteristics();
    for (const characteristic of characteristics) {
      if (characteristic.properties.write || characteristic.properties.writeWithoutResponse) {
        return characteristic;
      }
    }
  }
  throw new Error('This device has no writable ESC/POS characteristic. Check that it is a receipt printer, not a speaker or keyboard.');
}

/** Pair (or re-pair) a Bluetooth printer and remember the connection. */
export async function connectBluetooth(printer = {}) {
  if (!bluetoothSupported()) {
    throw new Error(
      'This browser has no Web Bluetooth. Use Chrome on Android or Chrome/Edge on Windows over HTTPS, or print over Wi-Fi / browser print.',
    );
  }
  const device = await navigator.bluetooth.requestDevice({
    acceptAllDevices: true,
    optionalServices: BLE_SERVICES,
  });
  const server = await device.gatt.connect();
  const characteristic = await findWritableCharacteristic(server);
  const key = String(printer.id ?? device.id);
  connections.set(key, { device, characteristic, name: device.name || printer.name || 'Bluetooth printer' });
  device.addEventListener?.('gattserverdisconnected', () => {
    const entry = connections.get(key);
    if (entry) entry.disconnected = true;
  });
  return { id: device.id, name: device.name || printer.name || 'Bluetooth printer' };
}

export function disconnectBluetooth(printerId) {
  const entry = connections.get(String(printerId));
  if (!entry) return false;
  try {
    entry.device?.gatt?.disconnect();
  } catch {
    /* already gone */
  }
  connections.delete(String(printerId));
  return true;
}

export function base64ToBytes(base64) {
  const binary = typeof atob === 'function' ? atob(base64) : Buffer.from(base64, 'base64').toString('binary');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Write raw ESC/POS bytes to a paired Bluetooth printer, in BLE-sized chunks. */
export async function sendBytes(printerId, bytes) {
  const entry = connections.get(String(printerId));
  if (!entry) throw new Error('Bluetooth printer is not connected. Pair it again from Printer settings.');
  if (!entry.device?.gatt?.connected) throw new Error('Bluetooth printer disconnected. Pair it again.');
  const { characteristic } = entry;
  for (let offset = 0; offset < bytes.length; offset += BLE_CHUNK) {
    const chunk = bytes.slice(offset, offset + BLE_CHUNK);
    if (characteristic.properties.writeWithoutResponse) {
      await characteristic.writeValueWithoutResponse(chunk);
    } else {
      await characteristic.writeValue(chunk);
    }
    await wait(15);
  }
  return bytes.length;
}

export async function sendBase64(printerId, base64) {
  return sendBytes(printerId, base64ToBytes(base64));
}

/**
 * Print a bill through the best available transport.
 * @returns {{via: 'wifi'|'bluetooth'|'browser', ok: boolean, message: string, bytes?: number}}
 */
export async function printBill({ billId, copy = 'original', printer, settings = {} }) {
  const label = copy === 'cancelled' ? 'cancelled copy' : copy === 'duplicate' ? 'duplicate copy' : 'bill';

  if (printer && printer.connection === 'wifi') {
    const result = await Printers.print({ bill_id: billId, printer_id: printer.id, copy });
    return {
      via: 'wifi',
      ok: true,
      bytes: result.bytes,
      message: `${label} sent to ${printer.name} (${printer.host}:${printer.port})`,
    };
  }

  if (printer && printer.connection === 'bluetooth') {
    if (!bluetoothSupported()) {
      return fallbackPrint(billId, copy, settings, 'This browser has no Web Bluetooth, so the receipt opened in the browser print dialog instead.');
    }
    let payload;
    try {
      payload = await Printers.receipt(billId, copy);
      if (!connectionFor(printer.id) || !bluetoothStatus(printer) === 'connected') {
        await connectBluetooth(printer);
      }
      const bytes = await sendBase64(printer.id, payload.base64);
      await Printers.reportJob({
        bill_id: billId,
        printer_id: printer.id,
        copy,
        status: 'sent',
        bytes,
      }).catch(() => {});
      await Printers.status(printer.id, { status: 'connected', message: 'Bluetooth print sent' }).catch(() => {});
      return { via: 'bluetooth', ok: true, bytes, message: `${label} sent to ${printer.name}` };
    } catch (error) {
      await Printers.reportJob({
        bill_id: billId,
        printer_id: printer.id,
        copy,
        status: 'failed',
        message: error.message,
        bytes: payload?.bytes,
      }).catch(() => {});
      await Printers.status(printer.id, { status: 'error', message: error.message }).catch(() => {});
      return fallbackPrint(billId, copy, settings, `Bluetooth printing failed (${error.message}). The receipt opened in the browser print dialog instead.`);
    }
  }

  return fallbackPrint(billId, copy, settings, 'No printer configured, so the receipt opened in the browser print dialog.');
}

/** Browser print / PDF fallback — always keeps a bill printable. */
export async function fallbackPrint(billId, copy, settings, message) {
  let payload = null;
  try {
    payload = await Printers.receipt(billId, copy);
  } catch {
    payload = null;
  }
  if (!payload?.bill) {
    return { via: 'browser', ok: false, message: 'Could not load the bill for printing. Check the connection and try again.' };
  }
  const html = buildReceiptHtml(payload.bill, settings, { copy, format: payload.format });
  const opened = printReceiptHtml(html);
  return {
    via: 'browser',
    ok: opened,
    message: opened ? message : 'The browser blocked the print window. Allow pop-ups for BarFlow and try again.',
  };
}

/** Print a saved bill without any local state (used by Bill History and Reports). */
export async function printSavedBill({ billId, copy = 'original', printer, settings = {} }) {
  if (!billId) throw new Error('Choose a bill to print');
  return printBill({ billId, copy, printer, settings });
}
