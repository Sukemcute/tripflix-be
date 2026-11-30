import { accountModerationOutcome } from './account-moderation-outcome.js';

describe('chuyển quyết định kiểm duyệt sang chế tài tài khoản', () => {
  const confirmed = { action: 'remove', actorType: 'staff', reasonCode: 'HARASSMENT' } as const;
  const scam = { ...confirmed, reasonCode: 'SCAM' };

  it('giữ các lượt ẩn tạm và hệ thống khỏi lịch sử strike', () => {
    expect(accountModerationOutcome({ ...confirmed, action: 'hide' })).toBeUndefined();
    expect(accountModerationOutcome({ ...scam, actorType: 'system' })).toBeUndefined();
    expect(accountModerationOutcome({ ...confirmed, action: 'dismiss' })).toBeUndefined();
    expect(accountModerationOutcome({ ...confirmed, action: 'restore' })).toBe('restored');
  });

  it('chỉ phân loại nghiêm trọng khi superadmin gỡ đúng nhóm và nêu căn cứ', () => {
    expect(accountModerationOutcome(confirmed)).toBe('confirmed');
    expect(accountModerationOutcome({ ...scam, reasonDetail: 'Đã xác minh lừa đảo' })).toBe('confirmed');
    expect(accountModerationOutcome({ ...scam, actorIsSuperAdmin: true })).toBe('confirmed');
    expect(
      accountModerationOutcome({ ...scam, actorIsSuperAdmin: true, reasonDetail: 'Đã xác minh lừa đảo' }),
    ).toBe('severe');
  });
});
