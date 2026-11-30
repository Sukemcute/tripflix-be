import { COLD_TTL_MS, HOT_TTL_MS, WARM_TTL_MS, availabilityTtlMs } from './cache-ttl.js';

describe('availabilityTtlMs', () => {
  const today = '2026-12-01';

  it('hôm nay và 3 ngày tới là nóng', () => {
    expect(availabilityTtlMs('2026-12-01', today)).toBe(HOT_TTL_MS);
    expect(availabilityTtlMs('2026-12-04', today)).toBe(HOT_TTL_MS);
  });

  it('từ ngày thứ 4 tới 30 ngày là ấm', () => {
    expect(availabilityTtlMs('2026-12-05', today)).toBe(WARM_TTL_MS);
    expect(availabilityTtlMs('2026-12-31', today)).toBe(WARM_TTL_MS);
  });

  it('xa hơn 30 ngày là nguội', () => {
    expect(availabilityTtlMs('2027-01-01', today)).toBe(COLD_TTL_MS);
  });

  it('không có ngày, ngày sai hoặc ngày đã qua thì dùng hạn ngắn nhất', () => {
    expect(availabilityTtlMs(undefined, today)).toBe(HOT_TTL_MS);
    expect(availabilityTtlMs('12/05/2026', today)).toBe(HOT_TTL_MS);
    expect(availabilityTtlMs('2026-11-20', today)).toBe(HOT_TTL_MS);
  });
});
