/**
 * Shared 58 mm / 80 mm thermal receipt builder.
 *
 * Pure JavaScript with no DOM and no Node APIs, so the very same code produces
 * the receipt on the server (Wi-Fi printers over raw TCP) and in the browser
 * (Bluetooth printers over Web Bluetooth). That keeps a Bluetooth copy and a
 * Wi-Fi copy of the same bill byte-for-byte identical.
 *
 * BarFlow bills carry no GST, tax, discount or service charge, so the receipt
 * only shows selling prices and the amount actually paid.
 */

/** Character columns available per paper width (font A, 203 dpi). */
export const COLUMNS = { 58: 32, 80: 48 };

export const DEFAULT_SHOW = {
  bill_no: true,
  date: true,
  time: true,
  table: true,
  cashier: true,
  items: true,
  unit_price: true,
  payment: true,
  upi_ref: true,
  change: true,
  status: true,
  footer: true,
};

export const DEFAULT_FORMAT = {
  hotel_name: 'HOTEL SAGARIKA',
  address: '',
  phone: '',
  heading: 'BILL / RECEIPT',
  footer: 'Thank you, visit again!',
  font_size: 'normal',
  align: 'center',
  width_mm: 58,
  copies: 1,
  logo: null,
  show: { ...DEFAULT_SHOW },
};

const text = (value, fallback = '') => {
  const str = value === undefined || value === null ? '' : String(value);
  return str.trim() === '' ? fallback : str;
};

/** Merge a stored format over the defaults, clamping every field to a safe value. */
export function normalizeFormat(raw = {}, fallback = {}) {
  const base = { ...DEFAULT_FORMAT, ...fallback };
  const width_mm = Number(raw.width_mm ?? base.width_mm) === 80 ? 80 : 58;
  const font_size = ['small', 'normal', 'large'].includes(raw.font_size)
    ? raw.font_size
    : ['small', 'normal', 'large'].includes(base.font_size)
      ? base.font_size
      : 'normal';
  const align = ['left', 'center'].includes(raw.align) ? raw.align : base.align === 'left' ? 'left' : 'center';
  const copiesRaw = Number(raw.copies ?? base.copies);
  const copies = Math.min(3, Math.max(1, Number.isFinite(copiesRaw) ? Math.round(copiesRaw) : 1));
  const showRaw = { ...DEFAULT_SHOW, ...(base.show || {}), ...(raw.show || {}) };
  const show = {};
  for (const key of Object.keys(DEFAULT_SHOW)) show[key] = showRaw[key] !== false;
  const logoRaw = raw.logo !== undefined ? raw.logo : base.logo;
  const logo = typeof logoRaw === 'string' && logoRaw.startsWith('data:image/') ? logoRaw : null;

  return {
    hotel_name: text(raw.hotel_name ?? base.hotel_name, 'HOTEL SAGARIKA'),
    address: text(raw.address ?? base.address),
    phone: text(raw.phone ?? base.phone),
    heading: text(raw.heading ?? base.heading),
    footer: text(raw.footer ?? base.footer),
    font_size,
    align,
    width_mm,
    copies,
    logo,
    show,
  };
}

/** Amounts are printed as `Rs 150.00` because ESC/POS code pages have no ₹ glyph. */
export function moneyText(value) {
  return `Rs ${(Number(value) || 0).toFixed(2)}`;
}

function stamp(iso) {
  const raw = iso ? new Date(iso) : new Date();
  const when = Number.isNaN(raw.getTime()) ? new Date() : raw;
  const pad = (n) => String(n).padStart(2, '0');
  const hours = when.getHours();
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return {
    date: `${pad(when.getDate())}-${pad(when.getMonth() + 1)}-${when.getFullYear()}`,
    time: `${pad(hour12)}:${pad(when.getMinutes())} ${hours < 12 ? 'AM' : 'PM'}`,
  };
}

