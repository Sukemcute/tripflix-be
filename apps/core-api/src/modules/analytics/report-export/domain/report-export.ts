import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * Xuất báo cáo chạy nền (TF123). API chỉ ghi một job vào hàng đợi; worker đọc dữ liệu theo lô, ghi CSV nén lên S3.
 * - synthetic: dòng sinh bằng generate_series, chỉ để đo tải (không làm bẩn bảng thật); tắt mặc định.
 */
export const DATA_EXPORT_KINDS = [
  'booking_funnel',
  'user_activity',
  'ai_usage',
  'booking_funnel_summary',
  'user_activity_summary',
  'ai_usage_summary',
] as const;
export const EXPORT_KINDS = [...DATA_EXPORT_KINDS, 'synthetic'] as const;
export type DataExportKind = (typeof DATA_EXPORT_KINDS)[number];
export type ExportKind = (typeof EXPORT_KINDS)[number];

export const EXPORT_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'expired'] as const;
export type ExportStatus = (typeof EXPORT_STATUSES)[number];

/** Bảng nguồn chỉ giữ 90 ngày. */
export const EXPORT_MAX_DAYS = 90;
export const EXPORT_DEFAULT_DAYS = 7;
export const SYNTHETIC_DEFAULT_ROWS = 100_000;
export const SYNTHETIC_MAX_ROWS = 2_000_000;
/** File trên S3 giữ 7 ngày rồi job dọn xoá. */
export const EXPORT_FILE_TTL_MS = 7 * 86_400_000;
/** Kỳ còn đang chạy (có hôm nay): file xong chỉ dùng chung trong 5 phút, sau đó yêu cầu mới tạo file mới. */
export const OPEN_PERIOD_REUSE_MS = 5 * 60_000;
/** Worker giữ job tới hạn này; gia hạn khi chạy. Chết thì hết hạn, worker khác nhận lại. */
export const EXPORT_LEASE_MS = 2 * 60_000;
export const EXPORT_HEARTBEAT_MS = 2_000;
export const EXPORT_MAX_ATTEMPTS = 5;
export const EXPORT_RETRY_BASE_MS = 30_000;
export const EXPORT_RETRY_MAX_MS = 15 * 60_000;
/** Số dòng mỗi lần đọc: đủ lớn để ít câu truy vấn, đủ nhỏ để mỗi câu xong trong vài trăm mili giây. */
export const EXPORT_BATCH_ROWS = 5_000;
/** Hạn của link tải ký sẵn. */
export const EXPORT_DOWNLOAD_URL_TTL_SECONDS = 15 * 60;

const DAY_MS = 86_400_000;
const VN_OFFSET_MS = 7 * 3_600_000;
const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Ngày dạng YYYY-MM-DD');

export const RequestExportBodySchema = z.object({
  kind: z.enum(EXPORT_KINDS),
  from: IsoDateSchema.optional(),
  to: IsoDateSchema.optional(),
  rows: z.number().int().min(1).max(SYNTHETIC_MAX_ROWS).optional(),
});
export type RequestExportBody = z.infer<typeof RequestExportBodySchema>;

export type ExportParams =
  | { kind: DataExportKind; from: string; to: string }
  | { kind: 'synthetic'; rows: number };

export class InvalidExportRequestError extends Error {
  override readonly name = 'InvalidExportRequestError';
}

/** "2026-11-17" là 00:00 ngày 17 giờ Việt Nam, như các trang analytics khác. */
export const startOfVnDay = (day: string): Date => new Date(`${day}T00:00:00+07:00`);
export const vnDateOf = (at: Date): string => new Date(at.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);

