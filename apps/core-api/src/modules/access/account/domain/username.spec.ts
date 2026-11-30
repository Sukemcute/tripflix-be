import { describe, expect, it } from 'vitest';
import {
  FALLBACK_USERNAME,
  USERNAME_MAX,
  USERNAME_PATTERN,
  buildUsernameBase,
  buildUsernameCandidate,
  findUsernameProblem,
  normalizeUsername,
  pickFreeUsername,
} from './username.js';

describe('Username: kiểm tra hợp lệ', () => {
  it.each(['bao_le', 'bao.le', 'abc', '_x_', 'a'.repeat(30), 'le2005'])('%s hợp lệ', (u) => {
    expect(findUsernameProblem(u)).toBeNull();
  });

  it.each([
    ['ab', 'dài'],
    ['a'.repeat(31), 'dài'],
    ['Bao_le', 'chữ thường'],
    ['bảo_lê', 'chữ thường'],
    ['bao le', 'chữ thường'],
    ['bao-le', 'chữ thường'],
    ['.baole', 'dấu chấm'],
    ['baole.', 'dấu chấm'],
    ['admin', 'không được dùng'],
    ['tripflix', 'không được dùng'],
  ])('%s bị từ chối (%s)', (u, reason) => {
    expect(findUsernameProblem(u)).toContain(reason);
  });

  it('normalizeUsername bỏ @ đầu, khoảng trắng, chữ hoa', () => {
    expect(normalizeUsername('  @Bao_Le ')).toBe('bao_le');
  });
});

describe('Username: sinh từ tên hiển thị', () => {
  it.each([
    ['Bảo Lê', 'bao_le'],
    ['Đặng Thị Ánh', 'dang_thi_anh'],
    ['  Lê   Văn--Tám!! ', 'le_van_tam'],
    ['Nguyễn 2005', 'nguyen_2005'],
    ['🙂🙂', FALLBACK_USERNAME],
    ['Ý', FALLBACK_USERNAME],
    ['Admin', FALLBACK_USERNAME],
  ])('%s → %s', (name, expected) => {
    expect(buildUsernameBase(name)).toBe(expected);
  });

  it('tên dài bị cắt còn 30 ký tự và vẫn hợp lệ', () => {
    const base = buildUsernameBase('Nguyễn Hoàng Thị Phương Thảo Mai Anh');
    expect(base.length).toBe(USERNAME_MAX);
    expect(USERNAME_PATTERN.test(base)).toBe(true);
  });

  it('ứng viên thêm số, cắt base để không quá 30 ký tự', () => {
    expect(buildUsernameCandidate('bao_le', 1)).toBe('bao_le');
    expect(buildUsernameCandidate('bao_le', 2)).toBe('bao_le2');
    const long = 'a'.repeat(30);
    expect(buildUsernameCandidate(long, 12)).toBe(`${'a'.repeat(28)}12`);
  });

  it('pickFreeUsername bỏ qua tên đã có người dùng, kể cả sang vòng ứng viên sau', async () => {
    const taken = new Set(['bao_le', 'bao_le2']);
    const findTaken = async (c: string[]) => new Set(c.filter((x) => taken.has(x)));
    expect(await pickFreeUsername('Bảo Lê', findTaken)).toBe('bao_le3');

    for (let n = 1; n <= 25; n += 1) taken.add(buildUsernameCandidate('bao_le', n));
    expect(await pickFreeUsername('Bảo Lê', findTaken)).toBe('bao_le26');
  });
});
