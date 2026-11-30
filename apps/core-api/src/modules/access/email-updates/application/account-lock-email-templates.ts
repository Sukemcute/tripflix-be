import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  AccountLockEmailReasonSchema,
  EmailUpdateRequestedV1Schema,
  type AccountLockEmailReason,
} from '@tripflix/contracts';
import { buildTransactionHostToken, type ModuleTransactionHost } from '@tripflix/db';
import { z } from 'zod';
import { DEFAULT_WEB_APP_URL, type CoreEnv } from '../../../../platform/env.js';
import { CORE_ENV } from '../../../../platform/tokens.js';
import { accountLockEmailTemplates } from '../../db/schema/index.js';
import { renderEmailMarkdown } from '../domain/email-markdown.js';
import { escapeEmailHtml } from '../domain/pasted-email-html.js';

export const AccountLockEmailTemplateSchema = z.object({
  reason: AccountLockEmailReasonSchema,
  subject: z
    .string()
    .trim()
    .min(1)
    .max(150)
    .regex(/^[^\r\n]*$/),
  heading: z.string().trim().min(1).max(150),
  body: z.string().trim().min(1).max(3000),
});
type AccountLockEmailTemplate = z.infer<typeof AccountLockEmailTemplateSchema>;
const messageSchema = EmailUpdateRequestedV1Schema.omit({ email: true });

const reasonText: Record<AccountLockEmailReason, string> = {
  comment_flood: 'Tài khoản của bạn đã gửi quá nhiều bình luận trong thời gian ngắn.',
  repeated_profanity: 'Tài khoản của bạn đã nhiều lần dùng từ ngữ tục tĩu trong bình luận.',
};
const defaultContent = {
  subject: 'Tài khoản Tripflix của bạn đã bị khóa',
  heading: 'Tài khoản đã bị khóa',
  body: 'Các phiên đăng nhập đã bị thu hồi. Bạn có thể đăng nhập lại sau khi quản trị viên mở khóa tài khoản.',
};
const supportEmail = 'tripflixandgo@gmail.com';
const dateFormat = new Intl.DateTimeFormat('vi-VN', {
  dateStyle: 'short',
  timeStyle: 'short',
  timeZone: 'Asia/Ho_Chi_Minh',
});

interface ModerationNotice {
  kind: 'cooldown' | 'strike' | 'ban';
  reason: string;
  until?: Date;
  strikeExpiresAt?: Date;
  decisionId?: string;
  severe?: boolean;
  templateReason?: AccountLockEmailReason;
}

@Injectable()
export class AccountLockEmailTemplates {
  constructor(
    @Inject(buildTransactionHostToken('access')) private readonly host: ModuleTransactionHost,
    @Inject(CORE_ENV) private readonly env: CoreEnv,
  ) {}

  async list(): Promise<AccountLockEmailTemplate[]> {
    const saved = await this.host.tx.select().from(accountLockEmailTemplates);
    return AccountLockEmailReasonSchema.options.map((reason) => ({
      ...(saved.find((row) => row.reason === reason) ?? defaultContent),
      reason,
    }));
  }

  async save(template: AccountLockEmailTemplate): Promise<AccountLockEmailTemplate> {
    this.render(template, 'Người dùng Tripflix');
    const { reason, ...content } = template;
    await this.host.tx.insert(accountLockEmailTemplates).values(template).onConflictDoUpdate({
      target: accountLockEmailTemplates.reason,
      set: content,
    });
    return template;
  }

  async renderNotice(notice: ModerationNotice, displayName: string) {
    const templateReason = notice.templateReason ?? 'comment_flood';
    if (notice.kind === 'ban') {
      const template = notice.templateReason
        ? (await this.list()).find((entry) => entry.reason === templateReason)
        : undefined;
      return this.render(template ?? { ...defaultContent, reason: templateReason }, displayName, notice);
    }
    const heading =
      notice.kind === 'cooldown' ? 'Bình luận tạm thời bị hạn chế' : 'Tài khoản đã nhận một strike';
    const body =
      notice.kind === 'cooldown'
        ? 'Bạn vẫn có thể đăng nhập và sử dụng các tính năng khác của Tripflix.'
        : 'Tripflix đã xác nhận một vi phạm quy định cộng đồng.';
    return this.render(
      { reason: templateReason, subject: heading + ' trên Tripflix', heading, body },
      displayName,
      notice,
    );
  }

