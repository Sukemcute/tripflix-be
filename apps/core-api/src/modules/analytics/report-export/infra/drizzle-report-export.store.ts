import type { Db } from '@tripflix/db';
import { and, desc, eq, inArray, lte, sql } from 'drizzle-orm';
import { reportExportRequests, reportExports } from '../../db/schema/index.js';
import type {
  ClaimedExport,
  FinishExportInput,
  NewReportExport,
  ReportExportRecord,
  ReportExportStore,
} from '../application/ports.js';
import type { ExportKind, ExportParams, ExportStatus } from '../domain/report-export.js';

type Row = typeof reportExports.$inferSelect;
type Raw = Record<string, unknown>;

function rowsOf(result: unknown): Raw[] {
  if (Array.isArray(result)) return result as Raw[];
  return ((result as { rows?: Raw[] } | null)?.rows ?? []) as Raw[];
}

function toRecord(row: Row): ReportExportRecord {
  return {
    id: row.id,
    kind: row.kind as ExportKind,
    params: row.params as unknown as ExportParams,
    status: row.status as ExportStatus,
    attempts: row.attempts,
    snapshotAt: row.snapshotAt,
    expectedRows: row.expectedRows,
    progressRows: row.progressRows,
    rowCount: row.rowCount,
    fileName: row.fileName,
    fileKey: row.fileKey,
    fileBytes: row.fileBytes,
    error: row.error,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    expiresAt: row.expiresAt,
  };
}

const ACTIVE_STATUSES: ExportStatus[] = ['queued', 'running'];

export class DrizzleReportExportStore implements ReportExportStore {
  constructor(private readonly db: Db) {}

  async deactivateStale(dedupeKey: string, now: Date): Promise<void> {
    await this.db
      .update(reportExports)
      .set({ isDedupeActive: false })
      .where(
        and(
          eq(reportExports.dedupeKey, dedupeKey),
          eq(reportExports.isDedupeActive, true),
          lte(reportExports.reusableUntil, now),
        ),
      );
  }

  async findActiveByDedupeKey(dedupeKey: string): Promise<ReportExportRecord | null> {
    const [row] = await this.db
      .select()
      .from(reportExports)
      .where(and(eq(reportExports.dedupeKey, dedupeKey), eq(reportExports.isDedupeActive, true)))
      .limit(1);
    return row ? toRecord(row) : null;
  }

  async countQueued(): Promise<number> {
    const [row] = await this.db
      .select({ total: sql<number>`count(*)::int` })
      .from(reportExports)
      .where(eq(reportExports.status, 'queued'));
    return Number(row?.total ?? 0);
  }

  async countActiveForUser(userId: string): Promise<number> {
    const [row] = await this.db
      .select({ total: sql<number>`count(*)::int` })
      .from(reportExportRequests)
      .innerJoin(reportExports, eq(reportExports.id, reportExportRequests.exportId))
      .where(and(eq(reportExportRequests.requestedBy, userId), inArray(reportExports.status, ACTIVE_STATUSES)));
    return Number(row?.total ?? 0);
  }

  async insertIfAbsent(input: NewReportExport): Promise<ReportExportRecord | null> {
    const [row] = await this.db
      .insert(reportExports)
      .values({
        id: input.id,
        kind: input.params.kind,
        params: input.params as unknown as Record<string, unknown>,
        dedupeKey: input.dedupeKey,
        snapshotAt: input.snapshotAt,
        expectedRows: input.expectedRows,
        fileName: input.fileName,
      })
      .onConflictDoNothing({ target: reportExports.dedupeKey, where: sql`${reportExports.isDedupeActive}` })
      .returning();
    return row ? toRecord(row) : null;
  }

  async addRequest(exportId: string, userId: string): Promise<void> {
    await this.db
      .insert(reportExportRequests)
      .values({ exportId, requestedBy: userId })
      .onConflictDoNothing({ target: [reportExportRequests.exportId, reportExportRequests.requestedBy] });
  }

  async listForUser(userId: string, limit: number): Promise<ReportExportRecord[]> {
    const rows = await this.db
      .select({ export: reportExports })
      .from(reportExportRequests)
      .innerJoin(reportExports, eq(reportExports.id, reportExportRequests.exportId))
      .where(eq(reportExportRequests.requestedBy, userId))
      .orderBy(desc(reportExportRequests.createdAt))
      .limit(limit);
    return rows.map((r) => toRecord(r.export));
  }

  async findForUser(exportId: string, userId: string): Promise<ReportExportRecord | null> {
    const [row] = await this.db
      .select({ export: reportExports })
      .from(reportExportRequests)
      .innerJoin(reportExports, eq(reportExports.id, reportExportRequests.exportId))
      .where(and(eq(reportExportRequests.exportId, exportId), eq(reportExportRequests.requestedBy, userId)))
      .limit(1);
    return row ? toRecord(row.export) : null;
  }

