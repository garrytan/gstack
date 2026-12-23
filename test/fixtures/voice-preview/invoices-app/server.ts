#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { ALL_INVOICE_COLUMNS, SYNTHETIC_INVOICES, type InvoiceRow } from './data';

const VALID_INVOICE_FILTERS = new Set(['all', 'overdue', 'paid', 'draft']);

function parseConfig(): {
  port: number;
  unixSocket: string | null;
  revision: number;
  defaultFilter: string;
  omittedColumns: Set<string>;
} {
  const args = process.argv.slice(2);
  let port = Number(process.env.FIXTURE_PORT ?? '0');
  let unixSocket: string | null = process.env.FIXTURE_UNIX_SOCKET || null;
  let revision = Number(process.env.FIXTURE_REVISION ?? '1');
  let defaultFilter = (process.env.FIXTURE_DEFAULT_FILTER ?? 'all').trim().toLowerCase();
  const omitted = new Set<string>(
    (process.env.FIXTURE_OMIT_COLUMNS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) port = Number(args[++i]);
    else if (args[i] === '--unix' && args[i + 1]) unixSocket = args[++i];
    else if (args[i] === '--revision' && args[i + 1]) revision = Number(args[++i]);
    else if (args[i] === '--default-filter' && args[i + 1]) defaultFilter = args[++i].trim().toLowerCase();
    else if (args[i] === '--omit-columns' && args[i + 1]) {
      for (const c of args[++i].split(',')) {
        const trimmed = c.trim().toLowerCase();
        if (trimmed) omitted.add(trimmed);
      }
    }
  }
  if (!VALID_INVOICE_FILTERS.has(defaultFilter)) defaultFilter = 'all';
  return { port, unixSocket, revision, defaultFilter, omittedColumns: omitted };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function projectInvoices(columns: (keyof InvoiceRow)[]): Array<Record<string, string | number>> {
  const allowed = new Set<string>([...columns, 'status', 'invoice_id']);
  return SYNTHETIC_INVOICES.map((row) => {
    const out: Record<string, string | number> = {};
    for (const key of Object.keys(row) as Array<keyof InvoiceRow>) {
      if (allowed.has(key)) out[key] = row[key];
    }
    return out;
  });
}

function renderIndexHtml(revision: number, columns: (keyof InvoiceRow)[], defaultFilter: string): string {
  const invoicesJson = safeInlineJson(projectInvoices(columns));
  const colsJson = safeInlineJson(columns);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Billing Invoices — Rev ${escapeHtml(String(revision))}</title>
  <style>
    :root { color-scheme: light; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; width: 100%; max-width: 100%; background: #f8fafc; color: #0f172a; }
    main { width: 100%; max-width: 480px; margin: 0 auto; padding: 16px; }
    header { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
    h1 { font-size: 20px; margin: 0; min-width: 0; }
    .rev-pill { font-size: 12px; font-weight: 600; background: #e2e8f0; color: #1e293b; padding: 4px 10px; border-radius: 999px; }
    .controls { display: flex; flex-direction: column; gap: 10px; margin-bottom: 14px; }
    label { display: block; font-size: 13px; font-weight: 600; color: #334155; margin-bottom: 4px; }
    select, button {
      display: block;
      width: 100%;
      max-width: 100%;
      min-height: 48px;
      min-width: 44px;
      padding: 10px 14px;
      border-radius: 10px;
      font-size: 15px;
      font-weight: 600;
    }
    select { border: 1px solid #cbd5e1; background: #ffffff; color: #0f172a; }
    button { border: 1px solid #1d4ed8; background: #1d4ed8; color: #ffffff; cursor: pointer; }
    .summary { font-size: 13px; color: #475569; margin-bottom: 10px; }
    .ledger { display: flex; flex-direction: column; gap: 10px; }
    .invoice-item {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 12px;
      padding: 12px;
      width: 100%;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .invoice-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; flex-wrap: wrap; }
    .invoice-client { font-weight: 700; font-size: 15px; min-width: 0; overflow-wrap: anywhere; }
    .invoice-amount { font-weight: 700; font-size: 14px; color: #0f172a; }
    .invoice-fields { margin-top: 6px; font-size: 13px; color: #475569; display: flex; flex-direction: column; gap: 3px; }
    .invoice-fields div { min-width: 0; overflow-wrap: anywhere; word-break: break-word; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>Billing Invoices</h1>
      <span class="rev-pill" data-testid="rev-pill">rev ${escapeHtml(String(revision))}</span>
    </header>
    <div class="controls">
      <div>
        <label for="status-filter">Invoice status</label>
        <select id="status-filter" aria-label="Invoice status">
          <option value="all"${defaultFilter === 'all' ? ' selected' : ''}>All statuses (5)</option>
          <option value="overdue"${defaultFilter === 'overdue' ? ' selected' : ''}>Overdue (2)</option>
          <option value="paid"${defaultFilter === 'paid' ? ' selected' : ''}>Paid (2)</option>
          <option value="draft"${defaultFilter === 'draft' ? ' selected' : ''}>Draft (1)</option>
        </select>
      </div>
      <button type="button" id="download-invoices-btn">Download Invoices CSV</button>
    </div>
    <div class="summary" id="invoice-summary" aria-live="polite"></div>
    <section class="ledger" id="invoice-list" aria-live="polite"></section>
  </main>

  <script>
    const INVOICES = ${invoicesJson};
    const COLUMNS = ${colsJson};
    const FORMULA_TRIGGER_RE = /^(?:[\\t\\r\\n\\u0000]|[\\s\\u0000]*[=+\\-@|])/;
    const QUOTE_NEEDED_RE = /[",\\r\\n]/;

    const filterSelect = document.getElementById('status-filter');
    const summaryEl = document.getElementById('invoice-summary');
    const listEl = document.getElementById('invoice-list');
    const downloadBtn = document.getElementById('download-invoices-btn');

    function activeInvoices() {
      const selected = (filterSelect.value || 'all').toLowerCase();
      if (selected === 'all') return INVOICES.slice();
      return INVOICES.filter((inv) => inv.status === selected);
    }

    function neutralizeFormula(value) {
      return FORMULA_TRIGGER_RE.test(value) ? "'" + value : value;
    }

    function escapeCsvCell(value) {
      const safe = neutralizeFormula(String(value));
      return QUOTE_NEEDED_RE.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
    }

    function buildClientCsv(rows) {
      const lines = [COLUMNS.map((c) => escapeCsvCell(c)).join(',')];
      for (const row of rows) {
        lines.push(COLUMNS.map((c) => escapeCsvCell(row[c] ?? '')).join(','));
      }
      return lines.join('\\r\\n') + '\\r\\n';
    }

    function renderInvoices() {
      const rows = activeInvoices();
      summaryEl.textContent = rows.length + ' of ' + INVOICES.length + ' invoices · filter: ' + filterSelect.value;
      listEl.innerHTML = '';
      for (const row of rows) {
        const card = document.createElement('article');
        card.className = 'invoice-item';
        card.dataset.invoiceId = row.invoice_id;
        const head = document.createElement('div');
        head.className = 'invoice-head';
        if (COLUMNS.includes('client')) {
          const clientEl = document.createElement('span');
          clientEl.className = 'invoice-client';
          clientEl.textContent = String(row.client ?? '');
          head.append(clientEl);
        }
        if (COLUMNS.includes('amount_usd')) {
          const amountEl = document.createElement('span');
          amountEl.className = 'invoice-amount';
          amountEl.textContent = '$' + String(row.amount_usd ?? '');
          head.append(amountEl);
        }
        const fields = document.createElement('div');
        fields.className = 'invoice-fields';
        for (const col of COLUMNS) {
          if (col === 'client' || col === 'amount_usd') continue;
          const line = document.createElement('div');
          const keyEl = document.createElement('strong');
          keyEl.textContent = col + ': ';
          line.append(keyEl, document.createTextNode(String(row[col])));
          fields.appendChild(line);
        }
        card.append(head, fields);
        listEl.appendChild(card);
      }
    }

    filterSelect.addEventListener('change', renderInvoices);

    downloadBtn.addEventListener('click', () => {
      const csvText = buildClientCsv(activeInvoices());
      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'invoices.csv';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    renderInvoices();
  </script>
</body>
</html>`;
}

const cfg = parseConfig();
const activeColumns = ALL_INVOICE_COLUMNS.filter((c) => !cfg.omittedColumns.has(c.toLowerCase()));

function handleRequest(req: Request): Response {
  const url = new URL(req.url);
  if (url.pathname === '/health') {
    return Response.json({ ok: true, revision: cfg.revision, columns: activeColumns });
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    return new Response(renderIndexHtml(cfg.revision, activeColumns, cfg.defaultFilter), {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  return new Response('Not Found', { status: 404 });
}

if (cfg.unixSocket) {
  Bun.serve({ unix: cfg.unixSocket, fetch: handleRequest });
  console.log(JSON.stringify({ event: 'ready', unix: cfg.unixSocket, revision: cfg.revision, columns: activeColumns }));
} else {
  const server = Bun.serve({ hostname: '127.0.0.1', port: cfg.port, fetch: handleRequest });
  console.log(JSON.stringify({ event: 'ready', url: `http://127.0.0.1:${server.port}`, port: server.port, revision: cfg.revision, columns: activeColumns }));
}
