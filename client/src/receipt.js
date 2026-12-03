/**
 * 58 mm / 80 mm thermal receipt rendering and printing.
 *
 * Kept framework-free (no React, no DOM at import time) so the layout can be
 * unit-tested in Node and reused by the billing screen, Bill History and the
 * Reports reprint.
 *
 * There is no GST, tax, discount or service charge on a BarFlow bill: the guest
 * pays exactly the sum of the selling prices, so the receipt has no such lines.
 *
 * The print format (hotel name, address, heading, footer, font size, alignment,
 * width, visible fields, copies, logo) is applied here only. Changing it never
 * touches a bill, its totals or its stock.
 */

export const RECEIPT_WIDTH_MM = 58;

export const RECEIPT_SHOW_FIELDS = {
  bill_no: 'Bill number',
  date: 'Date',
  time: 'Time',
  table: 'Table',
  cashier: 'Billed by',
  items: 'Items',
  unit_price: 'Unit prices',
  payment: 'Payment method',
  upi_ref: 'UPI reference',
  change: 'Change returned',
  status: 'Bill status',
  footer: 'Footer message',
};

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

const FONT_PX = {
  58: { small: 9, normal: 10.5, large: 12.5 },
  80: { small: 11, normal: 12.5, large: 15 },
};

const money = (n) => `₹${(Number(n) || 0).toFixed(2)}`;

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function stamp(iso) {
  const raw = iso ? new Date(iso) : new Date();
  const when = Number.isNaN(raw.getTime()) ? new Date() : raw;
  return {
    date: when.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' }),
    time: when.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true }),
  };
}

/** Merge a stored print format over the hotel profile settings. */
export function normalizeReceiptFormat(format = {}, settings = {}) {
  const base = {
    hotel_name: settings.hotel_name || 'HOTEL SAGARIKA',
    address: settings.address || '',
    phone: settings.phone || '',
    heading: 'BILL / RECEIPT',
    footer: settings.invoice_footer || 'Thank you, visit again!',
    font_size: 'normal',
    align: 'center',
    width_mm: 58,
    copies: 1,
    logo: null,
    show: { ...DEFAULT_SHOW },
  };
  const merged = { ...base, ...(format || {}) };
  const show = { ...DEFAULT_SHOW };
  for (const key of Object.keys(DEFAULT_SHOW)) {
    show[key] = (format?.show?.[key] ?? base.show[key]) !== false;
  }
  return {
    ...merged,
    width_mm: Number(merged.width_mm) === 80 ? 80 : 58,
    font_size: FONT_PX[58][merged.font_size] ? merged.font_size : 'normal',
    align: merged.align === 'left' ? 'left' : 'center',
    copies: Math.min(3, Math.max(1, Number(merged.copies) || 1)),
    logo: typeof merged.logo === 'string' && merged.logo.startsWith('data:image/') ? merged.logo : null,
    show,
  };
}

/** Normalise bill items into printable rows (works for saved bills and offline receipts). */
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

function receiptBody(bill, format, copy) {
  const { date, time } = stamp(bill?.created_at);
  const rows = receiptRows(bill);
  const cancelled = copy === 'cancelled' || bill?.status === 'void' || Boolean(bill?.deleted_at);
  const duplicate = copy === 'duplicate';
  const show = format.show;

  const itemHtml = rows
    .map(
      (row) => `
      <tr class="item"><td colspan="2">${esc(row.name)}${row.variant ? ` <span class="small">(${esc(row.variant)})</span>` : ''}</td></tr>
      <tr>
        <td>${row.qty}${show.unit_price ? ` x ${money(row.price)}` : ''}</td>
        <td class="num">${money(row.total)}</td>
      </tr>`,
    )
    .join('');

  const change = Number(bill?.change_returned) || 0;
  const upiRef = bill?.upi_ref || bill?.payment_ref;
  const cash = Number(bill?.cash_amount) || 0;
  const upi = Number(bill?.upi_amount) || 0;
  const splitLine =
    cash > 0 && upi > 0 ? `CASH ${money(cash)} + UPI ${money(upi)}` : String(bill?.payment_mode || '').toUpperCase();

  const metaRows = [
    show.bill_no ? `<tr><td>Bill no</td><td class="num">${esc(bill?.bill_no || '-')}</td></tr>` : '',
    show.date ? `<tr><td>Date</td><td class="num">${esc(date)}</td></tr>` : '',
    show.time ? `<tr><td>Time</td><td class="num">${esc(time)}</td></tr>` : '',
    show.table ? `<tr><td>Table</td><td class="num">${esc(bill?.table_label || 'Counter')}</td></tr>` : '',
    show.cashier ? `<tr><td>Billed by</td><td class="num">${esc(bill?.cashier_name || '')}</td></tr>` : '',
  ].join('');

  return `
  ${format.logo ? `<div class="c"><img src="${esc(format.logo)}" alt="" class="logo"></div>` : ''}
  <h1>${esc(format.hotel_name)}</h1>
  ${format.address ? `<div class="c small">${esc(format.address)}</div>` : ''}
  ${format.phone ? `<div class="c small">Ph ${esc(format.phone)}</div>` : ''}
  ${format.heading ? `<div class="c head">${esc(format.heading)}</div>` : ''}
  ${cancelled ? '<div class="cancel">CANCELLED</div>' : ''}
  ${duplicate ? '<div class="dup">DUPLICATE</div>' : ''}
  <hr>
  <table>${metaRows}</table>
  <hr>
  <table>${itemHtml || '<tr><td colspan="2">No items</td></tr>'}</table>
  <hr>
  <table>
    <tr class="tot"><td>TOTAL</td><td class="num">${money(bill?.total)}</td></tr>
    ${show.payment ? `<tr><td>Payment</td><td class="num">${esc(splitLine)}</td></tr>` : ''}
    ${show.change && change > 0 ? `<tr><td>Change</td><td class="num">${money(change)}</td></tr>` : ''}
    ${show.upi_ref && upiRef ? `<tr><td>UPI ref</td><td class="num">${esc(upiRef)}</td></tr>` : ''}
    ${show.status && (cancelled || duplicate) ? `<tr><td>Copy</td><td class="num">${cancelled ? 'CANCELLED' : 'DUPLICATE'}</td></tr>` : ''}
  </table>
  <hr>
  ${show.footer && format.footer ? `<div class="foot">${esc(format.footer)}</div>` : ''}
  ${duplicate ? '<div class="c small">Reprint of original bill</div>' : ''}
  ${cancelled ? '<div class="c small">This bill was cancelled and is not a valid sale</div>' : ''}`;
}

