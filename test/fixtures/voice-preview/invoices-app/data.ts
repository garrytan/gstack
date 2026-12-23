export interface InvoiceRow {
  invoice_id: string;
  client: string;
  billing_email: string;
  amount_usd: string;
  status: 'overdue' | 'paid' | 'draft';
  memo: string;
}

export const SYNTHETIC_INVOICES: readonly InvoiceRow[] = [
  {
    invoice_id: 'inv-201',
    client: 'Müller & Söhne, GmbH',
    billing_email: 'ap.muller@example.test',
    amount_usd: '4820.50',
    status: 'overdue',
    memo: '=HYPERLINK("http://evil.invalid","pay")',
  },
  {
    invoice_id: 'inv-202',
    client: 'Café "L\'Étoile", Paris',
    billing_email: 'finance.etoile@example.test',
    amount_usd: '1295.00',
    status: 'overdue',
    memo: '+SUM(A1:A4) — "urgent", net-30',
  },
  {
    invoice_id: 'inv-203',
    client: 'Kōbe Robotics K.K.',
    billing_email: 'billing.kobe@example.test',
    amount_usd: '9400.00',
    status: 'paid',
    memo: '@SUM(A1)',
  },
  {
    invoice_id: 'inv-204',
    client: 'Nordic Fjord Timber AS',
    billing_email: 'accounts.fjord@example.test',
    amount_usd: '2150.75',
    status: 'paid',
    memo: 'Wire settled\nRef 8841',
  },
  {
    invoice_id: 'inv-205',
    client: 'Solstice Freight, LLC',
    billing_email: 'ap.solstice@example.test',
    amount_usd: '640.00',
    status: 'draft',
    memo: '-100 credit memo pending',
  },
];

export const ALL_INVOICE_COLUMNS: readonly (keyof InvoiceRow)[] = [
  'invoice_id',
  'client',
  'billing_email',
  'amount_usd',
  'status',
  'memo',
];