  render(template: AccountLockEmailTemplate, displayName: string, notice?: ModerationNotice) {
    const { subject, heading, body, reason } = template;
    const origin = new URL(this.env.WEB_APP_URL ?? DEFAULT_WEB_APP_URL).origin;
    const content = renderEmailMarkdown(body, origin);
    if (!content.text) throw new BadRequestException('Nhập nội dung email có thể hiển thị.');
    const greeting = `Chào ${displayName},`;
    const reasonLine = notice?.reason ?? reasonText[reason];
    const locked = !notice || notice.kind === 'ban';
    const duration = locked
      ? 'Thời hạn khóa: Không có ngày hết hạn tự động. Quản trị viên có thể mở khóa sau khi xem xét.'
      : notice?.until
        ? `Quyền bình luận được khôi phục lúc ${dateFormat.format(notice.until)} (giờ Việt Nam).`
        : 'Quyết định này không đặt thêm thời hạn chặn bình luận.';
    const reviewLink = `${origin}/account/moderation${notice?.decisionId ? `#decision-${notice.decisionId}` : ''}`;
    const appeal = notice?.decisionId
      ? locked
        ? `Để khiếu nại trong 30 ngày, gửi mã quyết định ${notice.decisionId} và lý do đến ${supportEmail} từ email đăng ký.`
        : `Trong 30 ngày, mở ${reviewLink}, chọn quyết định ${notice.decisionId} và gửi khiếu nại. Bạn cũng có thể liên hệ ${supportEmail} từ email đăng ký.`
      : `Nếu cho rằng hệ thống xử lý nhầm, hãy gửi email đến ${supportEmail} từ địa chỉ đã đăng ký.`;
    const escalation =
      notice?.kind === 'ban'
        ? notice.severe
          ? 'Quyết định này xác nhận một vi phạm nghiêm trọng.'
          : 'Vi phạm mới xảy ra sau khi thời hạn chặn bình luận trước đã kết thúc.'
        : '';
    const strikeExpiry = notice?.strikeExpiresAt
      ? `Strike hết hiệu lực lúc ${dateFormat.format(notice.strikeExpiresAt)} (giờ Việt Nam).`
      : '';
    const details = [reasonLine, escalation, duration, strikeExpiry].filter(Boolean);
    const reviewUrl = escapeEmailHtml(reviewLink);
    const policyUrl = `${origin}/chinh-sach-kiem-duyet`;
    const appealHtml = escapeEmailHtml(appeal)
      .replace(reviewUrl, `<a href="${reviewUrl}">Tài khoản → Kiểm duyệt</a>`)
      .replace(supportEmail, `<a href="mailto:${supportEmail}">${supportEmail}</a>`);
    const message = messageSchema.safeParse({
      subject,
      text: [
        greeting,
        heading,
        ...details,
        appeal,
        content.text,
        `Kiểm duyệt và khiếu nại trên Tripflix — ${policyUrl}`,
        'Đội ngũ Tripflix',
      ].join('\n\n'),
      html: [
        '<!doctype html><html lang="vi"><head><meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width,initial-scale=1">',
        `<title>${escapeEmailHtml(subject)}</title></head>`,
        '<body style="margin:0;background:#FFF7F2;font:16px/1.6 Arial,sans-serif;color:#18242B">',
        '<main style="max-width:560px;margin:24px auto;padding:24px;background:#fff;border-top:5px solid #BC331E;overflow-wrap:anywhere">',
        '<p style="font-weight:bold;color:#006C63">Tripflix</p>',
        `<h1 style="font-size:26px;line-height:1.3">${escapeEmailHtml(heading)}</h1>`,
        `<p>${escapeEmailHtml(greeting)}</p>`,
        ...details.map((line) => `<p>${escapeEmailHtml(line)}</p>`),
        `<p>${appealHtml}</p>`,
        content.html,
        `<p><a href="${escapeEmailHtml(policyUrl)}">Kiểm duyệt và khiếu nại trên Tripflix</a></p>`,
        '<p>Đội ngũ Tripflix</p></main></body></html>',
      ].join(''),
    });
    if (!message.success) throw new BadRequestException('Email vượt giới hạn gửi. Hãy rút gọn nội dung.');
    return message.data;
  }
}
