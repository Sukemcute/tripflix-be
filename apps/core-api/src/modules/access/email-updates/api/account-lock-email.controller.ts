import { Body, Controller, Get, Header, HttpCode, Inject, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Roles } from '@tripflix/auth';
import { AccountLockEmailReasonSchema, type AccountLockEmailReason } from '@tripflix/contracts';
import { ZodBody } from '../../auth/api/http.js';
import {
  AccountLockEmailTemplates,
  AccountLockEmailTemplateSchema,
} from '../application/account-lock-email-templates.js';
import { EmailUpdatePreviewDto } from './email-update.dto.js';

class AccountLockEmailTemplateDto {
  @ApiProperty({ enum: AccountLockEmailReasonSchema.options, enumName: 'AccountLockEmailReason' })
  reason!: AccountLockEmailReason;

  @ApiProperty({ maxLength: 150 })
  subject!: string;

  @ApiProperty({ maxLength: 150 })
  heading!: string;

  @ApiProperty({ maxLength: 3000 })
  body!: string;
}

@ApiTags('account-lock-email')
@ApiBearerAuth()
@Roles('superadmin')
@Controller('admin/email-updates/account-lock')
export class AdminAccountLockEmailController {
  constructor(@Inject(AccountLockEmailTemplates) private readonly templates: AccountLockEmailTemplates) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: AccountLockEmailTemplateDto, isArray: true })
  list() {
    return this.templates.list();
  }

  @Put()
  @ApiBody({ type: AccountLockEmailTemplateDto })
  @ApiOkResponse({ type: AccountLockEmailTemplateDto })
  save(@Body(new ZodBody(AccountLockEmailTemplateSchema)) template: AccountLockEmailTemplateDto) {
    return this.templates.save(template);
  }

  @Post('preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiBody({ type: AccountLockEmailTemplateDto })
  @ApiOkResponse({ type: EmailUpdatePreviewDto })
  preview(@Body(new ZodBody(AccountLockEmailTemplateSchema)) template: AccountLockEmailTemplateDto) {
    const { html, subject } = this.templates.render(template, 'Người dùng Tripflix');
    return { html, subject };
  }
}
