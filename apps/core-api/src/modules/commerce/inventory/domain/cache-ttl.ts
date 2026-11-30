import { countNights } from './sales-rules.js';

/** Hạn sống cache còn phòng và giá theo độ nóng: ngày gần đổi liên tục nên ngắn, ngày xa ít đổi nên dài. */
export const HOT_TTL_MS = 15_000;
export const WARM_TTL_MS = 30_000;
export const COLD_TTL_MS = 120_000;
/** Nhận phòng / bay trong chừng này ngày tới thì coi là nóng. */
export const HOT_DAYS = 3;
/** Xa hơn chừng này ngày thì coi là nguội. */
export const COLD_DAYS = 30;

/** `checkIn` không phải ngày hợp lệ thì dùng hạn ngắn nhất: lỗi kiểm tra sẽ do use case báo, không giữ lâu. */
export function availabilityTtlMs(checkIn: string | undefined, today: string): number {
  if (!checkIn || !/^\d{4}-\d{2}-\d{2}$/.test(checkIn) || checkIn <= today) return HOT_TTL_MS;
  const daysAway = countNights(today, checkIn);
  if (!Number.isFinite(daysAway) || daysAway <= HOT_DAYS) return HOT_TTL_MS;
  return daysAway <= COLD_DAYS ? WARM_TTL_MS : COLD_TTL_MS;
}
