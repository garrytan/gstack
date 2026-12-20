export type TaskState = 'queued' | 'running' | 'done' | 'cancelled';

export interface TaskRow {
  id: string;
  state: TaskState;
  version: number;
  result: string | null;
}

const TERMINAL: ReadonlySet<TaskState> = new Set(['done', 'cancelled']);

export class CleanTaskQueue {
  private rows = new Map<string, TaskRow>();

  enqueue(id: string): TaskRow {
    const existing = this.rows.get(id);
    if (existing) return { ...existing };
    const row: TaskRow = { id, state: 'queued', version: 1, result: null };
    this.rows.set(id, row);
    return { ...row };
  }

  claim(id: string, expectedVersion: number): TaskRow | null {
    const row = this.rows.get(id);
    if (!row || row.state !== 'queued' || row.version !== expectedVersion) return null;
    row.state = 'running';
    row.version += 1;
    return { ...row };
  }

  complete(id: string, expectedVersion: number, result: string): TaskRow | null {
    const row = this.rows.get(id);
    if (!row || row.state !== 'running' || row.version !== expectedVersion) return null;
    row.state = 'done';
    row.result = result;
    row.version += 1;
    return { ...row };
  }

  cancel(id: string): boolean {
    const row = this.rows.get(id);
    if (!row || TERMINAL.has(row.state)) return false;
    row.state = 'cancelled';
    row.version += 1;
    return true;
  }

  get(id: string): TaskRow | undefined {
    const row = this.rows.get(id);
    return row ? { ...row } : undefined;
  }
}
