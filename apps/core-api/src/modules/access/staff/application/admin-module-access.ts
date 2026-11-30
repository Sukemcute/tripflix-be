import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { buildTransactionHostToken, Transactional, type ModuleTransactionHost } from '@tripflix/db';
import { and, eq } from 'drizzle-orm';
import { ACCESS_STORE, type AccessStore, type RequestMeta } from '../../auth/application/ports.js';
import { adminRoleModules, users } from '../../db/schema/index.js';
import { DEFAULT_MODERATOR_MODULES, effectiveModules, type AdminModule } from '../domain/admin-modules.js';

@Injectable()
export class AdminModuleAccess {
  constructor(
    @Inject(buildTransactionHostToken('access')) private readonly host: ModuleTransactionHost,
    @Inject(ACCESS_STORE) private readonly store: AccessStore,
  ) {}

  async effective(userId: string): Promise<AdminModule[]> {
    const [row] = await this.host.tx
      .select({ defaults: adminRoleModules.modules, additions: users.extraAdminModules })
      .from(users)
      .leftJoin(adminRoleModules, eq(adminRoleModules.role, users.role))
      .where(and(eq(users.id, userId), eq(users.role, 'moderator'), eq(users.status, 'active')));
    return row ? effectiveModules(row.defaults ?? DEFAULT_MODERATOR_MODULES, row.additions ?? []) : [];
  }

  async read(scope: string): Promise<readonly AdminModule[]> {
    if (scope === 'moderator') {
      const [row] = await this.host.tx
        .select()
        .from(adminRoleModules)
        .where(eq(adminRoleModules.role, scope));
      return row?.modules ?? DEFAULT_MODERATOR_MODULES;
    }
    const [row] = await this.host.tx
      .select({ modules: users.extraAdminModules })
      .from(users)
      .where(and(eq(users.id, scope), eq(users.role, 'moderator')));
    if (!row) throw new NotFoundException('Không tìm thấy tài khoản kiểm duyệt viên');
    return row.modules ?? [];
  }

  @Transactional('access')
  async save(scope: string, modules: AdminModule[], actorUserId: string, meta: RequestMeta): Promise<void> {
    if (scope === 'moderator') {
      await this.host.tx
        .insert(adminRoleModules)
        .values({ role: scope, modules })
        .onConflictDoUpdate({ target: adminRoleModules.role, set: { modules } });
    } else {
      const [row] = await this.host.tx
        .update(users)
        .set({ extraAdminModules: modules })
        .where(and(eq(users.id, scope), eq(users.role, 'moderator')))
        .returning({ id: users.id });
      if (!row) throw new NotFoundException('Không tìm thấy tài khoản kiểm duyệt viên');
    }
    await this.store.audit.record({
      action: 'staff.modules_updated',
      actorUserId,
      ...meta,
      meta: { scope, modules },
    });
  }
}
