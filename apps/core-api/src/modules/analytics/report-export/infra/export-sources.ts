import type { Db } from '@tripflix/db';
import { sql, type SQL } from 'drizzle-orm';
import { USER_ACTIVITY_KINDS, type UserActivityKind } from '../../user-activity/domain/user-activity.js';
import type { ExportBatch, ExportSource, ExportSources, UserContactLookup } from '../application/ports.js';
import { windowOf, type CsvValue, type ExportParams } from '../domain/report-export.js';

type Raw = Record<string, unknown>;
type Contact = { displayName: string; email: string };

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
  contacts: UserContactLookup,
  options: {
    table: SQL;
    columns: readonly string[];
    select: SQL;
    /** Bật thì tra tên, email theo cột user_id của lô (phải có trong select) rồi đưa vào toRow. */
    withContacts?: boolean;
    toRow: (row: Raw, contact: Contact | undefined) => CsvValue[];
  },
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
      // Tên, email không nằm trong analytics: tra theo cả lô một lần, không tra từng dòng.
      const found = options.withContacts ? await contacts.getContacts(rows.map((r) => String(r.user_id))) : null;
      return {
        rows: rows.map((r) => options.toRow(r, found?.get(String(r.user_id)))),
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

/**
 * Giờ Việt Nam dạng chữ ngay trong SQL: db.execute trả timestamptz về dạng chuỗi ("2026-11-10 03:00:00+00", giờ UTC),
 * không phải Date, nên định dạng ở JS không có tác dụng. Đặt tên khác occurred_at để ORDER BY vẫn sắp theo cột gốc.
 */
const vnTime = (expression: string): SQL =>
  sql`to_char(${sql.raw(expression)} at time zone 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD HH24:MI:SS')`;

const VN_DAY = sql`(occurred_at at time zone 'Asia/Ho_Chi_Minh')::date`;

/** Tỉ lệ phần trăm, một chữ số thập phân; mẫu số 0 thì để trống thay vì chia cho 0. */
const percent = (part: number, whole: number): CsvValue => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);
const round6 = (value: number) => Math.round(value * 1e6) / 1e6;

/**
 * Bảng tổng hợp nhỏ (một dòng mỗi ngày, hoặc ngày x tính năng x model; nguồn giữ 90 ngày nên tối đa vài nghìn dòng):
 * một câu GROUP BY, một lô, kèm dòng TỔNG. Cùng bộ lọc occurred_at và snapshotAt với bản thô để số liệu khớp nhau.
 */
function smallSummarySource(
  db: Db,
  options: {
    columns: readonly string[];
    query: (start: Date, end: Date, snapshotAt: Date) => SQL;
    toRows: (rows: Raw[]) => CsvValue[][];
  },
): ExportSource {
  return {
    columns: options.columns,
    async readBatch(params, snapshotAt, cursor): Promise<ExportBatch> {
      if (params.kind === 'synthetic') throw new Error('Nguồn dữ liệu thật không đọc loại synthetic');
      if (cursor) return { rows: [], cursor: null };
      const { start, end } = windowOf(params);
      return { rows: options.toRows(rowsOf(await db.execute(options.query(start, end, snapshotAt)))), cursor: null };
    },
  };
}

const ACTIVITY_LABELS: Record<UserActivityKind, string> = {
  reaction: 'Cảm xúc',
  comment: 'Bình luận',
  share: 'Chia sẻ',
  view: 'Lượt xem',
  chat: 'Chat với AI',
  post: 'Đăng bài',
};

/**
 * Mỗi người một dòng: số lần theo từng loại hành vi. Phân trang keyset theo user_id vì số người không giới hạn trước.
 */
function userActivitySummarySource(db: Db, contacts: UserContactLookup): ExportSource {
  const counts = USER_ACTIVITY_KINDS.map((kind) => sql`count(*) filter (where kind = ${kind}) as ${sql.identifier(kind)}`);
  return {
    columns: [
      'Mã người dùng',
      'Tên hiển thị',
      'Email',
      ...USER_ACTIVITY_KINDS.map((kind) => ACTIVITY_LABELS[kind]),
      'Tổng',
      'Lần đầu',
      'Lần cuối',
    ],
    async readBatch(params, snapshotAt, cursor, limit): Promise<ExportBatch> {
      if (params.kind === 'synthetic') throw new Error('Nguồn dữ liệu thật không đọc loại synthetic');
      const { start, end } = windowOf(params);
      const rows = rowsOf(
        await db.execute(sql`
          select user_id::text as uid, ${sql.join(counts, sql`, `)},
            count(*) as total, ${vnTime('min(occurred_at)')} as first_at, ${vnTime('max(occurred_at)')} as last_at
          from analytics.user_activity_events
          where occurred_at >= ${ts(start)} and occurred_at < ${ts(end)}
            and created_at <= ${ts(snapshotAt)}
            ${cursor ? sql`and user_id > ${cursor}::uuid` : sql``}
          group by user_id
          order by user_id
          limit ${limit}`),
      );
      // Cột chữ đặt tên uid, không phải user_id: ORDER BY ưu tiên tên cột kết quả, sẽ sắp theo chữ thay vì theo uuid,
      // lệch thứ tự với điều kiện user_id > cursor::uuid và làm sót người ở lô sau.
      const found = await contacts.getContacts(rows.map((r) => String(r.uid)));
      const last = rows.at(-1);
      return {
        rows: rows.map((r) => {
          const contact = found.get(String(r.uid));
          return [
            text(r.uid),
            contact?.displayName ?? null,
            contact?.email ?? null,
            ...USER_ACTIVITY_KINDS.map((kind) => num(r[kind])),
            num(r.total),
            text(r.first_at),
            text(r.last_at),
          ];
        }),
        cursor: rows.length < limit || !last ? null : String(last.uid),
      };
    },
  };
}

