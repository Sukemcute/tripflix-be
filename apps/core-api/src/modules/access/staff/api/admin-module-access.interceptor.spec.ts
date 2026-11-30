import { ForbiddenException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import type { AdminModuleAccess } from '../application/admin-module-access.js';
import { DEFAULT_MODERATOR_MODULES, effectiveModules, type AdminModule } from '../domain/admin-modules.js';
import { AdminModuleAccessInterceptor } from './admin-module-access.interceptor.js';

describe('phân quyền module Admin', () => {
  it('gộp quyền riêng với quyền mặc định của vai trò và giữ cấu hình vai trò rỗng', () => {
    expect(effectiveModules(DEFAULT_MODERATOR_MODULES, ['/search-jobs', '/audit'])).toEqual([
      '/moderation',
      '/alerts',
      '/audit',
      '/search-jobs',
    ]);
    expect(effectiveModules([], [])).toEqual([]);
  });

  it('kiểm quyền theo tài khoản và chặn gọi trực tiếp vào module chưa cấp', async () => {
    const effective = vi.fn(async (id: string): Promise<AdminModule[]> =>
      id === 'granted' ? ['/search-jobs', '/alerts'] : ['/alerts'],
    );
    const interceptor = new AdminModuleAccessInterceptor({ effective } as unknown as AdminModuleAccess);
    const next = { handle: vi.fn(() => of(null)) };
    const check = (path: string, userId: string, group?: string, role = 'moderator') =>
      interceptor.intercept(
        {
          switchToHttp: () => ({ getRequest: () => ({ path, query: { group }, user: { role, userId } }) }),
        } as ExecutionContext,
        next,
      );
    const jobs = '/api/v1/admin/discovery/jobs';

    await expect(check(jobs, 'granted', 'search')).resolves.toBeDefined();
    await expect(check(jobs, 'other', 'search')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(check(jobs, 'granted', 'recommend')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(check('/api/v1/admin/moderation/stats', 'other')).resolves.toBeDefined();
    await expect(check('/api/v1/admin/moderation/queue', 'other')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(check('/api/V1/ADMIN/SEARCH/INDEX-HEALTH/', 'other')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(check(jobs, 'admin', 'recommend', 'superadmin')).resolves.toBeDefined();
    expect(next.handle).toHaveBeenCalledTimes(3);
  });
});
