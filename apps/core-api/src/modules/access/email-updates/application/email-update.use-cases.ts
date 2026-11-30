import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { EMAIL_UPDATE_REQUESTED, EmailUpdateRequestedV1Schema } from '@tripflix/contracts';
import { Transactional } from '@tripflix/db';
import type { CoreEnv } from '../../../../platform/env.js';
import { CORE_ENV } from '../../../../platform/tokens.js';
import { ACCESS_STORE, type AccessStore } from '../../auth/application/ports.js';
import {
  DEFAULT_EMAIL_UPDATE_CONTENT,
  EmailUpdateInputSchema,
  InvalidEmailTemplateError,
  EmailUpdateTemplateSchema,
  renderEmailUpdate,
  type EmailUpdateContent,
  type EmailUpdateTemplate,
} from '../domain/email-update.js';
import { EmailUpdateRepository } from '../infra/email-update.repository.js';

const OutgoingEmailSchema = EmailUpdateRequestedV1Schema.omit({ email: true });

@Injectable()
export class EmailUpdateUseCases {
  constructor(
    @Inject(EmailUpdateRepository) private readonly repository: EmailUpdateRepository,
    @Inject(ACCESS_STORE) private readonly access: AccessStore,
    @Inject(CORE_ENV) private readonly env: CoreEnv,
  ) {}

  async saveImage(base64: string): Promise<{ url: string }> {
    const bytes = Buffer.from(base64, 'base64');
    if (
      bytes.length < 4 ||
      bytes[0] !== 0xff ||
      bytes[1] !== 0xd8 ||
      bytes[2] !== 0xff ||
      bytes.at(-2) !== 0xff ||
      bytes.at(-1) !== 0xd9 ||
      bytes.toString('base64') !== base64
    ) {
      throw new BadRequestException('Tệp ảnh JPEG không hợp lệ.');
    }
    const hash = createHash('sha256').update(bytes).digest();
    hash[6] = (hash[6]! & 0x0f) | 0x80;
    hash[8] = (hash[8]! & 0x3f) | 0x80;
    const id = hash
      .subarray(0, 16)
      .toString('hex')
      .replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
    await this.repository.saveImage(id, base64);
    return { url: new URL('/email-images/' + id, this.env.WEB_APP_URL).href };
  }

  findImage(id: string): Promise<string | undefined> {
    return this.repository.findImage(id);
  }

  async getWorkspace() {
    const [drafts, publications] = await Promise.all([
      this.repository.listDrafts(),
      this.repository.listPublications(),
    ]);
    return {
      drafts: EmailUpdateTemplateSchema.options.map(
        (template) =>
          drafts.find((draft) => draft.template === template) ?? {
            template,
            version: null,
            content: DEFAULT_EMAIL_UPDATE_CONTENT[template],
            isPublished: false,
          },
      ),
      history: publications.map(mapPublication),
    };
  }

  async getPublicationPreview(
    id: string,
  ): Promise<{ subject: string; html: string; isReconstructed: boolean }> {
    const publication = await this.repository.findPublication(id);
    if (!publication) throw new NotFoundException('Không tìm thấy email đã phát hành.');
    const { subject, renderedHtml } = publication.content;
    if (renderedHtml !== undefined) return { subject, html: renderedHtml, isReconstructed: false };
    const { html } = renderEmailUpdate(publication.template, publication.content, this.env.WEB_APP_URL);
    return { subject, html, isReconstructed: true };
  }

  async saveDraft(
    template: EmailUpdateTemplate,
    content: EmailUpdateContent,
    expectedVersion: string | null,
  ) {
    const draftContent = { ...content };
    if (template === 'custom' && draftContent.customMarkdown !== undefined) delete draftContent.customHtml;
    const draft = await this.repository.saveDraft(template, randomUUID(), draftContent, expectedVersion);
    if (!draft) throw draftConflict();
    return { ...draft, isPublished: false };
  }

  preview(template: EmailUpdateTemplate, content: EmailUpdateContent) {
    try {
      const message = renderEmailUpdate(template, content, this.env.WEB_APP_URL);
      if (!OutgoingEmailSchema.safeParse(message).success) {
        throw new BadRequestException('Email sau khi định dạng vượt giới hạn gửi. Hãy rút gọn nội dung.');
      }
      return message;
    } catch (error) {
      if (error instanceof InvalidEmailTemplateError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  @Transactional('access')
  async sendTest(userId: string, template: EmailUpdateTemplate, content: EmailUpdateContent) {
    const recipient = await this.access.users.findById(userId);
    if (recipient?.status !== 'active' || !recipient.emailVerifiedAt) {
      throw new BadRequestException('Tài khoản quản trị cần có email đã xác thực để gửi thử.');
    }
    const message = this.preview(template, content);
    await this.access.outbox.add({
      type: EMAIL_UPDATE_REQUESTED,
      userId,
      payload: { ...message, subject: `[Gửi thử] ${message.subject}`, email: recipient.email },
    });
    return { accepted: true };
  }

  @Transactional('access')
  async publish(userId: string, template: EmailUpdateTemplate, version: string) {
    const draft = await this.repository.lockDraft(template);
    const existing = await this.repository.findPublication(version);
    if (existing?.template === template) return mapPublication(existing);
    if (!draft || draft.version !== version) {
      throw draftConflict();
    }
    const email = EmailUpdateInputSchema.safeParse({ template, content: draft.content });
    if (!email.success) {
      throw new BadRequestException('Hãy điền đầy đủ thông tin email trước khi phát hành.');
    }
    const message = this.preview(template, email.data.content);
    const recipientCount = await this.repository.enqueuePublication(message);
    if (recipientCount === 0) {
      throw new ConflictException('Chưa có người dùng đủ điều kiện nhận email cập nhật.');
    }
    const publication = await this.repository.recordPublication({
      id: version,
      template,
      content: { ...email.data.content, renderedHtml: message.html },
      publishedBy: userId,
      recipientCount,
    });
    return mapPublication(publication);
  }

  async getSubscription(userId: string) {
    return { isSubscribed: await this.repository.isSubscribed(userId) };
  }

  async setSubscription(userId: string, isSubscribed: boolean) {
    await this.repository.setSubscription(userId, isSubscribed);
    return { isSubscribed };
  }
}

function draftConflict(): ConflictException {
  return new ConflictException({
    code: 'email_update_draft_conflict',
    message: 'Bản nháp đã thay đổi. Hãy tải lại phiên bản mới nhất.',
  });
}

function mapPublication(publication: Awaited<ReturnType<EmailUpdateRepository['recordPublication']>>) {
  return {
    id: publication.id,
    template: publication.template,
    subject: publication.content.subject,
    publishedBy: publication.publishedBy,
    recipientCount: publication.recipientCount,
    publishedAt: publication.createdAt.toISOString(),
  };
}
