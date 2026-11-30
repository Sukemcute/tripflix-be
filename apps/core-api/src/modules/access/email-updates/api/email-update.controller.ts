import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  StreamableFile,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Authenticated, CurrentUser, Roles, type AuthUser } from '@tripflix/auth';
import { IDEMPOTENCY_HEADER, Idempotent } from '@tripflix/idempotency';
import type { z } from 'zod';
import { ZodBody } from '../../auth/api/http.js';
import { EmailUpdateUseCases } from '../application/email-update.use-cases.js';
import { EmailUpdateInputSchema } from '../domain/email-update.js';
import {
  EmailImageUrlDto,
  EmailUpdateAcceptedDto,
  UploadEmailImageDto,
  UploadEmailImageSchema,
  EmailUpdateDraftDto,
  EmailUpdateInputDto,
  EmailUpdatePreviewDto,
  EmailUpdatePublicationDto,
  EmailUpdatePublicationPreviewDto,
  EmailUpdateSubscriptionDto,
  EmailUpdateSubscriptionSchema,
  EmailUpdateWorkspaceDto,
  PublishEmailUpdateDto,
  PublishEmailUpdateSchema,
  SaveEmailUpdateDraftDto,
  SaveEmailUpdateDraftSchema,
} from './email-update.dto.js';

const IDEMPOTENCY_KEY_HEADER = { name: IDEMPOTENCY_HEADER, required: true };

@ApiTags('email-updates')
@ApiBearerAuth()
@Roles('superadmin')
@Controller('admin/email-updates')
export class AdminEmailUpdateController {
  constructor(@Inject(EmailUpdateUseCases) private readonly updates: EmailUpdateUseCases) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: EmailUpdateWorkspaceDto })
  getWorkspace() {
    return this.updates.getWorkspace();
  }

  @Get('history/:id/preview')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: EmailUpdatePublicationPreviewDto })
  getPublicationPreview(@Param('id', ParseUUIDPipe) id: string) {
    return this.updates.getPublicationPreview(id);
  }

  @Post('images')
  @HttpCode(200)
  @Idempotent()
  @ApiHeader(IDEMPOTENCY_KEY_HEADER)
  @ApiBody({ type: UploadEmailImageDto })
  @ApiOkResponse({ type: EmailImageUrlDto })
  uploadImage(@Body(new ZodBody(UploadEmailImageSchema)) body: UploadEmailImageDto) {
    return this.updates.saveImage(body.base64);
  }

  @Put('draft')
  @Idempotent()
  @ApiHeader(IDEMPOTENCY_KEY_HEADER)
  @ApiBody({ type: SaveEmailUpdateDraftDto })
  @ApiOkResponse({ type: EmailUpdateDraftDto })
  saveDraft(@Body(new ZodBody(SaveEmailUpdateDraftSchema)) body: z.infer<typeof SaveEmailUpdateDraftSchema>) {
    return this.updates.saveDraft(body.template, body.content, body.expectedVersion);
  }

  @Post('preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiBody({ type: EmailUpdateInputDto })
  @ApiOkResponse({ type: EmailUpdatePreviewDto })
  preview(@Body(new ZodBody(EmailUpdateInputSchema)) body: z.infer<typeof EmailUpdateInputSchema>) {
    const { subject, html } = this.updates.preview(body.template, body.content);
    return { subject, html };
  }

  @Post('test')
  @HttpCode(202)
  @Idempotent()
  @ApiHeader(IDEMPOTENCY_KEY_HEADER)
  @ApiBody({ type: EmailUpdateInputDto })
  @ApiAcceptedResponse({ type: EmailUpdateAcceptedDto })
  sendTest(
    @CurrentUser() user: AuthUser,
    @Body(new ZodBody(EmailUpdateInputSchema)) body: z.infer<typeof EmailUpdateInputSchema>,
  ) {
    return this.updates.sendTest(user.userId, body.template, body.content);
  }

  @Post('publish')
  @HttpCode(202)
  @Idempotent()
  @ApiHeader(IDEMPOTENCY_KEY_HEADER)
  @ApiBody({ type: PublishEmailUpdateDto })
  @ApiAcceptedResponse({ type: EmailUpdatePublicationDto })
  publish(
    @CurrentUser() user: AuthUser,
    @Body(new ZodBody(PublishEmailUpdateSchema)) body: z.infer<typeof PublishEmailUpdateSchema>,
  ) {
    return this.updates.publish(user.userId, body.template, body.version);
  }
}

@ApiTags('email-update-images')
@Controller('email-update-images')
export class EmailUpdateImagesController {
  constructor(@Inject(EmailUpdateUseCases) private readonly updates: EmailUpdateUseCases) {}

  @Get(':id')
  @Header('Cache-Control', 'public, max-age=86400, immutable')
  async getImage(@Param('id', ParseUUIDPipe) id: string) {
    const base64 = await this.updates.findImage(id);
    if (!base64) throw new NotFoundException();
    return new StreamableFile(Buffer.from(base64, 'base64'), { type: 'image/jpeg' });
  }
}

@ApiTags('email-updates')
@ApiBearerAuth()
@Authenticated()
@Controller('auth/me/email-updates')
export class EmailUpdateSubscriptionController {
  constructor(@Inject(EmailUpdateUseCases) private readonly updates: EmailUpdateUseCases) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: EmailUpdateSubscriptionDto })
  getSubscription(@CurrentUser() user: AuthUser) {
    return this.updates.getSubscription(user.userId);
  }

  @Put()
  @Idempotent()
  @ApiHeader(IDEMPOTENCY_KEY_HEADER)
  @ApiBody({ type: EmailUpdateSubscriptionDto })
  @ApiOkResponse({ type: EmailUpdateSubscriptionDto })
  setSubscription(
    @CurrentUser() user: AuthUser,
    @Body(new ZodBody(EmailUpdateSubscriptionSchema)) body: z.infer<typeof EmailUpdateSubscriptionSchema>,
  ) {
    return this.updates.setSubscription(user.userId, body.isSubscribed);
  }
}
