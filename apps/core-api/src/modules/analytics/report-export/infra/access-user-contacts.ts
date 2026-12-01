import { Injectable } from '@nestjs/common';
import { AccessFacade } from '../../../access/index.js';
import type { UserContactLookup } from '../application/ports.js';

/** AccessFacade.getUserContacts nhận tối đa 100 id mỗi lần (email là dữ liệu cá nhân). */
const CONTACT_CHUNK = 100;

/** Cổng tra tên, email cho báo cáo xuất: gọi cửa đọc chính thức của module access, không đọc bảng của nó. */
@Injectable()
export class AccessUserContacts implements UserContactLookup {
  constructor(private readonly access: AccessFacade) {}

  async getContacts(userIds: readonly string[]): Promise<Map<string, { displayName: string; email: string }>> {
    const unique = [...new Set(userIds)];
    const found = new Map<string, { displayName: string; email: string }>();
    for (let i = 0; i < unique.length; i += CONTACT_CHUNK) {
      const chunk = await this.access.getUserContacts(unique.slice(i, i + CONTACT_CHUNK));
      for (const [id, contact] of chunk) found.set(id, { displayName: contact.displayName, email: contact.email });
    }
    return found;
  }
}