/** Printable item rows, tolerant of saved bills, offline bills and test prints. */
export function receiptRows(bill) {
  return (bill?.items || []).map((item) => {
    const qty = Number(item.qty) || 0;
    const total = Number(item.line_total) || 0;
    return {
      name: item.product_name || item.name || 'Item',
      variant: item.variant_label || (item.ml ? `${item.ml} ml` : ''),
      qty,
      price: Number(item.unit_price ?? (qty ? total / qty : total)) || 0,
      total,
    };
  });
}

function wrapWords(value, width) {
  const words = String(value).split(/\s+/).filter(Boolean);
  const out = [];
  let line = '';
  for (const word of words) {
    if (word.length > width) {
      if (line) {
        out.push(line);
        line = '';
      }
      for (let i = 0; i < word.length; i += width) out.push(word.slice(i, i + width));
      continue;
    }
    if (!line) line = word;
    else if (line.length + 1 + word.length <= width) line += ` ${word}`;
    else {
      out.push(line);
      line = word;
    }
  }
  if (line) out.push(line);
  return out.length ? out : [''];
}

/** Left label + right value on one line, wrapping the label when it will not fit. */
export function padPair(label, value, width) {
  const left = String(label ?? '');
  const right = String(value ?? '');
  if (left.length + right.length + 1 <= width) {
    return `${left}${' '.repeat(width - left.length - right.length)}${right}`;
  }
  const wrapped = wrapWords(left, width);
  const head = wrapped.slice(0, -1);
  const tail = wrapped[wrapped.length - 1];
  head.push(`${tail.length + right.length + 1 <= width ? tail : tail}${' '.repeat(
    Math.max(1, width - tail.length - right.length),
  )}${right}`);
  return head.join('\n');
}

/**
 * Build the receipt as logical lines. Alignment is expressed per line so the
 * ESC/POS encoder and the HTML fallback render the same layout.
 *
 * @param {object} bill  saved bill with items
 * @param {object} format  receipt format (see DEFAULT_FORMAT)
 * @param {{copy?: 'original'|'duplicate'|'cancelled', cancelled?: boolean}} opts
 */
export function buildReceipt(bill, format = {}, opts = {}) {
  const fmt = normalizeFormat(format);
  const width = COLUMNS[fmt.width_mm];
  const cancelled = opts.cancelled !== undefined
    ? Boolean(opts.cancelled)
    : bill?.status === 'void' || Boolean(bill?.deleted_at);
  const copy = opts.copy || (cancelled ? 'cancelled' : 'original');
  const duplicate = copy === 'duplicate';
  const lines = [];
  const add = (value, extra = {}) => {
    if (value === null || value === undefined || String(value) === '') return;
    lines.push({
      text: String(value),
      align: extra.align || 'left',
      bold: Boolean(extra.bold),
      size: extra.size || 'md',
    });
  };
  const center = fmt.align === 'center' ? 'center' : 'left';
  const rule = () => add('-'.repeat(width));

  add(fmt.hotel_name.toUpperCase(), { align: center, bold: true, size: 'lg' });
  if (fmt.address) for (const l of wrapWords(fmt.address, width)) add(l, { align: center, size: 'sm' });
  if (fmt.phone) add(`Ph ${fmt.phone}`, { align: center, size: 'sm' });
  if (fmt.heading) add(fmt.heading, { align: center, size: 'sm' });

  if (cancelled) add('* C A N C E L L E D *', { align: 'center', bold: true });
  if (duplicate) add('* D U P L I C A T E *', { align: 'center', bold: true });

  rule();

  const { date, time } = stamp(bill?.created_at || bill?.paid_at);
  if (fmt.show.bill_no) add(padPair('Bill no', bill?.bill_no || '-', width));
  if (fmt.show.date) add(padPair('Date', date, width));
  if (fmt.show.time) add(padPair('Time', time, width));
  if (fmt.show.table) add(padPair('Table', bill?.table_label || 'Counter', width));
  if (fmt.show.cashier) add(padPair('Billed by', bill?.cashier_name || '', width));
  if (fmt.show.status && cancelled) add(padPair('Status', 'CANCELLED', width));
  if (fmt.show.status && duplicate) add(padPair('Copy', 'DUPLICATE', width));

  rule();

  if (fmt.show.items) {
    const rows = receiptRows(bill);
    if (!rows.length) add('No items', { align: center, size: 'sm' });
    for (const row of rows) {
      for (const l of wrapWords(row.name, width)) add(l, { bold: true });
      if (row.variant) add(`  ${row.variant}`, { size: 'sm' });
      const qtyLine = fmt.show.unit_price
        ? `${row.qty} x ${moneyText(row.price)}`
        : `Qty ${row.qty}`;
      add(padPair(`  ${qtyLine}`, moneyText(row.total), width));
    }
  }

  rule();

  add(padPair('TOTAL', moneyText(bill?.total), width), { bold: true, size: 'lg' });
  if (fmt.show.payment) {
    add(padPair('Payment', String(bill?.payment_mode || '').toUpperCase(), width));
  }
  if (fmt.show.change) {
    const change = Number(bill?.change_returned) || 0;
    if (change > 0) add(padPair('Change', moneyText(change), width));
  }
  if (fmt.show.upi_ref) {
    const ref = bill?.upi_ref || bill?.payment_ref;
    if (ref) add(padPair('UPI ref', ref, width));
  }

  if (fmt.show.footer && fmt.footer) {
    rule();
    for (const l of wrapWords(fmt.footer, width)) add(l, { align: center, size: 'sm' });
  }
  if (duplicate) add('Reprint of original bill', { align: center, size: 'sm' });
  if (cancelled) add('This bill is cancelled', { align: center, size: 'sm' });

  return { width, lines, copy, duplicate, cancelled, format: fmt };
}

