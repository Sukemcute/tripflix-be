import { Inject, Injectable } from '@nestjs/common';
import type { EventEnvelope } from '@tripflix/contracts';
import {
  toBookingFunnelRecord,
  type BookingFunnelRecord,
  type FunnelDay,
  type FunnelPostRow,
  type FunnelTotals,
  type FunnelWindow,
} from '../domain/booking-funnel.js';

export const BOOKING_FUNNEL_STORE = Symbol('BOOKING_FUNNEL_STORE');

export interface BookingFunnelStore {
  /** Ghi một dòng; id đã có thì bỏ qua. Trả về có ghi mới hay không. */
  insert(record: BookingFunnelRecord): Promise<boolean>;
  totals(window: FunnelWindow): Promise<FunnelTotals>;
  /** Số lượt từng bước theo ngày Việt Nam, cũ trước; ngày không có gì thì không có dòng. */
  daily(window: FunnelWindow): Promise<FunnelDay[]>;
  /** Bài có lượt bấm Đặt hoặc đơn nhiều nhất trong khoảng. */
  topPosts(window: FunnelWindow, limit: number): Promise<FunnelPostRow[]>;
  /** Xoá mọi dòng xảy ra trước `cutoff`; trả về số dòng đã xoá. */
  purgeBefore(cutoff: Date): Promise<number>;
}

/** Ghi phễu Reels → bấm Đặt → đơn đã trả từ sự kiện (TF122). */
@Injectable()
export class BookingFunnelUseCases {
  constructor(@Inject(BOOKING_FUNNEL_STORE) private readonly store: BookingFunnelStore) {}

  async record(event: EventEnvelope): Promise<boolean> {
    const record = toBookingFunnelRecord(event);
    return record ? this.store.insert(record) : false;
  }
}
