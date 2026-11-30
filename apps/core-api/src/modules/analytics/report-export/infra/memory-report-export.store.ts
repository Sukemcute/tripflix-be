import { randomUUID } from 'node:crypto';
import type {
  ClaimedExport,
  FinishExportInput,
  NewReportExport,
  ReportExportRecord,
  ReportExportStore,
} from '../application/ports.js';
import type { ExportStatus } from '../domain/report-export.js';

interface StoredExport extends ReportExportRecord {
  dedupeKey: string;
  isDedupeActive: boolean;
  reusableUntil: Date | null;
  runAfter: Date;
  leaseId: string | null;
  leaseUntil: Date | null;
}

/** Store trong bộ nhớ cho unit test, cùng luật với bản Drizzle (gộp theo khoá đang bật, lease có mã). */
export class MemoryReportExportStore implements ReportExportStore {
  readonly rows = new Map<string, StoredExport>();
  readonly requests = new Set<string>();
  now = () => new Date();

  private requesters(exportId: string): string[] {
    return [...this.requests].filter((r) => r.startsWith(`${exportId}|`)).map((r) => r.split('|')[1]!);
  }

  deactivateStale(dedupeKey: string, now: Date): Promise<void> {
    for (const row of this.rows.values()) {
      if (row.dedupeKey === dedupeKey && row.isDedupeActive && row.reusableUntil && row.reusableUntil <= now) {
        row.isDedupeActive = false;
      }
    }
    return Promise.resolve();
  }

  findActiveByDedupeKey(dedupeKey: string): Promise<ReportExportRecord | null> {
    return Promise.resolve([...this.rows.values()].find((r) => r.dedupeKey === dedupeKey && r.isDedupeActive) ?? null);
  }

  countQueued(): Promise<number> {
    return Promise.resolve([...this.rows.values()].filter((r) => r.status === 'queued').length);
  }

  countActiveForUser(userId: string): Promise<number> {
    return Promise.resolve(
      [...this.rows.values()].filter(
        (r) => (r.status === 'queued' || r.status === 'running') && this.requesters(r.id).includes(userId),
      ).length,
    );
  }

  insertIfAbsent(input: NewReportExport): Promise<ReportExportRecord | null> {
    if ([...this.rows.values()].some((r) => r.dedupeKey === input.dedupeKey && r.isDedupeActive)) {
      return Promise.resolve(null);
    }
    const row: StoredExport = {
      id: input.id,
      kind: input.params.kind,
      params: input.params,
      status: 'queued',
      attempts: 0,
      snapshotAt: input.snapshotAt,
      expectedRows: input.expectedRows,
      progressRows: 0,
      rowCount: null,
      fileName: input.fileName,
      fileKey: null,
      fileBytes: null,
      error: null,
      createdAt: this.now(),
      startedAt: null,
      finishedAt: null,
      expiresAt: null,
      dedupeKey: input.dedupeKey,
      isDedupeActive: true,
      reusableUntil: null,
      runAfter: this.now(),
      leaseId: null,
      leaseUntil: null,
    };
    this.rows.set(row.id, row);
    return Promise.resolve(row);
  }

  addRequest(exportId: string, userId: string): Promise<void> {
    this.requests.add(`${exportId}|${userId}`);
    return Promise.resolve();
  }

  listForUser(userId: string, limit: number): Promise<ReportExportRecord[]> {
    return Promise.resolve([...this.rows.values()].filter((r) => this.requesters(r.id).includes(userId)).slice(0, limit));
  }

  findForUser(exportId: string, userId: string): Promise<ReportExportRecord | null> {
    const row = this.rows.get(exportId);
    return Promise.resolve(row && this.requesters(exportId).includes(userId) ? row : null);
  }

  countByStatus(): Promise<Partial<Record<ExportStatus, number>>> {
    const counts: Partial<Record<ExportStatus, number>> = {};
    for (const row of this.rows.values()) counts[row.status] = (counts[row.status] ?? 0) + 1;
    return Promise.resolve(counts);
  }

  claimNext(leaseMs: number): Promise<ClaimedExport | null> {
    const now = this.now();
    const row = [...this.rows.values()].find(
      (r) => (r.status === 'queued' && r.runAfter <= now) || (r.status === 'running' && r.leaseUntil! < now),
    );
    if (!row) return Promise.resolve(null);
    row.status = 'running';
    row.attempts += 1;
    row.leaseId = randomUUID();
    row.leaseUntil = new Date(now.getTime() + leaseMs);
    row.startedAt ??= now;
    row.progressRows = 0;
    return Promise.resolve({ ...row, leaseId: row.leaseId });
  }

  private owned(id: string, leaseId: string): StoredExport | undefined {
    const row = this.rows.get(id);
    return row && row.status === 'running' && row.leaseId === leaseId ? row : undefined;
  }

  heartbeat(id: string, leaseId: string, progressRows: number, leaseMs: number): Promise<boolean> {
    const row = this.owned(id, leaseId);
    if (!row) return Promise.resolve(false);
    row.progressRows = progressRows;
    row.leaseUntil = new Date(this.now().getTime() + leaseMs);
    return Promise.resolve(true);
  }

  finish(id: string, leaseId: string, input: FinishExportInput): Promise<boolean> {
    const row = this.owned(id, leaseId);
    if (!row) return Promise.resolve(false);
    Object.assign(row, { ...input, status: 'succeeded', progressRows: input.rowCount, error: null, leaseId: null });
    return Promise.resolve(true);
  }

  failOrRetry(id: string, leaseId: string, error: string, runAfter: Date | null): Promise<boolean> {
    const row = this.owned(id, leaseId);
    if (!row) return Promise.resolve(false);
    row.error = error;
    row.leaseId = null;
    if (runAfter) {
      row.status = 'queued';
      row.runAfter = runAfter;
    } else {
      row.status = 'failed';
      row.isDedupeActive = false;
    }
    return Promise.resolve(true);
  }

  release(id: string, leaseId: string): Promise<void> {
    const row = this.owned(id, leaseId);
    if (row) Object.assign(row, { status: 'queued', runAfter: this.now(), attempts: Math.max(0, row.attempts - 1), leaseId: null });
    return Promise.resolve();
  }

  listExpired(now: Date, limit: number): Promise<{ id: string; fileKey: string | null }[]> {
    return Promise.resolve(
      [...this.rows.values()]
        .filter((r) => r.status === 'succeeded' && r.expiresAt && r.expiresAt <= now)
        .slice(0, limit)
        .map((r) => ({ id: r.id, fileKey: r.fileKey })),
    );
  }

  markExpired(id: string): Promise<void> {
    const row = this.rows.get(id);
    if (row?.status === 'succeeded') Object.assign(row, { status: 'expired', isDedupeActive: false, fileKey: null });
    return Promise.resolve();
  }
}