/** Plain-text rendering — used by tests, logs and the HTML fallback preview. */
export function receiptText(receipt) {
  return receipt.lines.map((l) => l.text).join('\n');
}

const ASCII_MAP = {
  '₹': 'Rs ',
  '–': '-',
  '—': '-',
  '’': "'",
  '‘': "'",
  '“': '"',
  '”': '"',
  '×': 'x',
  '•': '*',
  '…': '...',
};

function ascii(value) {
  let out = String(value ?? '');
  for (const [from, to] of Object.entries(ASCII_MAP)) out = out.split(from).join(to);
  return out.replace(/[^\t\n\x20-\x7e]/g, '');
}

/**
 * Encode the receipt as ESC/POS bytes.
 *
 * Commands used are the common subset supported by inexpensive 58 mm/80 mm
 * printers: ESC @ (init), ESC a (align), ESC E (bold), GS ! (double height),
 * ESC M (font B), ESC d (feed) and GS V (cut). Unsupported commands are
 * ignored by the printer rather than printing garbage.
 */
export function toEscPos(receipt) {
  const bytes = [];
  const push = (...values) => bytes.push(...values);
  const copies = Math.min(3, Math.max(1, Number(receipt?.format?.copies) || 1));

  for (let copy = 0; copy < copies; copy += 1) {
    push(0x1b, 0x40); // initialise
    for (const line of receipt.lines) {
      push(0x1b, 0x61, line.align === 'center' ? 1 : line.align === 'right' ? 2 : 0);
      push(0x1b, 0x4d, line.size === 'sm' ? 0x01 : 0x00); // font B / font A
      push(0x1d, 0x21, line.size === 'lg' ? 0x01 : 0x00); // double height
      push(0x1b, 0x45, line.bold ? 1 : 0);
      const encoded = ascii(line.text);
      for (let i = 0; i < encoded.length; i += 1) push(encoded.charCodeAt(i) & 0xff);
      push(0x0a);
    }
    push(0x1b, 0x4d, 0x00);
    push(0x1d, 0x21, 0x00);
    push(0x1b, 0x45, 0x00);
    push(0x1b, 0x61, 0x00);
    push(0x1b, 0x64, 0x04); // feed 4 lines
    if (copy < copies - 1) push(0x0a, 0x0a);
  }
  push(0x1d, 0x56, 0x00); // full cut
  return Uint8Array.from(bytes);
}

/** Convenience: full receipt object + ESC/POS bytes in one call. */
export function renderReceipt(bill, format, opts = {}) {
  const receipt = buildReceipt(bill, format, opts);
  return { ...receipt, escpos: toEscPos(receipt) };
}
