import { Body, Controller, Get, Header, Inject, Param, Put, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiParam, ApiProperty, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '@tripflix/auth';
import type { Request } from 'express';
import { z } from 'zod';
import { readRequestMeta, ZodBody } from '../../auth/api/http.js';
import { AdminModuleAccess } from '../application/admin-module-access.js';
import { ADMIN_MODULES, type AdminModule } from '../domain/admin-modules.js';

const scopeSchema = z.union([z.literal('moderator'), z.uuid()]);
const modulesSchema = z.strictObject({ modules: z.array(z.enum(ADMIN_MODULES)).max(ADMIN_MODULES.length) });

export class AdminModulesDto {
  @ApiProperty({ enum: ADMIN_MODULES, enumName: 'AdminModule', isArray: true })
  modules!: AdminModule[];
}

@ApiTags('Admin Module Access')
@ApiBearerAuth()
@Controller('admin/module-access')
export class AdminModuleAccessController {
  constructor(@Inject(AdminModuleAccess) private readonly access: AdminModuleAccess) {}

  @Get()
  @Roles('moderator', 'superadmin')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: AdminModulesDto })
  async getEffective(@CurrentUser() user: AuthUser) {
    return { modules: user.role === 'superadmin' ? ADMIN_MODULES : await this.access.effective(user.userId) };
  }

  @Get(':scope')
  @Roles('superadmin')
  @Header('Cache-Control', 'no-store')
  @ApiParam({ name: 'scope', description: 'Vai trò moderator hoặc UUID tài khoản kiểm duyệt viên' })
  @ApiOkResponse({ type: AdminModulesDto })
  async getConfig(@Param('scope', new ZodBody(scopeSchema)) scope: string) {
    return { modules: await this.access.read(scope) };
  }

  @Put(':scope')
  @Roles('superadmin')
  @ApiParam({ name: 'scope', description: 'Vai trò moderator hoặc UUID tài khoản kiểm duyệt viên' })
  @ApiBody({ type: AdminModulesDto })
  @ApiOkResponse({ type: AdminModulesDto })
  async putConfig(
    @Param('scope', new ZodBody(scopeSchema)) scope: string,
    @Body(new ZodBody(modulesSchema)) body: AdminModulesDto,
    @CurrentUser() actor: AuthUser,
    @Req() req: Request,
  ) {
    const modules = [...new Set(body.modules)];
    await this.access.save(scope, modules, actor.userId, readRequestMeta(req));
    return { modules };
  }
}
