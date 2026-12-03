import React, { useCallback, useEffect, useState } from 'react';
import { Printers } from '../api.js';
import {
  bluetoothSupported,
  connectBluetooth,
  disconnectBluetooth,
  bluetoothStatus,
  sendBytes,
} from '../printer.js';
import { RECEIPT_SHOW_FIELDS, normalizeReceiptFormat } from '../receipt.js';

const STATUS_LABEL = {
  connected: 'Connected',
  disconnected: 'Disconnected',
  not_connected: 'Not paired on this device',
  unsupported_browser: 'This browser has no Web Bluetooth',
  not_applicable: 'Network printer',
  error: 'Last print failed',
  unknown: 'Not tested yet',
};

const emptyWifi = { name: '', host: '', port: 9100 };
const emptyBt = { name: '' };

/**
 * Printer settings: Bluetooth pairing, Wi-Fi printer address, default printer,
 * connection test, test print and the receipt print format.
 *
 * Printers are stored on the server, so the default printer survives logout,
 * login and app restarts. The Bluetooth pairing itself lives in the browser
 * (only the browser can reach the radio), so a new device pairs once.
 */
export default function PrinterSettings({ notify, canEdit = true }) {
  const [printers, setPrinters] = useState([]);
  const [format, setFormat] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [wifi, setWifi] = useState(emptyWifi);
  const [bt, setBt] = useState(emptyBt);
  const [btTick, setBtTick] = useState(0);

  const load = useCallback(async () => {
    try {
      const [list, fmt] = await Promise.all([Printers.list(), Printers.getFormat().catch(() => null)]);
      setPrinters(list.printers || []);
      if (fmt?.format) setFormat(normalizeReceiptFormat(fmt.format));
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function run(key, fn, successMessage) {
    setBusy(key);
    setError('');
    try {
      const result = await fn();
      if (successMessage) notify?.(successMessage, 'ok');
      await load();
      return result;
    } catch (err) {
      setError(err.message);
      notify?.(err.message, 'error');
      return null;
    } finally {
      setBusy('');
    }
  }

  async function addWifi(event) {
    event.preventDefault();
    if (!wifi.name.trim() || !wifi.host.trim()) {
      setError('Give the printer a name and its IP address.');
      return;
    }
    await run(
      'add-wifi',
      () =>
        Printers.create({
          name: wifi.name.trim(),
          connection: 'wifi',
          host: wifi.host.trim(),
          port: Number(wifi.port) || 9100,
          make_default: printers.length === 0,
        }),
      'Wi-Fi printer saved',
    );
    setWifi(emptyWifi);
  }

  async function addBluetooth(event) {
    event.preventDefault();
    if (!bluetoothSupported()) {
      setError(
        'This browser has no Web Bluetooth. Use Chrome on Android or Chrome/Edge on Windows (HTTPS), or add the printer as a Wi-Fi printer.',
      );
      return;
    }
    setBusy('add-bt');
    setError('');
    try {
      // Pair first so the device name is known, then remember it on the server.
      const device = await connectBluetooth({ name: bt.name.trim() });
      await Printers.create({
        name: bt.name.trim() || device.name,
        connection: 'bluetooth',
        device_id: device.id,
        make_default: printers.length === 0,
      });
      setBt(emptyBt);
      setBtTick((n) => n + 1);
      notify?.(`Paired ${device.name}`, 'ok');
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function testConnection(printer) {
    if (printer.connection === 'bluetooth') {
      setBusy(`test-${printer.id}`);
      setError('');
      try {
        if (bluetoothStatus(printer) !== 'connected') await connectBluetooth(printer);
        await Printers.status(printer.id, { status: 'connected', message: 'Paired from this device' });
        notify?.(`${printer.name} is paired and ready`, 'ok');
        setBtTick((n) => n + 1);
        await load();
      } catch (err) {
        setError(err.message);
        await Printers.status(printer.id, { status: 'error', message: err.message }).catch(() => {});
        await load();
      } finally {
        setBusy('');
      }
      return;
    }
    const result = await run(`test-${printer.id}`, () => Printers.test(printer.id));
    if (result?.ok) notify?.(`${printer.name} reachable at ${printer.host}:${printer.port}`, 'ok');
    else if (result) setError(result.message || 'Printer did not respond');
  }

  async function testPrint(printer) {
    if (printer.connection === 'bluetooth') {
      setBusy(`print-${printer.id}`);
      setError('');
      try {
        if (bluetoothStatus(printer) !== 'connected') await connectBluetooth(printer);
        const encoder = new TextEncoder();
        const stamp = new Date().toLocaleString('en-IN');
        const bytes = encoder.encode(
          `\x1b@\x1ba\x01HOTEL SAGARIKA\nTEST PRINT\n${printer.name}\n${stamp}\n58 mm receipt test\n\n\n\n\x1dV\x00`,
        );
        await sendBytes(printer.id, bytes);
        await Printers.reportJob({
          printer_id: printer.id,
          copy: 'test',
          status: 'sent',
          bytes: bytes.length,
        }).catch(() => {});
        notify?.('Test print sent to the Bluetooth printer', 'ok');
      } catch (err) {
        setError(err.message);
      } finally {
        setBusy('');
      }
      return;
    }
    const result = await run(`print-${printer.id}`, () => Printers.testPrint(printer.id));
    if (result?.ok) notify?.(`Test print sent to ${printer.name}`, 'ok');
    else if (result) setError(result.message || 'Test print failed');
  }

  function disconnect(printer) {
    if (printer.connection !== 'bluetooth') return;
    disconnectBluetooth(printer.id);
    setBtTick((n) => n + 1);
    notify?.('Bluetooth printer disconnected from this device', 'ok');
  }

  function patchFormat(patch) {
    setFormat((f) => normalizeReceiptFormat({ ...(f || {}), ...patch }, {}));
  }

  function patchShow(key, value) {
    setFormat((f) => normalizeReceiptFormat({ ...(f || {}), show: { ...(f?.show || {}), [key]: value } }, {}));
  }

  function pickLogo(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 200 * 1024) {
      setError('Choose a logo under 200 KB so it fits in a thermal receipt.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => patchFormat({ logo: String(reader.result) });
    reader.readAsDataURL(file);
  }

  async function saveFormat(event) {
    event.preventDefault();
    await run('save-format', () => Printers.saveFormat(format), 'Print format saved');
  }

  const defaultPrinter = printers.find((p) => p.is_default);

  return (
    <>
      <section className="report-card">
        <h2>Printer settings</h2>
        <p className="muted">
          Print 58 mm receipts to a Bluetooth thermal printer or a Wi-Fi/network printer. The default printer is saved
          on the server, so it stays selected after logout, login and app restarts.
        </p>
        {error ? <p className="note error">{error}</p> : null}

        <div className="stat-grid">
          <div className="stat">
            <span>Default printer</span>
            <strong>{defaultPrinter ? defaultPrinter.name : 'None — browser print'}</strong>
          </div>
          <div className="stat">
            <span>Saved printers</span>
            <strong>{printers.length}</strong>
          </div>
          <div className="stat">
            <span>Bluetooth on this device</span>
            <strong>{bluetoothSupported() ? 'Supported' : 'Unavailable'}</strong>
          </div>
        </div>

        <div className="table-wrap">
          <table className="report-table">
            <thead>
              <tr>
                <th>Printer</th>
                <th>Connection</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {printers.length ? (
                printers.map((p) => {
                  const btState = p.connection === 'bluetooth' ? bluetoothStatus(p) : null;
                  const status =
                    p.connection === 'bluetooth'
                      ? STATUS_LABEL[btState] || STATUS_LABEL.unknown
                      : p.status === 'error'
                        ? `Error — ${p.last_error || 'no response'}`
                        : p.status === 'connected'
                          ? 'Reachable'
                          : 'Not tested yet';
                  return (
                    <tr key={p.id} className={p.is_default ? 'active-row' : ''} data-bt-tick={btTick}>
                      <td>
                        {p.name}
                        {p.is_default ? <span className="badge"> default</span> : null}
                      </td>
                      <td>{p.connection === 'wifi' ? `${p.host}:${p.port}` : 'Bluetooth'}</td>
                      <td>{status}</td>
                      <td className="printer-actions">
                        {canEdit ? (
                          <>
                            {!p.is_default ? (
                              <button
                                type="button"
                                className="btn ghost small"
                                disabled={busy === `default-${p.id}`}
                                onClick={() => run(`default-${p.id}`, () => Printers.setDefault(p.id), `${p.name} is now the default`)}
                              >
                                Set default
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="btn ghost small"
                              disabled={busy === `test-${p.id}`}
                              onClick={() => testConnection(p)}
                            >
                              Test
                            </button>
                            <button
                              type="button"
                              className="btn ghost small"
                              disabled={busy === `print-${p.id}`}
                              onClick={() => testPrint(p)}
                            >
                              Test print
                            </button>
                            {p.connection === 'bluetooth' ? (
                              <button type="button" className="btn ghost small" onClick={() => disconnect(p)}>
                                Disconnect
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="btn ghost small danger-text"
                              disabled={busy === `del-${p.id}`}
                              onClick={() => run(`del-${p.id}`, () => Printers.remove(p.id), `${p.name} removed`)}
                            >
                              Remove
                            </button>
                          </>
                        ) : null}
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={4}>No printer saved yet — receipts fall back to the browser print dialog.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {canEdit ? (
        <>
          <section className="report-card">
            <h2>Connect a Wi-Fi printer</h2>
            <p className="muted">
              Enter the printer IP and port (usually 9100). The server sends ESC/POS bytes over TCP, so this works from
              any phone or computer on the same network.
            </p>
            <form onSubmit={addWifi} className="settings-form">
              <div className="filter-grid">
                <label>
                  Printer name
                  <input value={wifi.name} onChange={(e) => setWifi({ ...wifi, name: e.target.value })} placeholder="Counter printer" />
                </label>
                <label>
                  IP address
                  <input value={wifi.host} onChange={(e) => setWifi({ ...wifi, host: e.target.value })} placeholder="192.168.1.50" />
                </label>
                <label>
                  Port
                  <input
                    type="number"
                    value={wifi.port}
                    onChange={(e) => setWifi({ ...wifi, port: e.target.value })}
                    placeholder="9100"
                  />
                </label>
              </div>
              <button type="submit" className="btn primary" disabled={busy === 'add-wifi'}>
                Save Wi-Fi printer
              </button>
            </form>
          </section>

          <section className="report-card">
            <h2>Pair a Bluetooth printer</h2>
            <p className="muted">
              Pairing uses Web Bluetooth, which needs Chrome on Android or Chrome/Edge on Windows over HTTPS. The
              pairing belongs to this device, so pair once per phone or computer.
            </p>
            <form onSubmit={addBluetooth} className="settings-form">
              <div className="filter-grid">
                <label>
                  Printer name (optional)
                  <input value={bt.name} onChange={(e) => setBt({ ...bt, name: e.target.value })} placeholder="Use the device name" />
                </label>
              </div>
              <button type="submit" className="btn primary" disabled={busy === 'add-bt' || !bluetoothSupported()}>
                {busy === 'add-bt' ? 'Pairing…' : 'Search and pair printer'}
              </button>
              {!bluetoothSupported() ? (
                <p className="note warn">
                  This browser cannot reach Bluetooth directly. Use a Wi-Fi printer, Chrome on Android, or the browser
                  print dialog fallback.
                </p>
              ) : null}
            </form>
          </section>

          {format ? (
            <section className="report-card">
              <h2>Receipt print format</h2>
              <p className="muted">
                This changes only how a receipt looks when printed. Bills, totals, payments and stock are never
                affected.
              </p>
              <form onSubmit={saveFormat} className="settings-form">
                <div className="filter-grid">
                  <label>
                    Hotel name
                    <input value={format.hotel_name} onChange={(e) => patchFormat({ hotel_name: e.target.value })} />
                  </label>
                  <label>
                    Address
                    <input value={format.address} onChange={(e) => patchFormat({ address: e.target.value })} />
                  </label>
                  <label>
                    Phone
                    <input value={format.phone} onChange={(e) => patchFormat({ phone: e.target.value })} />
                  </label>
                  <label>
                    Receipt heading
                    <input value={format.heading} onChange={(e) => patchFormat({ heading: e.target.value })} />
                  </label>
                  <label>
                    Footer message
                    <input value={format.footer} onChange={(e) => patchFormat({ footer: e.target.value })} />
                  </label>
                  <label>
                    Font size
                    <select value={format.font_size} onChange={(e) => patchFormat({ font_size: e.target.value })}>
                      <option value="small">Small</option>
                      <option value="normal">Normal</option>
                      <option value="large">Large</option>
                    </select>
                  </label>
                  <label>
                    Text alignment
                    <select value={format.align} onChange={(e) => patchFormat({ align: e.target.value })}>
                      <option value="center">Centre</option>
                      <option value="left">Left</option>
                    </select>
                  </label>
                  <label>
                    Receipt width
                    <select value={format.width_mm} onChange={(e) => patchFormat({ width_mm: Number(e.target.value) })}>
                      <option value={58}>58 mm</option>
                      <option value={80}>80 mm</option>
                    </select>
                  </label>
                  <label>
                    Copies per print
                    <input
                      type="number"
                      min={1}
                      max={3}
                      value={format.copies}
                      onChange={(e) => patchFormat({ copies: Number(e.target.value) })}
                    />
                  </label>
                  <label>
                    Logo (optional)
                    <input type="file" accept="image/png,image/jpeg" onChange={pickLogo} />
                  </label>
                </div>
                <h3>Fields on the receipt</h3>
                <div className="filter-grid">
                  {Object.entries(RECEIPT_SHOW_FIELDS).map(([key, label]) => (
                    <label key={key} className="check">
                      <input
                        type="checkbox"
                        checked={format.show?.[key] !== false}
                        onChange={(e) => patchShow(key, e.target.checked)}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
                <div className="report-actions">
                  <button type="submit" className="btn primary" disabled={busy === 'save-format'}>
                    {busy === 'save-format' ? 'Saving…' : 'Save print format'}
                  </button>
                  {format.logo ? (
                    <button type="button" className="btn ghost" onClick={() => patchFormat({ logo: null })}>
                      Remove logo
                    </button>
                  ) : null}
                </div>
              </form>
            </section>
          ) : null}
        </>
      ) : null}
    </>
  );
}
