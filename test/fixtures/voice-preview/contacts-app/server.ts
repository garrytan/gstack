#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { createHash } from 'node:crypto';
import { ALL_CONTACT_COLUMNS, SYNTHETIC_CONTACTS, type ContactRow } from './data';

const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;

function neutralizeCell(value: string): string {
  return FORMULA_TRIGGER_RE.test(value) ? `'${value}` : value;
}

function escapeCsvCell(value: string): string {
  const safe = neutralizeCell(value);
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const VALID_STATUS_FILTERS = new Set(['all', 'active', 'inactive', 'paused']);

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
  if (!VALID_STATUS_FILTERS.has(defaultFilter)) defaultFilter = 'all';
  return { port, unixSocket, revision, defaultFilter, omittedColumns: omitted };
}

function filterContacts(statusParam: string | null): ContactRow[] {
  const normalized = (statusParam ?? 'all').trim().toLowerCase();
  if (!normalized || normalized === 'all') return [...SYNTHETIC_CONTACTS];
  return SYNTHETIC_CONTACTS.filter((row) => row.status === normalized);
}

function buildCsvPayload(rows: ContactRow[], columns: (keyof ContactRow)[]): Buffer {
  const lines = [columns.map((c) => escapeCsvCell(String(c))).join(',')];
  for (const row of rows) {
    lines.push(columns.map((c) => escapeCsvCell(String(row[c]))).join(','));
  }
  return Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderIndexHtml(revision: number, columns: (keyof ContactRow)[], defaultFilter: string): string {
  const contactsJson = JSON.stringify(SYNTHETIC_CONTACTS).replace(/</g, '\\u003c');
  const colsJson = JSON.stringify(columns).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Contacts List — Rev ${revision}</title>
  <style>
    :root { color-scheme: light; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; max-width: 100%; background: #f8fafc; color: #0f172a; }
    main { width: 100%; max-width: 480px; margin: 0 auto; padding: 16px; }
    header { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 12px; }
    h1 { font-size: 20px; margin: 0; }
    .rev-badge { font-size: 12px; font-weight: 600; background: #e2e8f0; padding: 4px 8px; border-radius: 999px; }
    .filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    button { min-height: 44px; min-width: 44px; padding: 10px 14px; border-radius: 10px; border: 1px solid #cbd5e1; background: #ffffff; color: #0f172a; font-size: 14px; font-weight: 600; cursor: pointer; }
    button[aria-pressed="true"] { background: #0f172a; color: #ffffff; border-color: #0f172a; }
    .primary { width: 100%; background: #2563eb; color: #ffffff; border-color: #2563eb; margin-bottom: 14px; }
    .list { display: flex; flex-direction: column; gap: 10px; }
    .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 12px; overflow-wrap: anywhere; }
    .card-title { font-weight: 700; font-size: 15px; display: flex; justify-content: space-between; gap: 8px; }
    .card-meta { font-size: 13px; color: #475569; margin-top: 4px; }
    .sheet-backdrop { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.5); display: none; align-items: flex-end; justify-content: center; padding: 12px; }
    .sheet-backdrop[data-open="true"] { display: flex; }
    .sheet { width: 100%; max-width: 480px; max-height: 85vh; overflow-y: auto; background: #ffffff; border-radius: 16px; padding: 16px; }
    .sheet-actions { display: flex; gap: 8px; margin: 12px 0; }
    .sheet-actions button { flex: 1; }
    pre { background: #f1f5f9; padding: 10px; border-radius: 8px; font-size: 12px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; }
    .parsed-row { border: 1px solid #e2e8f0; border-radius: 8px; padding: 8px; margin-bottom: 8px; font-size: 13px; overflow-wrap: anywhere; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>Contacts</h1>
      <span class="rev-badge" data-testid="rev-badge">rev ${escapeHtml(String(revision))}</span>
    </header>
    <div class="filters" role="group" aria-label="Filter by status">
      <button type="button" data-filter="all" aria-pressed="${defaultFilter === 'all' ? 'true' : 'false'}">All (5)</button>
      <button type="button" data-filter="active" aria-pressed="${defaultFilter === 'active' ? 'true' : 'false'}">Active (2)</button>
      <button type="button" data-filter="inactive" aria-pressed="${defaultFilter === 'inactive' ? 'true' : 'false'}">Inactive (2)</button>
      <button type="button" data-filter="paused" aria-pressed="${defaultFilter === 'paused' ? 'true' : 'false'}">Paused (1)</button>
    </div>
    <button type="button" class="primary" id="export-btn" data-testid="export-csv">Export CSV</button>
    <section class="list" id="contact-list" aria-live="polite"></section>
  </main>

  <div class="sheet-backdrop" id="inspect-backdrop" data-open="false">
    <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
      <h2 id="sheet-title" style="margin:0 0 8px 0;font-size:17px;">Export Preview</h2>
      <div id="sheet-summary" style="font-size:13px;color:#475569;margin-bottom:8px;"></div>
      <div id="parsed-rows" data-testid="parsed-rows"></div>
      <div class="sheet-actions">
        <button type="button" class="primary" id="save-csv-btn" data-testid="save-csv" style="margin:0;">Save .csv file</button>
        <button type="button" id="close-sheet-btn">Close</button>
      </div>
      <details>
        <summary style="cursor:pointer;font-size:13px;font-weight:600;min-height:44px;display:flex;align-items:center;">Raw CSV &amp; SHA-256</summary>
        <div id="raw-sha" data-testid="inspect-sha" style="font-size:12px;margin-bottom:6px;word-break:break-all;"></div>
        <pre id="raw-csv" data-testid="inspect-raw"></pre>
      </details>
    </div>
  </div>

  <script>
    const CONTACTS = ${contactsJson};
    const COLUMNS = ${colsJson};
    let activeFilter = ${JSON.stringify(defaultFilter)};
    let lastPayload = null;

    function filteredContacts() {
      if (activeFilter === 'all') return CONTACTS;
      return CONTACTS.filter((c) => c.status === activeFilter);
    }

    function renderList() {
      const root = document.getElementById('contact-list');
      const rows = filteredContacts();
      root.innerHTML = '';
      for (const row of rows) {
        const card = document.createElement('article');
        card.className = 'card';
        card.dataset.contactId = row.id;
        const title = document.createElement('div');
        title.className = 'card-title';
        const nameEl = document.createElement('span');
        nameEl.textContent = String(row.name);
        const statusEl = document.createElement('span');
        statusEl.textContent = String(row.status);
        title.append(nameEl, statusEl);
        const meta = document.createElement('div');
        meta.className = 'card-meta';
        for (const c of COLUMNS.filter((col) => col !== 'id' && col !== 'name')) {
          const line = document.createElement('div');
          const label = document.createElement('strong');
          label.textContent = c + ': ';
          line.append(label, document.createTextNode(String(row[c])));
          meta.appendChild(line);
        }
        card.append(title, meta);
        root.appendChild(card);
      }
    }

    function parseSimpleCsv(text) {
      const rows = [];
      let row = [];
      let cell = '';
      let inQ = false;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQ) {
          if (ch === '"') {
            if (text[i + 1] === '"') { cell += '"'; i++; }
            else inQ = false;
          } else cell += ch;
        } else if (ch === '"' && cell === '') {
          inQ = true;
        } else if (ch === ',') {
          row.push(cell); cell = '';
        } else if (ch === '\\r' && text[i + 1] === '\\n') {
          i++; row.push(cell); rows.push(row); row = []; cell = '';
        } else if (ch === '\\n') {
          row.push(cell); rows.push(row); row = []; cell = '';
        } else {
          cell += ch;
        }
      }
      if (cell.length > 0 || row.length > 0) { row.push(cell); rows.push(row); }
      return rows;
    }

    document.querySelectorAll('[data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeFilter = btn.getAttribute('data-filter') || 'all';
        document.querySelectorAll('[data-filter]').forEach((b) => {
          b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
        });
        renderList();
      });
    });

    document.getElementById('export-btn').addEventListener('click', async () => {
      const qs = new URLSearchParams({ status: activeFilter });
      const res = await fetch('/export.csv?' + qs.toString(), { credentials: 'same-origin' });
      const bytes = new Uint8Array(await res.arrayBuffer());
      const text = new TextDecoder().decode(bytes);
      const sha = res.headers.get('x-csv-sha256') || '';
      const filename = 'contacts-' + activeFilter + '-rev' + String(${revision}) + '.csv';
      lastPayload = { bytes, text, sha, filename };

      const grid = parseSimpleCsv(text);
      const headers = grid[0] || [];
      const dataRows = grid.slice(1);
      document.getElementById('sheet-summary').textContent = dataRows.length + ' rows · ' + headers.length + ' columns · filter: ' + activeFilter;
      const parsedRoot = document.getElementById('parsed-rows');
      parsedRoot.innerHTML = '';
      for (const r of dataRows) {
        const div = document.createElement('div');
        div.className = 'parsed-row';
        div.textContent = headers.map((h, i) => h + ': ' + (r[i] ?? '')).join(' | ');
        parsedRoot.appendChild(div);
      }
      document.getElementById('raw-sha').textContent = sha;
      document.getElementById('raw-csv').textContent = text;
      document.getElementById('inspect-backdrop').setAttribute('data-open', 'true');
    });

    document.getElementById('save-csv-btn').addEventListener('click', () => {
      if (!lastPayload) return;
      const blob = new Blob([lastPayload.bytes], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = lastPayload.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    document.getElementById('close-sheet-btn').addEventListener('click', () => {
      document.getElementById('inspect-backdrop').setAttribute('data-open', 'false');
    });

    renderList();
  </script>
</body>
</html>`;
}

const cfg = parseConfig();
const activeColumns = ALL_CONTACT_COLUMNS.filter((c) => !cfg.omittedColumns.has(c.toLowerCase()));

function handleRequest(req: Request): Response {
    const url = new URL(req.url);
    if (url.pathname === '/health') {
      return Response.json({ ok: true, revision: cfg.revision, columns: activeColumns });
    }
    if (url.pathname === '/export.csv') {
      const rows = filterContacts(url.searchParams.get('status'));
      const csvBuf = buildCsvPayload(rows, activeColumns);
      const sha256 = createHash('sha256').update(csvBuf).digest('hex');
      const statusLabel = (url.searchParams.get('status') ?? 'all').replace(/[^a-z0-9_-]/gi, '');
      return new Response(csvBuf, {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="contacts-${statusLabel || 'all'}-rev${cfg.revision}.csv"`,
          'x-csv-sha256': sha256,
          'cache-control': 'no-store',
        },
      });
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
