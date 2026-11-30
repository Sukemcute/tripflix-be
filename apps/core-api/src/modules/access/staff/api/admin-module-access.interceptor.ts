import {
  ForbiddenException,
  Inject,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { AuthUser } from '@tripflix/auth';
import type { Request } from 'express';
import { AdminModuleAccess } from '../application/admin-module-access.js';
import { requiredModules } from '../domain/admin-modules.js';

@Injectable()
export class AdminModuleAccessInterceptor implements NestInterceptor {
  constructor(@Inject(AdminModuleAccess) private readonly access: AdminModuleAccess) {}

  async intercept(context: ExecutionContext, next: CallHandler) {
    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    if (req.user?.role === 'moderator') {
      const required = requiredModules(req.path, req.query.group);
      if (required.length) {
        const modules = await this.access.effective(req.user.userId);
        if (!required.some((module) => modules.includes(module))) {
          throw new ForbiddenException('Bạn chưa được cấp quyền truy cập module này');
        }
      }
    }
    return next.handle();
  }
}
