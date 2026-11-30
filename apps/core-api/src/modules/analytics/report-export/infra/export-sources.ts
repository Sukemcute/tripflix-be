import type { Db } from '@tripflix/db';
import { sql, type SQL } from 'drizzle-orm';
import type { ExportBatch, ExportSource, ExportSources } from '../application/ports.js';
import { windowOf, type CsvValue, type ExportParams } from '../domain/report-export.js';

type Raw = Record<string, unknown>;

function rowsOf(result: unknown): Raw[] {
  if (Array.isArray(result)) return result as Raw[];
  return ((result as { rows?: Raw[] } | null)?.rows ?? []) as Raw[];
}

const ts = (value: Date) => sql`${value.toISOString()}::timestamptz`;
const CURSOR_SEPARATOR = '|';

/**
 * Nguồn đọc theo keyset trên (occurred_at, id). Không dùng OFFSET: OFFSET 1.000.000 vẫn phải đọc rồi bỏ 1 triệu dòng,
 * lô càng về sau càng chậm; keyset nhảy thẳng tới chỗ cần nhờ index occurred_at, mọi lô nhanh như nhau.
 * Cursor là occurred_at dạng text của Postgres (giữ đủ micro giây, Date của JS chỉ có mili giây sẽ làm sót dòng).
 * Chỉ lấy dòng ghi trước snapshotAt: chạy lại sau lỗi vẫn ra đúng tập dòng cũ.
 */
function keysetSource(
  db: Db,
  options: { table: SQL; columns: readonly string[]; select: SQL; toRow: (row: Raw) => CsvValue[] },
): ExportSource {
  return {
    columns: options.columns,
    async readBatch(params: ExportParams, snapshotAt: Date, cursor: string | null, limit: number): Promise<ExportBatch> {
      if (params.kind === 'synthetic') throw new Error('Nguồn dữ liệu thật không đọc loại synthetic');
      const { start, end } = windowOf(params);
      const after = cursor ? cursor.split(CURSOR_SEPARATOR) : null;
      const result = await db.execute(sql`
        select ${options.select}, occurred_at::text as cursor_at, id::text as cursor_id
        from ${options.table}
        where occurred_at >= ${ts(start)} and occurred_at < ${ts(end)}
          and created_at <= ${ts(snapshotAt)}
          ${after ? sql`and (occurred_at, id) > (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        order by occurred_at, id
        limit ${limit}`);
      const rows = rowsOf(result);
      const last = rows.at(-1);
      return {
        rows: rows.map(options.toRow),
        cursor:
          rows.length < limit || !last ? null : `${String(last.cursor_at)}${CURSOR_SEPARATOR}${String(last.cursor_id)}`,
      };
    },
  };
}

/** Giá trị Postgres trả về: chuỗi, số, bigint hoặc Date; kiểu khác (jsonb) thì ghi JSON. */
const text = (value: unknown): CsvValue => {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value);
};
const at = (value: unknown): CsvValue => (value instanceof Date ? value : text(value));
const num = (value: unknown): CsvValue => (value == null ? null : Number(value));

/**
 * Dòng giả để đo tải (TF123): generate_series trong Postgres, không đọc bảng nào nên không làm bẩn dữ liệu thật,
 * nhưng vẫn đi đủ đường: câu truy vấn trên pool export, dòng chảy, gzip, S3. Cursor là số thứ tự dòng cuối.
 */
function syntheticSource(db: Db): ExportSource {
  return {
    columns: ['STT', 'Mã', 'Nhóm', 'Thời điểm', 'Ghi chú'],
    async readBatch(params, snapshotAt, cursor, limit) {
      if (params.kind !== 'synthetic') throw new Error('Nguồn synthetic chỉ đọc loại synthetic');
      const from = (cursor ? Number(cursor) : 0) + 1;
      const to = Math.min(from + limit - 1, params.rows);
      if (from > params.rows) return { rows: [], cursor: null };
      const result = await db.execute(sql`
        select n, md5(n::text) as token, n % 97 as bucket
        from generate_series(${from}::bigint, ${to}::bigint) as n
        order by n`);
      const rows = rowsOf(result).map((r): CsvValue[] => [
        Number(r.n),
        String(r.token),
        Number(r.bucket),
        snapshotAt,
        'dòng mẫu đo tải',
      ]);
      return { rows, cursor: to >= params.rows ? null : String(to) };
    },
  };
}

export function createExportSources(db: Db): ExportSources {
  return {
    booking_funnel: keysetSource(db, {
      table: sql`analytics.booking_funnel_events`,
      // Không xuất actor_key, user_id: phễu chỉ cần số theo bước, không cần biết ai.
      columns: ['Thời điểm', 'Bước', 'Mã bài', 'Khách sạn', 'Mã đơn', 'Số tiền (VND)', 'Màn hình'],
      select: sql`occurred_at, stage, post_id, hotel_id, order_id, amount, surface`,
      toRow: (r) => [at(r.occurred_at), text(r.stage), text(r.post_id), text(r.hotel_id), text(r.order_id), num(r.amount), text(r.surface)],
    }),
    user_activity: keysetSource(db, {
      table: sql`analytics.user_activity_events`,
      // Không xuất detail: có câu hỏi chat của người dùng.
      columns: ['Thời điểm', 'Mã người dùng', 'Hành vi', 'Đối tượng'],
      select: sql`occurred_at, user_id, kind, target_id`,
      toRow: (r) => [at(r.occurred_at), text(r.user_id), text(r.kind), text(r.target_id)],
    }),
    ai_usage: keysetSource(db, {
      table: sql`analytics.ai_usage_events`,
      columns: ['Thời điểm', 'Tính năng', 'Bước', 'Model', 'Token vào', 'Token ra', 'Chi phí (USD)', 'Ước tính', 'Độ trễ (ms)'],
      select: sql`occurred_at, feature, step, model, input_tokens, output_tokens, cost_usd, is_estimated, latency_ms`,
      toRow: (r) => [
        at(r.occurred_at),
        text(r.feature),
        text(r.step),
        text(r.model),
        num(r.input_tokens),
        num(r.output_tokens),
        num(r.cost_usd),
        r.is_estimated == null ? null : Boolean(r.is_estimated),
        num(r.latency_ms),
      ],
    }),
    synthetic: syntheticSource(db),
  };
}