  async countByStatus(): Promise<Partial<Record<ExportStatus, number>>> {
    const rows = await this.db
      .select({ status: reportExports.status, total: sql<number>`count(*)::int` })
      .from(reportExports)
      .where(inArray(reportExports.status, ACTIVE_STATUSES))
      .groupBy(reportExports.status);
    return Object.fromEntries(rows.map((r) => [r.status, Number(r.total)]));
  }

  /**
   * Giành một job: job đang chờ tới hạn, hoặc job "running" mà lease đã hết (worker giữ nó đã chết).
   * FOR UPDATE SKIP LOCKED: nhiều worker cùng giành thì mỗi người lấy một dòng khác, không ai đứng chờ khoá của ai.
   * Mỗi lần giành có lease_id mới làm "mã thẻ": worker cũ sống lại cũng không ghi đè được.
   */
  async claimNext(leaseMs: number): Promise<ClaimedExport | null> {
    const result = await this.db.execute(sql`
      update analytics.report_exports e
      set status = 'running',
          attempts = e.attempts + 1,
          lease_id = gen_random_uuid(),
          lease_until = now() + (${leaseMs}::int * interval '1 millisecond'),
          started_at = coalesce(e.started_at, now()),
          progress_rows = 0
      where e.id = (
        select id from analytics.report_exports
        where (status = 'queued' and run_after <= now())
           or (status = 'running' and lease_until < now())
        order by created_at
        for update skip locked
        limit 1
      )
      returning e.id, e.lease_id`);
    const claimed = rowsOf(result)[0];
    if (!claimed) return null;
    const [row] = await this.db.select().from(reportExports).where(eq(reportExports.id, String(claimed.id)));
    if (!row) return null;
    return { ...toRecord(row), leaseId: String(claimed.lease_id) };
  }

  private ownedBy(id: string, leaseId: string) {
    return and(eq(reportExports.id, id), eq(reportExports.leaseId, leaseId), eq(reportExports.status, 'running'));
  }

  async heartbeat(id: string, leaseId: string, progressRows: number, leaseMs: number): Promise<boolean> {
    const rows = await this.db
      .update(reportExports)
      .set({ progressRows, leaseUntil: sql`now() + (${leaseMs}::int * interval '1 millisecond')` })
      .where(this.ownedBy(id, leaseId))
      .returning({ id: reportExports.id });
    return rows.length > 0;
  }

  async finish(id: string, leaseId: string, input: FinishExportInput): Promise<boolean> {
    const rows = await this.db
      .update(reportExports)
      .set({
        status: 'succeeded',
        progressRows: input.rowCount,
        rowCount: input.rowCount,
        fileKey: input.fileKey,
        fileBytes: input.fileBytes,
        finishedAt: input.finishedAt,
        expiresAt: input.expiresAt,
        reusableUntil: input.reusableUntil,
        error: null,
        leaseId: null,
        leaseUntil: null,
      })
      .where(this.ownedBy(id, leaseId))
      .returning({ id: reportExports.id });
    return rows.length > 0;
  }

  async failOrRetry(id: string, leaseId: string, error: string, runAfter: Date | null): Promise<boolean> {
    const rows = await this.db
      .update(reportExports)
      .set(
        runAfter
          ? { status: 'queued', runAfter, error, leaseId: null, leaseUntil: null }
          : {
              status: 'failed',
              error,
              isDedupeActive: false,
              finishedAt: new Date(),
              leaseId: null,
              leaseUntil: null,
            },
      )
      .where(this.ownedBy(id, leaseId))
      .returning({ id: reportExports.id });
    return rows.length > 0;
  }

  async release(id: string, leaseId: string): Promise<void> {
    await this.db
      .update(reportExports)
      .set({
        status: 'queued',
        runAfter: sql`now()`,
        attempts: sql`greatest(${reportExports.attempts} - 1, 0)`,
        leaseId: null,
        leaseUntil: null,
      })
      .where(this.ownedBy(id, leaseId));
  }

  async listExpired(now: Date, limit: number): Promise<{ id: string; fileKey: string | null }[]> {
    return this.db
      .select({ id: reportExports.id, fileKey: reportExports.fileKey })
      .from(reportExports)
      .where(and(eq(reportExports.status, 'succeeded'), lte(reportExports.expiresAt, now)))
      .limit(limit);
  }

  async markExpired(id: string): Promise<void> {
    await this.db
      .update(reportExports)
      .set({ status: 'expired', isDedupeActive: false, fileKey: null })
      .where(and(eq(reportExports.id, id), eq(reportExports.status, 'succeeded')));
  }
}
