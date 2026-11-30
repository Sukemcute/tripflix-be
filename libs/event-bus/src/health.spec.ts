import { describe, expect, it } from 'vitest';
import { busyMaxMsOf, compareStreamIds, CONSUMER_BUSY_MAX_MS, isConsumerActive } from './health.js';

describe('compareStreamIds', () => {
  it('so theo mili giây trước, rồi tới số thứ tự', () => {
    expect(compareStreamIds('1700000000000-0', '1700000000001-0')).toBeLessThan(0);
    expect(compareStreamIds('1700000000000-5', '1700000000000-12')).toBeLessThan(0);
    expect(compareStreamIds('1700000000000-12', '1700000000000-5')).toBeGreaterThan(0);
    expect(compareStreamIds('1700000000000-3', '1700000000000-3')).toBe(0);
  });

  it('so theo số, không theo chuỗi: "9-0" cũ hơn "10-0"', () => {
    expect(compareStreamIds('9-0', '10-0')).toBeLessThan(0);
    expect(compareStreamIds('5-9', '5-10')).toBeLessThan(0);
  });

  it('"0-0" (group chưa nhận gì) cũ hơn mọi id', () => {
    expect(compareStreamIds('0-0', '1-0')).toBeLessThan(0);
  });
});

describe('isConsumerActive', () => {
  const holding = (idleMs: number) => ({ name: 'replica', pending: 1, idleMs });

  it('mới gọi Redis thì còn sống, ở mọi group', () => {
    expect(isConsumerActive({ name: 'replica', pending: 0, idleMs: 5_000 }, 'core-analytics')).toBe(true);
  });

  it('giữ việc mà im quá 2 phút: group thường coi là chết, video-worker vẫn còn sống tới 15 phút', () => {
    expect(isConsumerActive(holding(3 * 60_000), 'core-analytics')).toBe(false);
    expect(isConsumerActive(holding(3 * 60_000), 'video-worker')).toBe(true);
    expect(isConsumerActive(holding(16 * 60_000), 'video-worker')).toBe(false);
  });

  it('không truyền group thì dùng ngưỡng mặc định', () => {
    expect(busyMaxMsOf()).toBe(CONSUMER_BUSY_MAX_MS);
    expect(isConsumerActive(holding(CONSUMER_BUSY_MAX_MS + 1))).toBe(false);
  });
});
