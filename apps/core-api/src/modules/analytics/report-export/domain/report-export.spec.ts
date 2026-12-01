import {
  EXPORT_RETRY_MAX_MS,
  InvalidExportRequestError,
  OPEN_PERIOD_REUSE_MS,
  csvCell,
  csvLine,
  dedupeKeyOf,
  exportFileNameOf,
  isClosedPeriod,
  normalizeExportRequest,
  retryDelayMs,
  reusableUntilOf,
  shouldGiveUp,
} from './report-export.js';

const now = new Date('2026-11-30T03:00:00Z'); // 10:00 ngày 30/11 giờ Việt Nam

describe('normalizeExportRequest (TF123)', () => {
  it('mặc định 7 ngày tới hôm nay giờ Việt Nam', () => {
    expect(normalizeExportRequest({ kind: 'booking_funnel' }, now)).toEqual({
      kind: 'booking_funnel',
      from: '2026-11-24',
      to: '2026-11-30',
    });
  });

  it('from sau to, hoặc quá 90 ngày: lỗi', () => {
    expect(() => normalizeExportRequest({ kind: 'ai_usage', from: '2026-11-10', to: '2026-11-01' }, now)).toThrow(
      InvalidExportRequestError,
    );
    expect(() => normalizeExportRequest({ kind: 'ai_usage', from: '2026-06-01', to: '2026-11-01' }, now)).toThrow(
      'Tối đa 90 ngày',
    );
  });

  it('synthetic lấy số dòng, mặc định 100.000', () => {
    expect(normalizeExportRequest({ kind: 'synthetic' }, now)).toEqual({ kind: 'synthetic', rows: 100_000 });
    expect(normalizeExportRequest({ kind: 'synthetic', rows: 5 }, now)).toEqual({ kind: 'synthetic', rows: 5 });
  });
});

describe('dedupeKeyOf', () => {
  it('cùng báo cáo cùng khoá, khác ngày hoặc khác loại thì khác khoá', () => {
    const a = dedupeKeyOf({ kind: 'booking_funnel', from: '2026-11-01', to: '2026-11-30' });
    expect(dedupeKeyOf({ kind: 'booking_funnel', from: '2026-11-01', to: '2026-11-30' })).toBe(a);
    expect(dedupeKeyOf({ kind: 'booking_funnel', from: '2026-11-02', to: '2026-11-30' })).not.toBe(a);
    expect(dedupeKeyOf({ kind: 'ai_usage', from: '2026-11-01', to: '2026-11-30' })).not.toBe(a);
  });
});

describe('dùng chung file đã xong', () => {
  const finishedAt = new Date('2026-11-30T03:05:00Z');
  const expiresAt = new Date('2026-12-07T03:05:00Z');

  it('kỳ đã đóng: dùng chung tới khi file hết hạn', () => {
    const closed = { kind: 'booking_funnel' as const, from: '2026-11-01', to: '2026-11-29' };
    expect(isClosedPeriod(closed, finishedAt)).toBe(true);
    expect(reusableUntilOf(closed, finishedAt, expiresAt)).toEqual(expiresAt);
  });

  it('kỳ có hôm nay: chỉ dùng chung 5 phút vì dữ liệu còn đổi', () => {
    const open = { kind: 'booking_funnel' as const, from: '2026-11-01', to: '2026-11-30' };
    expect(isClosedPeriod(open, finishedAt)).toBe(false);
    expect(reusableUntilOf(open, finishedAt, expiresAt).getTime()).toBe(finishedAt.getTime() + OPEN_PERIOD_REUSE_MS);
  });
});

describe('thử lại', () => {
  it('giãn gấp đôi, có trần', () => {
    expect([1, 2, 3].map(retryDelayMs)).toEqual([30_000, 60_000, 120_000]);
    expect(retryDelayMs(20)).toBe(EXPORT_RETRY_MAX_MS);
  });

  it('dừng ở lần thứ 5', () => {
    expect(shouldGiveUp(4)).toBe(false);
    expect(shouldGiveUp(5)).toBe(true);
  });
});

describe('CSV', () => {
  it('chặn công thức Excel ở chuỗi, không đổi số âm', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell(-5)).toBe('-5');
  });

  it('email bắt đầu bằng = hay + cũng bị vô hiệu như chuỗi khác', () => {
    expect(csvCell('=cmd@x.vn')).toBe("'=cmd@x.vn");
    expect(csvCell('+84901234567')).toBe("'+84901234567");
  });

  it('ngày giờ ghi theo giờ Việt Nam, qua nửa đêm UTC vẫn đúng ngày', () => {
    expect(csvCell(new Date('2026-11-30T20:15:09Z'))).toBe('2026-12-01 03:15:09');
  });

  it('bọc ngoặc khi có dấu phẩy, ngoặc kép, xuống dòng; null là ô trống', () => {
    expect(csvLine(['a,b', 'x"y', null, true, new Date('2026-11-30T00:00:00Z')])).toBe(
      '"a,b","x""y",,true,2026-11-30 07:00:00\r\n',
    );
  });

  it('tên file theo loại và kỳ', () => {
    expect(exportFileNameOf({ kind: 'ai_usage', from: '2026-11-01', to: '2026-11-30' })).toBe(
      'ai_usage_2026-11-01_2026-11-30.csv',
    );
  });
});
