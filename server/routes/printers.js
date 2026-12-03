/**
 * Printer API — configuration, connection tests, receipts and print history.
 *
 * Permission model:
 *   - any signed-in user can print a bill they are allowed to see;
 *   - Admin and Manager can add/change/remove printers and run test prints;
 *   - only the Admin can change the printed receipt format.
 */
import express from 'express';
import { authenticate, requireRole } from '../auth.js';
import { HttpError } from '../util.js';
import {
  listPrinters,
  getPrinter,
  defaultPrinter,
  createPrinter,
  updatePrinter,
  deletePrinter,
  setDefaultPrinter,
  getReceiptFormat,
  saveReceiptFormat,
  testPrinter,
  testPrint,
  printBill,
  receiptPayload,
  recordJob,
  listJobs,
  markPrinterStatus,
} from '../printers.js';

const router = express.Router();
const admin = requireRole('owner');
const manage = requireRole('owner', 'manager');

const SUPPORT = {
  bluetooth: {
    supported_in: 'browser',
    transport: 'Web Bluetooth (GATT)',
    note: 'Works in Chrome on Android and Chrome/Edge on Windows over HTTPS or localhost. iOS Safari and Firefox do not support Web Bluetooth.',
  },
  wifi: {
    supported_in: 'server',
    transport: 'Raw ESC/POS over TCP (default port 9100)',
    note: 'The BarFlow server must be able to reach the printer on the same network.',
  },
  fallback: 'Browser print / PDF always available for 58 mm and 80 mm paper.',
};

router.get('/', authenticate, (req, res) => {
  res.json({
    printers: listPrinters(),
    default_printer: defaultPrinter(),
    format: getReceiptFormat(),
    jobs: listJobs({ limit: 15 }),
    support: SUPPORT,
  });
});

router.get('/format', authenticate, (req, res) => {
  res.json({ format: getReceiptFormat() });
});

router.put('/format', authenticate, admin, (req, res) => {
  const format = saveReceiptFormat(req.body?.format ?? req.body ?? {}, req.user);
  res.json({ format });
});

router.post('/print', authenticate, async (req, res, next) => {
  try {
    const result = await printBill({
      billId: req.body?.bill_id,
      printerId: req.body?.printer_id,
      copy: req.body?.copy,
      user: req.user,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.get('/receipt/:billId', authenticate, (req, res) => {
  res.json(receiptPayload(req.params.billId, { copy: req.query.copy }));
});

// The browser reports the outcome of a Bluetooth print it performed itself.
router.post('/jobs', authenticate, (req, res) => {
  const body = req.body || {};
  const printer = body.printer_id ? getPrinter(body.printer_id) : null;
  let bill = null;
  if (body.bill_id) {
    bill = receiptPayload(body.bill_id, { copy: body.copy }).bill;
  }
  const status = ['sent', 'failed'].includes(body.status) ? body.status : 'failed';
  const jobId = recordJob({
    bill,
    printer,
    copy: body.copy || 'original',
    status,
    message: body.message,
    bytes: body.bytes,
    via: 'web-bluetooth',
    user: req.user,
  });
  if (printer) {
    markPrinterStatus(
      printer.id,
      status === 'sent' ? 'connected' : 'error',
      status === 'sent' ? 'Last Bluetooth print succeeded' : body.message,
    );
  }
  res.status(201).json({ job_id: jobId, status });
});

router.get('/jobs', authenticate, manage, (req, res) => {
  res.json({ jobs: listJobs({ billId: req.query.bill_id, limit: req.query.limit }) });
});

router.post('/', authenticate, manage, (req, res) => {
  res.status(201).json({ printer: createPrinter(req.body || {}, req.user) });
});

router.patch('/:id', authenticate, manage, (req, res) => {
  res.json({ printer: updatePrinter(req.params.id, req.body || {}, req.user) });
});

router.delete('/:id', authenticate, manage, (req, res) => {
  res.json(deletePrinter(req.params.id, req.user));
});

router.post('/:id/default', authenticate, manage, (req, res) => {
  res.json({ printer: setDefaultPrinter(req.params.id, req.user) });
});

router.post('/:id/test', authenticate, manage, async (req, res, next) => {
  try {
    const printer = getPrinter(req.params.id);
    if (!printer) throw new HttpError(404, 'Printer not found');
    res.json(await testPrinter(printer));
  } catch (error) {
    next(error);
  }
});

router.post('/:id/test-print', authenticate, manage, async (req, res, next) => {
  try {
    const printer = getPrinter(req.params.id);
    if (!printer) throw new HttpError(404, 'Printer not found');
    res.json(await testPrint(printer, req.user));
  } catch (error) {
    next(error);
  }
});

// The browser saves the result of a Bluetooth pairing/connection attempt.
router.post('/:id/status', authenticate, (req, res) => {
  const printer = getPrinter(req.params.id);
  if (!printer) throw new HttpError(404, 'Printer not found');
  res.json({ printer: markPrinterStatus(printer.id, req.body?.status, req.body?.message) });
});

export default router;
