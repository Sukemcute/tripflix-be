import type { Role } from '@tripflix/contracts';
import type { AvatarDecor } from '../../account/domain/avatar-decor.js';
import type { UserRecord } from './ports.js';

/** Phần thông tin người dùng được trả ra API; không bao giờ có password_hash. */
export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  username: string;
  role: Role;
  createdAt: string;
}

export function mapPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    username: user.username,
    role: user.role,
    createdAt: user.createdAt.toISOString(),
  };
}

/** Hồ sơ của chính người đang đăng nhập (GET/PATCH /auth/me): thêm thông tin cá nhân, không dùng cho danh sách nhân viên. */
export interface MyProfile extends PublicUser {
  /** Đã xác thực email (TF05D); chưa thì không đăng bài, bình luận được. */
  emailVerified: boolean;
  phone: string | null;
  dateOfBirth: string | null;
  gender: UserRecord['personal']['gender'];
  nationality: string | null;
  avatarUrl: string | null;
  avatarDecor: AvatarDecor | null;
}

export function mapMyProfile(user: UserRecord): MyProfile {
  return { ...mapPublicUser(user), emailVerified: user.emailVerifiedAt !== null, ...user.personal, avatarUrl: user.avatarUrl, avatarDecor: user.avatarDecor };
}
