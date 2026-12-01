import { foldVietnamese } from './name-search.js';

/** Username (@tên) công khai, duy nhất: 3–30 ký tự a-z 0-9 _ . , không bắt đầu hay kết thúc bằng dấu chấm. */
export const USERNAME_MIN = 3;
export const USERNAME_MAX = 30;
/** Cùng mẫu với ràng buộc ck_users_username trong database. */
export const USERNAME_PATTERN = /^[a-z0-9_][a-z0-9_.]{1,28}[a-z0-9_]$/;
export const USERNAME_TAKEN_MESSAGE = 'Tên người dùng này đã có người dùng';
/** Khi tên hiển thị không sinh được username (quá ngắn, toàn emoji, từ cấm). */
export const FALLBACK_USERNAME = 'user';

/**
 * Từ cấm: tên dễ bị dùng để giả làm hệ thống hay đội ngũ Tripflix. So khớp nguyên chữ.
 * Migration add_username có bản sao danh sách này; sửa ở đây thì không cần sửa migration đã merge.
 */
export const RESERVED_USERNAMES: ReadonlySet<string> = new Set([
  'admin', 'administrator', 'root', 'system', 'support', 'help', 'helpdesk', 'tripflix', 'tripflix_official',
  'tripflixofficial', 'tripi', 'official', 'moderator', 'mod', 'staff', 'security', 'api', 'www', 'mail',
  'null', 'undefined', 'me', 'settings', 'login', 'logout', 'register', 'signup', 'search', 'explore', 'about',
]);

/** Người dùng có thể gõ kèm @ hay chữ hoa: bỏ khoảng trắng hai đầu, bỏ @ đầu, về chữ thường. */
export function normalizeUsername(raw: string): string {
  return raw.trim().replace(/^@/, '').toLowerCase();
}

/** Lý do username không hợp lệ (tiếng Việt, hiện cho người dùng), hoặc null nếu hợp lệ. Chưa kiểm còn trống hay không. */
export function findUsernameProblem(username: string): string | null {
  if (username.length < USERNAME_MIN || username.length > USERNAME_MAX) {
    return `Tên người dùng dài ${USERNAME_MIN}–${USERNAME_MAX} ký tự`;
  }
  if (!/^[a-z0-9_.]+$/.test(username)) return 'Tên người dùng chỉ gồm chữ thường không dấu, số, dấu _ và dấu .';
  if (!USERNAME_PATTERN.test(username)) return 'Tên người dùng không được bắt đầu hay kết thúc bằng dấu chấm';
  if (RESERVED_USERNAMES.has(username)) return 'Tên người dùng này không được dùng';
  return null;
}

/** "Bảo Lê" → "bao_le". Mọi ký tự không phải a-z 0-9 thành một dấu _. Không sinh được thì FALLBACK_USERNAME. */
export function buildUsernameBase(displayName: string): string {
  const base = foldVietnamese(displayName)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, USERNAME_MAX);
  return base.length >= USERNAME_MIN && !RESERVED_USERNAMES.has(base) ? base : FALLBACK_USERNAME;
}

/** Ứng viên thứ n: n = 1 là chính base, sau đó bao_le2, bao_le3...; cắt base để vừa USERNAME_MAX. */
export function buildUsernameCandidate(base: string, n: number): string {
  return n <= 1 ? base : base.slice(0, USERNAME_MAX - String(n).length) + n;
}

const CANDIDATES_PER_ROUND = 20;

/**
 * Username trống đầu tiên trong base, base2, base3... `findTaken` trả các ứng viên đã có người dùng (một câu truy vấn mỗi
 * vòng 20 ứng viên). Chỉ là gợi ý: hai request cùng lúc có thể ra cùng tên, nơi ghi phải dựa vào ràng buộc unique.
 */
export async function pickFreeUsername(
  displayName: string,
  findTaken: (candidates: string[]) => Promise<ReadonlySet<string>>,
): Promise<string> {
  const base = buildUsernameBase(displayName);
  for (let start = 1; ; start += CANDIDATES_PER_ROUND) {
    const candidates = Array.from({ length: CANDIDATES_PER_ROUND }, (_, i) => buildUsernameCandidate(base, start + i));
    const taken = await findTaken(candidates);
    const free = candidates.find((c) => !taken.has(c));
    if (free) return free;
  }
}
