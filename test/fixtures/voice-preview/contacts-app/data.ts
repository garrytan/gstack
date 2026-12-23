export interface ContactRow {
  id: string;
  name: string;
  email: string;
  status: 'active' | 'inactive' | 'paused';
  team: string;
  note: string;
}

export const SYNTHETIC_CONTACTS: readonly ContactRow[] = [
  {
    id: 'c-101',
    name: 'Maya Lin',
    email: 'maya.lin@example.test',
    status: 'active',
    team: 'Enterprise, West',
    note: 'Reviewed "Q4" rollout',
  },
  {
    id: 'c-102',
    name: 'Kenji Sato',
    email: 'kenji.sato@example.test',
    status: 'active',
    team: 'Platform — 東京',
    note: '=HYPERLINK("http://example.invalid","calc")',
  },
  {
    id: 'c-103',
    name: 'Nadia Okafor',
    email: 'nadia.okafor@example.test',
    status: 'inactive',
    team: 'Finance',
    note: 'Archived account',
  },
  {
    id: 'c-104',
    name: 'Tomasz Kowalski',
    email: 'tomasz.k@example.test',
    status: 'paused',
    team: 'Ops, EU',
    note: 'Line 1\nLine 2',
  },
  {
    id: 'c-105',
    name: 'Elena Morales',
    email: 'elena.m@example.test',
    status: 'inactive',
    team: 'Support',
    note: '+1-555-0100',
  },
];

export const ALL_CONTACT_COLUMNS: readonly (keyof ContactRow)[] = [
  'id',
  'name',
  'email',
  'status',
  'team',
  'note',
];
