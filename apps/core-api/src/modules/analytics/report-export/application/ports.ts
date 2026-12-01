import type { CsvValue, ExportKind, ExportParams, ExportStatus } from '../domain/report-export.js';

export const REPORT_EXPORT_STORE = Symbol('REPORT_EXPORT_STORE');
/** Store của worker chạy trên pool riêng của export (bulkhead), không dùng chung kết nối với API. */
export const REPORT_EXPORT_WORKER_STORE = Symbol('REPORT_EXPORT_WORKER_STORE');
export const EXPORT_SOURCES = Symbol('EXPORT_SOURCES');
export const EXPORT_LIMITS = Symbol('EXPORT_LIMITS');
export const EXPORT_METRICS = Symbol('EXPORT_METRICS');
export const EXPORT_STORAGE = Symbol('EXPORT_STORAGE');
/** Tên và email theo id người dùng; analytics không có hai thứ này, lấy từ module access qua cổng này. */
export const USER_CONTACT_LOOKUP = Symbol('USER_CONTACT_LOOKUP');

export interface UserContactLookup {
  /** Id không tìm thấy (tài khoản đã xoá) thì không có trong Map. Tự cắt lô theo giới hạn của nguồn. */
  getContacts(userIds: readonly string[]): Promise<Map<string, { displayName: string; email: string }>>;
}

export interface ReportExportRecord {
  id: string;
  kind: ExportKind;
  params: ExportParams;
  status: ExportStatus;
  attempts: number;
  snapshotAt: Date;
  expectedRows: number | null;
  progressRows: number;
  rowCount: number | null;
  fileName: string;
  fileKey: string | null;
  fileBytes: number | null;
  error: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  expiresAt: Date | null;
}

export interface ClaimedExport extends ReportExportRecord {
  /** Mã lease: mọi lệnh ghi của worker kèm mã này; worker khác đã nhận lại job thì lệnh ghi cũ không có tác dụng. */
  leaseId: string;
}

export interface NewReportExport {
  id: string;
  params: ExportParams;
  dedupeKey: string;
  snapshotAt: Date;
  expectedRows: number | null;
  fileName: string;
}

export interface FinishExportInput {
  rowCount: number;
  fileKey: string;
  fileBytes: number;
  finishedAt: Date;
  expiresAt: Date;
  reusableUntil: Date;
}

export interface ReportExportStore {
  /** Tắt gộp cho job cùng khoá đã quá reusable_until, để yêu cầu mới tạo file mới. */
  deactivateStale(dedupeKey: string, now: Date): Promise<void>;
  findActiveByDedupeKey(dedupeKey: string): Promise<ReportExportRecord | null>;
  countQueued(): Promise<number>;
  /** Số job chưa xong mà người này đã xin. */
  countActiveForUser(userId: string): Promise<number>;
  /** Ghi job mới; đã có job đang gộp cùng khoá (người khác vừa ghi) thì trả null. */
  insertIfAbsent(input: NewReportExport): Promise<ReportExportRecord | null>;
  addRequest(exportId: string, userId: string): Promise<void>;
  listForUser(userId: string, limit: number): Promise<ReportExportRecord[]>;
  findForUser(exportId: string, userId: string): Promise<ReportExportRecord | null>;
  countByStatus(): Promise<Partial<Record<ExportStatus, number>>>;

  claimNext(leaseMs: number): Promise<ClaimedExport | null>;
  /** Gia hạn lease và ghi tiến độ. false: đã mất lease. */
  heartbeat(id: string, leaseId: string, progressRows: number, leaseMs: number): Promise<boolean>;
  finish(id: string, leaseId: string, input: FinishExportInput): Promise<boolean>;
  /** runAfter null: lỗi hẳn (failed). */
  failOrRetry(id: string, leaseId: string, error: string, runAfter: Date | null): Promise<boolean>;
  /** Trả job về hàng đợi ngay (worker tắt có chủ đích), không tính là lỗi. */
  release(id: string, leaseId: string): Promise<void>;
  listExpired(now: Date, limit: number): Promise<{ id: string; fileKey: string | null }[]>;
  markExpired(id: string): Promise<void>;
}

export interface ExportBatch {
  rows: CsvValue[][];
  /** null: hết dữ liệu. */
  cursor: string | null;
}

/** Đọc dữ liệu một loại báo cáo theo keyset: mỗi lần một lô, tiếp từ cursor của lô trước. */
export interface ExportSource {
  readonly columns: readonly string[];
  readBatch(params: ExportParams, snapshotAt: Date, cursor: string | null, limit: number): Promise<ExportBatch>;
}

export type ExportSources = Record<ExportKind, ExportSource>;

export interface ExportLimits {
  /** Số job chạy song song trên mỗi replica worker. */
  concurrency: number;
  /** Số job đang chờ tối đa; quá thì từ chối (503). */
  maxQueued: number;
  /** Số job chưa xong tối đa của một người; quá thì từ chối (429). */
  maxActivePerUser: number;
  isSyntheticEnabled: boolean;
}

export type ExportRequestOutcome = 'created' | 'deduplicated' | 'rejected_user' | 'rejected_queue';
export type ExportRunOutcome = 'succeeded' | 'retry' | 'failed' | 'released' | 'lease_lost';

export interface ExportMetrics {
  recordRequest(outcome: ExportRequestOutcome): void;
  recordRun(outcome: ExportRunOutcome, stats?: { durationSeconds: number; rows: number; bytes: number }): void;
}
