import type { Db } from '@tripflix/db';
import { lt, sql } from 'drizzle-orm';
import { bookingFunnelEvents } from '../../db/schema/index.js';
import type { BookingFunnelStore } from '../application/booking-funnel.use-cases.js';
import type {
  BookingFunnelRecord,
  FunnelDay,
  FunnelPostRow,
  FunnelTotals,
  FunnelWindow,
} from '../domain/booking-funnel.js';

type Raw = Record<string, unknown>;

function rowsOf(result: unknown): Raw[] {
  if (Array.isArray(result)) return result as Raw[];
  return ((result as { rows?: Raw[] } | null)?.rows ?? []) as Raw[];
}

const toNumber = (value: unknown) => Number(value ?? 0);
const ts = (value: Date) => sql`${value.toISOString()}::timestamptz`;

/**
 * Dòng phễu trong khoảng; dòng order bị bỏ nếu đơn đó đã có dòng cancel (huỷ lúc nào cũng tính, kể cả sau khoảng).
 * Dòng cancel không thuộc bước nào nên không lấy ra.
 */
const funnelRows = ({ from, to }: FunnelWindow) => sql`
  select f.stage, f.occurred_at, f.post_id, f.actor_key, f.order_id, f.amount
  from analytics.booking_funnel_events f
  where f.occurred_at >= ${ts(from)} and f.occurred_at < ${ts(to)}
    and f.stage in ('view', 'click', 'order')
    and not (
      f.stage = 'order'
      and exists (
        select 1 from analytics.booking_funnel_events c
        where c.stage = 'cancel' and c.order_id = f.order_id
      )
    )`;

export class DrizzleBookingFunnelStore implements BookingFunnelStore {
  constructor(private readonly db: Db) {}

  /**
   * Trả false khi dòng đã có: trùng eventId (giao lại), hoặc đơn đã có dòng order (commerce phát order.paid lần nữa
   * với eventId khác). Không chỉ định target để bỏ qua cả hai loại trùng; chỉ định target id thì trùng đơn sẽ ném lỗi.
   */
  async insert(record: BookingFunnelRecord): Promise<boolean> {
    const rows = await this.db
      .insert(bookingFunnelEvents)
      .values(record)
      .onConflictDoNothing()
      .returning({ id: bookingFunnelEvents.id });
    return rows.length > 0;
  }

  async totals(window: FunnelWindow): Promise<FunnelTotals> {
    const result = await this.db.execute(sql`
      with rows as (${funnelRows(window)})
      select
        count(*) filter (where stage = 'view')::int as view_events,
        count(distinct actor_key) filter (where stage = 'view')::int as view_people,
        count(*) filter (where stage = 'click')::int as click_events,
        count(distinct actor_key) filter (where stage = 'click')::int as click_people,
        count(distinct order_id) filter (where stage = 'order')::int as order_events,
        count(distinct actor_key) filter (where stage = 'order')::int as order_people,
        coalesce(sum(amount) filter (where stage = 'order'), 0)::bigint as revenue,
        count(distinct post_id) filter (where stage = 'click')::int as posts_with_clicks
      from rows`);
    const row = rowsOf(result)[0] ?? {};
    return {
      views: { events: toNumber(row.view_events), people: toNumber(row.view_people) },
      clicks: { events: toNumber(row.click_events), people: toNumber(row.click_people) },
      orders: { events: toNumber(row.order_events), people: toNumber(row.order_people) },
      revenue: toNumber(row.revenue),
      postsWithClicks: toNumber(row.posts_with_clicks),
    };
  }

  async daily(window: FunnelWindow): Promise<FunnelDay[]> {
    // to_char trả text: không dính lỗi đổi chuỗi thời gian của SQL thô.
    const result = await this.db.execute(sql`
      with rows as (${funnelRows(window)})
      select to_char(occurred_at at time zone 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') as date,
        count(*) filter (where stage = 'view')::int as views,
        count(*) filter (where stage = 'click')::int as clicks,
        count(distinct order_id) filter (where stage = 'order')::int as orders
      from rows
      group by 1
      order by 1`);
    return rowsOf(result).map((row) => ({
      date: String(row.date),
      views: toNumber(row.views),
      clicks: toNumber(row.clicks),
      orders: toNumber(row.orders),
    }));
  }

  async topPosts(window: FunnelWindow, limit: number): Promise<FunnelPostRow[]> {
    const result = await this.db.execute(sql`
      with rows as (${funnelRows(window)})
      select post_id,
        count(*) filter (where stage = 'view')::int as views,
        count(*) filter (where stage = 'click')::int as clicks,
        count(distinct order_id) filter (where stage = 'order')::int as orders,
        coalesce(sum(amount) filter (where stage = 'order'), 0)::bigint as revenue
      from rows
      where post_id is not null
      group by post_id
      having count(*) filter (where stage in ('click', 'order')) > 0
      order by orders desc, clicks desc, views desc, post_id
      limit ${limit}`);
    return rowsOf(result).map((row) => ({
      postId: String(row.post_id),
      views: toNumber(row.views),
      clicks: toNumber(row.clicks),
      orders: toNumber(row.orders),
      revenue: toNumber(row.revenue),
    }));
  }

  async purgeBefore(cutoff: Date): Promise<number> {
    const rows = await this.db
      .delete(bookingFunnelEvents)
      .where(lt(bookingFunnelEvents.occurredAt, cutoff))
      .returning({ id: bookingFunnelEvents.id });
    return rows.length;
  }
}