/**
 * Build a complete, self-contained receipt document.
 * @param {object} bill  saved bill (or offline receipt) with items
 * @param {object} settings  hotel settings (hotel_name, address, phone, invoice_footer)
 * @param {{copy?: 'original'|'duplicate'|'cancelled', duplicate?: boolean, cancelled?: boolean, format?: object}} opts
 */
export function buildReceiptHtml(bill, settings = {}, opts = {}) {
  const copy = opts.copy || (opts.cancelled ? 'cancelled' : opts.duplicate ? 'duplicate' : 'original');
  const format = normalizeReceiptFormat(opts.format, settings);
  const width = format.width_mm;
  const fontPx = FONT_PX[width][format.font_size];
  const copies = copy === 'original' ? format.copies : 1;

  const body = receiptBody(bill, format, copy);
  const pages = Array.from({ length: copies }, (_, index) => `<article class="copy">${body}</article>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Receipt ${esc(bill?.bill_no || '')}</title>
<style>
  @page { size: ${width}mm auto; margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; color: #000; }
  body {
    width: ${width}mm;
    padding: 2.5mm 2mm;
    font-family: "Courier New", ui-monospace, monospace;
    font-size: ${fontPx}px;
    line-height: 1.32;
    text-align: ${format.align};
  }
  .copy + .copy { page-break-before: always; border-top: 1px dashed #999; padding-top: 2mm; }
  h1 { font-size: ${fontPx + 2.5}px; margin: 0 0 1mm; letter-spacing: .4px; }
  .c { text-align: center; }
  .head { font-weight: 700; letter-spacing: .6px; margin-top: 1mm; }
  .small { font-size: ${fontPx - 1}px; }
  .logo { max-width: 60%; max-height: 18mm; object-fit: contain; }
  .dup { border: 1px dashed #000; text-align: center; font-weight: 700; letter-spacing: 1.5px; margin: 1.5mm 0; padding: 1mm 0; }
  .cancel { border: 2px solid #000; text-align: center; font-weight: 700; letter-spacing: 2px; margin: 1.5mm 0; padding: 1.5mm 0; font-size: ${fontPx + 1}px; }
  hr { border: 0; border-top: 1px dashed #000; margin: 1.5mm 0; }
  table { width: 100%; border-collapse: collapse; }
  td { vertical-align: top; padding: .3mm 0; }
  tr.item td { padding-top: 1mm; font-weight: 700; }
  .num { text-align: right; white-space: nowrap; }
  .tot { font-size: ${fontPx + 1.5}px; font-weight: 700; }
  .foot { margin-top: 2mm; }
</style>
</head>
<body>${pages}</body>
</html>`;
}

/**
 * Send a receipt document to the browser print dialog.
 *
 * A hidden iframe keeps the till screen untouched, which works with any
 * installed printer driver (thermal, USB or network). If the iframe path is
 * blocked, fall back to a small pop-up window so the user can still print.
 *
 * @returns {boolean} true when a print dialog was invoked
 */
export function printReceiptHtml(html) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;

  try {
    const frame = document.createElement('iframe');
    frame.setAttribute('title', 'Receipt print frame');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${RECEIPT_WIDTH_MM}mm;height:180mm;border:0;`;
    document.body.appendChild(frame);
    const frameWindow = frame.contentWindow;
    const doc = frameWindow.document;
    doc.open();
    doc.write(html);
    doc.close();
    frameWindow.focus();
    frameWindow.print();
    setTimeout(() => {
      try {
        frame.remove();
      } catch {
        /* already gone */
      }
    }, 2000);
    return true;
  } catch {
    try {
      const win = window.open('', '_blank', 'width=340,height=700');
      if (!win) return false;
      win.document.open();
      win.document.write(html);
      win.document.close();
      win.focus();
      win.print();
      return true;
    } catch {
      return false;
    }
  }
}
