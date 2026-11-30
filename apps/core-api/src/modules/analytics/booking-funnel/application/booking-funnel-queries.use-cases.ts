import { Inject, Injectable } from '@nestjs/common';
import { ContentFacade } from '../../../content/index.js';
import {
  conversionRate,
  type FunnelDay,
  type FunnelPostRow,
  type FunnelTotals,
  type FunnelWindow,
} from '../domain/booking-funnel.js';
import { BOOKING_FUNNEL_STORE, type BookingFunnelStore } from './booking-funnel.use-cases.js';

export const TOP_POST_LIMIT = 10;

export interface FunnelPostItem extends FunnelPostRow {
  /** Tiêu đề bài; null khi bài đã xoá, ẩn hoặc không còn công khai. */
  title: string | null;
}

export interface BookingFunnelOverview {
  totals: FunnelTotals;
  /** Tỉ lệ theo số người: xem → bấm Đặt, bấm Đặt → đơn, xem → đơn. Null khi bước trước không có ai. */
  rates: { viewToClick: number | null; clickToOrder: number | null; viewToOrder: number | null };
  daily: FunnelDay[];
  topPosts: FunnelPostItem[];
}

/** Đọc phễu cho trang quản trị (TF122). Tiêu đề bài lấy qua ContentFacade, không đọc bảng content. */
@Injectable()
export class BookingFunnelQueries {
  constructor(
    @Inject(BOOKING_FUNNEL_STORE) private readonly store: BookingFunnelStore,
    private readonly content: ContentFacade,
  ) {}

  async overview(window: FunnelWindow): Promise<BookingFunnelOverview> {
    const [totals, daily, rows] = await Promise.all([
      this.store.totals(window),
      this.store.daily(window),
      this.store.topPosts(window, TOP_POST_LIMIT),
    ]);
    const posts = await this.content.getVisiblePosts(rows.map((row) => row.postId).filter(isUuid));
    const titles = new Map(posts.map((post) => [post.id, post.title]));
    return {
      totals,
      rates: {
        viewToClick: conversionRate(totals.clicks.people, totals.views.people),
        clickToOrder: conversionRate(totals.orders.people, totals.clicks.people),
        viewToOrder: conversionRate(totals.orders.people, totals.views.people),
      },
      daily,
      topPosts: rows.map((row) => ({ ...row, title: titles.get(row.postId) ?? null })),
    };
  }
}

// sourcePostId của đơn là chuỗi tự do; bảng bài của content dùng uuid nên lọc trước khi tra.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: string) => UUID.test(value);