/** "2026-11-17 14:03:22" giờ Việt Nam: Excel nhận ra là ngày giờ và hiện đủ, không bị cắt như dạng ISO. */
export const vnDateTimeOf = (at: Date): string =>
  new Date(at.getTime() + VN_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');

/** Chuẩn hoá để cùng một báo cáo luôn ra cùng tham số (và cùng dedupeKey). */
export function normalizeExportRequest(body: RequestExportBody, now: Date): ExportParams {
  if (body.kind === 'synthetic') return { kind: 'synthetic', rows: body.rows ?? SYNTHETIC_DEFAULT_ROWS };
  const to = body.to ?? vnDateOf(now);
  const from = body.from ?? vnDateOf(new Date(startOfVnDay(to).getTime() - (EXPORT_DEFAULT_DAYS - 1) * DAY_MS));
  const start = startOfVnDay(from);
  const end = new Date(startOfVnDay(to).getTime() + DAY_MS);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) {
    throw new InvalidExportRequestError('from phải là ngày có thật và không sau to');
  }
  if (end.getTime() - start.getTime() > EXPORT_MAX_DAYS * DAY_MS) {
    throw new InvalidExportRequestError(`Tối đa ${EXPORT_MAX_DAYS} ngày`);
  }
  return { kind: body.kind, from, to };
}

/** Khoảng thời gian [start, end) của báo cáo dữ liệu. */
export function windowOf(params: Extract<ExportParams, { from: string }>): { start: Date; end: Date } {
  return { start: startOfVnDay(params.from), end: new Date(startOfVnDay(params.to).getTime() + DAY_MS) };
}

/** Khoá gộp: cùng loại và cùng tham số đã chuẩn hoá thì dùng chung một job, một file. */
export function dedupeKeyOf(params: ExportParams): string {
  const canonical =
    params.kind === 'synthetic' ? `synthetic|rows=${params.rows}` : `${params.kind}|${params.from}|${params.to}`;
  return createHash('sha256').update(canonical).digest('hex');
}

/** Kỳ đã kết thúc thì dữ liệu không đổi nữa. Synthetic luôn cố định. */
export function isClosedPeriod(params: ExportParams, at: Date): boolean {
  if (params.kind === 'synthetic') return true;
  return windowOf(params).end.getTime() <= at.getTime();
}

/** Tới lúc nào yêu cầu mới còn được dùng chung file đã xong. */
export function reusableUntilOf(params: ExportParams, finishedAt: Date, expiresAt: Date): Date {
  if (isClosedPeriod(params, finishedAt)) return expiresAt;
  return new Date(Math.min(expiresAt.getTime(), finishedAt.getTime() + OPEN_PERIOD_REUSE_MS));
}

/** Thử lại giãn dần: 30 s, 1 phút, 2 phút… tối đa 15 phút. attempts là số lần đã chạy (từ 1). */
export function retryDelayMs(attempts: number): number {
  return Math.min(EXPORT_RETRY_MAX_MS, EXPORT_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

export function shouldGiveUp(attempts: number): boolean {
  return attempts >= EXPORT_MAX_ATTEMPTS;
}

export function exportFileNameOf(params: ExportParams): string {
  return params.kind === 'synthetic' ? `synthetic_${params.rows}.csv` : `${params.kind}_${params.from}_${params.to}.csv`;
}

export function expectedRowsOf(params: ExportParams): number | null {
  return params.kind === 'synthetic' ? params.rows : null;
}

export type CsvValue = string | number | boolean | Date | null | undefined;

/**
 * Một ô CSV. Chuỗi bắt đầu bằng = + - @ (hoặc tab, xuống dòng) có thể chạy như công thức khi mở bằng Excel:
 * thêm dấu ' phía trước. Số không bị đổi (số âm vẫn là số).
 */
export function csvCell(value: CsvValue): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return vnDateTimeOf(value);
  if (typeof value !== 'string') return String(value);
  const guarded = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replaceAll('"', '""')}"` : guarded;
}

export function csvLine(values: readonly CsvValue[]): string {
  return `${values.map(csvCell).join(',')}\r\n`;
}

/** Ký tự đánh dấu UTF-8 để Excel mở tiếng Việt không lỗi dấu. */
export const CSV_BOM = '﻿';