function bookingFunnelSummarySource(db: Db): ExportSource {
  return smallSummarySource(db, {
    columns: ['Ngày', 'Lượt xem', 'Lượt bấm Đặt', 'Đơn đã trả', 'Đơn huỷ', 'Doanh thu (VND)', 'Xem → bấm (%)', 'Bấm → đặt (%)'],
    query: (start, end, snapshotAt) => sql`
      select ${VN_DAY}::text as day,
        count(*) filter (where stage = 'view') as views,
        count(*) filter (where stage = 'click') as clicks,
        count(*) filter (where stage = 'order') as orders,
        count(*) filter (where stage = 'cancel') as cancels,
        coalesce(sum(amount) filter (where stage = 'order'), 0) as revenue
      from analytics.booking_funnel_events
      where occurred_at >= ${ts(start)} and occurred_at < ${ts(end)} and created_at <= ${ts(snapshotAt)}
      group by 1 order by 1`,
    toRows: (rows) => {
      const line = (label: string, v: number, c: number, o: number, x: number, revenue: number): CsvValue[] => [
        label,
        v,
        c,
        o,
        x,
        revenue,
        percent(c, v),
        percent(o, c),
      ];
      const days = rows.map((r) => line(String(r.day), Number(r.views), Number(r.clicks), Number(r.orders), Number(r.cancels), Number(r.revenue)));
      if (days.length === 0) return [];
      const sum = (index: number) => days.reduce((total, d) => total + Number(d[index]), 0);
      return [...days, line('TỔNG', sum(1), sum(2), sum(3), sum(4), sum(5))];
    },
  });
}

function aiUsageSummarySource(db: Db): ExportSource {
  return smallSummarySource(db, {
    columns: ['Ngày', 'Tính năng', 'Model', 'Số lượt', 'Token vào', 'Token ra', 'Chi phí (USD)'],
    query: (start, end, snapshotAt) => sql`
      select ${VN_DAY}::text as day, feature, model,
        count(*) as calls,
        coalesce(sum(input_tokens), 0) as input_tokens,
        coalesce(sum(output_tokens), 0) as output_tokens,
        coalesce(sum(cost_usd), 0) as cost_usd
      from analytics.ai_usage_events
      where occurred_at >= ${ts(start)} and occurred_at < ${ts(end)} and created_at <= ${ts(snapshotAt)}
      group by 1, feature, model order by 1, feature, model`,
    toRows: (rows) => {
      const lines = rows.map((r): CsvValue[] => [
        String(r.day),
        String(r.feature),
        String(r.model),
        Number(r.calls),
        Number(r.input_tokens),
        Number(r.output_tokens),
        round6(Number(r.cost_usd)),
      ]);
      if (lines.length === 0) return [];
      const sum = (index: number) => lines.reduce((total, l) => total + Number(l[index]), 0);
      return [...lines, ['TỔNG', null, null, sum(3), sum(4), sum(5), round6(sum(6))]];
    },
  });
}

export function createExportSources(db: Db, contacts: UserContactLookup): ExportSources {
  return {
    booking_funnel: keysetSource(db, contacts, {
      table: sql`analytics.booking_funnel_events`,
      // Không xuất actor_key, user_id: phễu chỉ cần số theo bước, không cần biết ai.
      columns: ['Thời điểm', 'Bước', 'Mã bài', 'Khách sạn', 'Mã đơn', 'Số tiền (VND)', 'Màn hình'],
      select: sql`${vnTime('occurred_at')} as occurred_vn, stage, post_id, hotel_id, order_id, amount, surface`,
      toRow: (r) => [text(r.occurred_vn), text(r.stage), text(r.post_id), text(r.hotel_id), text(r.order_id), num(r.amount), text(r.surface)],
    }),
    user_activity: keysetSource(db, contacts, {
      table: sql`analytics.user_activity_events`,
      // Không xuất detail: có câu hỏi chat của người dùng.
      columns: ['Thời điểm', 'Mã người dùng', 'Tên hiển thị', 'Email', 'Hành vi', 'Đối tượng'],
      select: sql`${vnTime('occurred_at')} as occurred_vn, user_id, kind, target_id`,
      withContacts: true,
      toRow: (r, c) => [text(r.occurred_vn), text(r.user_id), c?.displayName ?? null, c?.email ?? null, text(r.kind), text(r.target_id)],
    }),
    ai_usage: keysetSource(db, contacts, {
      table: sql`analytics.ai_usage_events`,
      columns: ['Thời điểm', 'Tính năng', 'Bước', 'Model', 'Token vào', 'Token ra', 'Chi phí (USD)', 'Ước tính', 'Độ trễ (ms)'],
      select: sql`${vnTime('occurred_at')} as occurred_vn, feature, step, model, input_tokens, output_tokens, cost_usd, is_estimated, latency_ms`,
      toRow: (r) => [
        text(r.occurred_vn),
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
    booking_funnel_summary: bookingFunnelSummarySource(db),
    user_activity_summary: userActivitySummarySource(db, contacts),
    ai_usage_summary: aiUsageSummarySource(db),
    synthetic: syntheticSource(db),
  };
}
