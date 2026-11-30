import { Inject, Injectable } from '@nestjs/common';
import { ACCESS_STORE, type AccessStore } from './auth/application/ports.js';

const MAX_CONTACT_IDS = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Cửa duy nhất để module khác đọc dữ liệu access, gọi trong tiến trình (docs/11 §3.2). Chỉ đọc.
 * Module khác inject class này qua AccessModule, không đọc bảng của access.
 */
@Injectable()
export class AccessFacade {
  constructor(@Inject(ACCESS_STORE) private readonly store: AccessStore) {}

  /** Tên hiển thị công khai theo id người dùng. Id không hợp lệ hoặc không tồn tại thì không có trong Map. */
  async getDisplayNames(userIds: string[]): Promise<Map<string, string>> {
    const ids = [...new Set(userIds)].filter((id) => UUID.test(id));
    if (ids.length === 0) return new Map();
    const users = await this.store.users.findDisplayNamesByIds(ids);
    return new Map(users.map((u) => [u.id, u.displayName]));
  }

  /**
   * Tên, @tên và ảnh đại diện công khai theo id, cho thẻ bài (feed): thẻ mang sẵn ảnh để app không gọi /users/:id/avatar cho
   * từng tác giả. Ảnh chỉ có khi tài khoản đang hoạt động, giống GET /users/:id/avatar.
   */
  async getPublicAuthors(userIds: string[]): Promise<Map<string, PublicAuthor>> {
    const ids = [...new Set(userIds)].filter((id) => UUID.test(id));
    if (ids.length === 0) return new Map();
    const users = await this.store.users.findPublicAuthorsByIds(ids);
    return new Map(
      users.map((u) => [
        u.id,
        { displayName: u.displayName, username: u.username, avatarUrl: u.status === 'active' ? u.avatarUrl : null },
      ]),
    );
  }

  /** Tên, email đăng ký và ngày đăng ký theo id, cho trang admin theo dõi hành vi (TF177). Id không tồn tại thì không có trong Map. */
  async getUserContacts(userIds: string[]): Promise<Map<string, UserContact>> {
    // Email là dữ liệu cá nhân: mỗi lần tối đa 100 id để không kéo cả bảng (Dũng duyệt, #272).
    if (userIds.length > MAX_CONTACT_IDS) throw new RangeError(`getUserContacts nhận tối đa ${MAX_CONTACT_IDS} id`);
    const ids = [...new Set(userIds)].filter((id) => UUID.test(id));
    if (ids.length === 0) return new Map();
    const users = await this.store.users.findContactsByIds(ids);
    return new Map(
      users.map((u) => [u.id, { displayName: u.displayName, email: u.email, createdAt: u.createdAt }]),
    );
  }
}

export interface PublicAuthor {
  displayName: string;
  /** @tên công khai, duy nhất. */
  username: string;
  avatarUrl: string | null;
}

export interface UserContact {
  displayName: string;
  email: string;
  createdAt: Date;
}
