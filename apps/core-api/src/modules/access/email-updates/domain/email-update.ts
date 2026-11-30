import { z } from 'zod';
import { renderEmailMarkdown } from './email-markdown.js';
import { escapeEmailHtml as escapeHtml, sanitizePastedEmail } from './pasted-email-html.js';

export const EmailUpdateTemplateSchema = z.enum(['feature', 'maintenance', 'custom']);
export type EmailUpdateTemplate = z.infer<typeof EmailUpdateTemplateSchema>;

export const MAX_CUSTOM_TEMPLATE_LENGTH = 12_000;
const HexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const EmailUpdateDraftContentSchema = z.object({
  subject: z
    .string()
    .trim()
    .max(150)
    .regex(/^[^\r\n]*$/),
  heading: z.string().trim().max(150),
  body: z.string().trim().max(4000),
  bodyFormat: z.literal('markdown').optional(),
  textColor: HexColorSchema,
  accentColor: HexColorSchema,
  buttonTextColor: HexColorSchema,
  buttonLabel: z.string().trim().max(60),
  buttonUrl: z.string().trim().max(500),
  customMarkdown: z.string().trim().max(MAX_CUSTOM_TEMPLATE_LENGTH).optional(),
  customHtml: z.string().trim().max(MAX_CUSTOM_TEMPLATE_LENGTH).optional(),
});

export const EmailUpdateContentSchema = EmailUpdateDraftContentSchema.extend({
  subject: EmailUpdateDraftContentSchema.shape.subject.min(1),
  heading: EmailUpdateDraftContentSchema.shape.heading.min(1),
  body: EmailUpdateDraftContentSchema.shape.body.min(1),
}).superRefine(({ buttonLabel, buttonUrl }, context) => {
  if (buttonLabel && !buttonUrl) {
    context.addIssue({ code: 'custom', path: ['buttonUrl'], message: 'Nhập liên kết cho nút' });
  }
  if (!buttonUrl) return;
  if (!buttonLabel) {
    context.addIssue({ code: 'custom', path: ['buttonLabel'], message: 'Nhập nhãn cho nút' });
  }
  const url = URL.parse(buttonUrl);
  if (!/^https?:\/\//i.test(buttonUrl) || !url || url.username || url.password) {
    context.addIssue({ code: 'custom', path: ['buttonUrl'], message: 'Liên kết phải dùng HTTP hoặc HTTPS' });
  }
});

const CompleteCustomEmailSchema = EmailUpdateDraftContentSchema.extend({
  subject: EmailUpdateDraftContentSchema.shape.subject.min(1),
}).refine((content) => Boolean(content.customMarkdown ?? content.customHtml), {
  path: ['customMarkdown'],
  message: 'Nhập nội dung Markdown cho mẫu email.',
});

export const EmailUpdateInputSchema = z.discriminatedUnion('template', [
  z.object({ template: z.literal('feature'), content: EmailUpdateContentSchema }),
  z.object({ template: z.literal('maintenance'), content: EmailUpdateContentSchema }),
  z.object({ template: z.literal('custom'), content: CompleteCustomEmailSchema }),
]);

export type EmailUpdateContent = z.infer<typeof EmailUpdateDraftContentSchema>;
export type EmailUpdatePublicationContent = EmailUpdateContent & { renderedHtml?: string };

const TRIPFLIX_ORANGE = '#BC331E';
const TRIPFLIX_GREEN = '#006C63';
const TRIPFLIX_ORANGE_SURFACE = '#FFF7F2';
const TRIPFLIX_GREEN_SURFACE = '#E7F7F4';

export const DEFAULT_EMAIL_UPDATE_CONTENT: Record<EmailUpdateTemplate, EmailUpdateContent> = {
  feature: {
    subject: '',
    heading: '',
    body: '',
    buttonLabel: '',
    buttonUrl: '',
    textColor: '#18242B',
    accentColor: TRIPFLIX_ORANGE,
    buttonTextColor: '#FFFFFF',
  },
  maintenance: {
    subject: '',
    heading: '',
    body: '',
    buttonLabel: '',
    buttonUrl: '',
    textColor: '#18242B',
    accentColor: TRIPFLIX_GREEN,
    buttonTextColor: '#FFFFFF',
  },
  custom: {
    subject: '',
    heading: '',
    body: '',
    buttonLabel: '',
    buttonUrl: '',
    customMarkdown: '',
    textColor: '#18242B',
    accentColor: TRIPFLIX_ORANGE,
    buttonTextColor: '#FFFFFF',
  },
};

const EMAIL_META =
  '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">';
export class InvalidEmailTemplateError extends Error {}

export function renderEmailUpdate(
  template: EmailUpdateTemplate,
  content: EmailUpdateContent,
  webAppUrl: string,
): { subject: string; html: string; text: string } {
  const {
    content: {
      subject,
      heading,
      body,
      bodyFormat,
      textColor,
      accentColor,
      buttonTextColor,
      buttonLabel,
      buttonUrl,
      customHtml,
      customMarkdown,
    },
  } = EmailUpdateInputSchema.parse({ template, content });
  const settingsUrl = new URL('/account?tab=email-updates', webAppUrl).href;
  const logoUrl = new URL('/brand/tripflix-email-logo.png', webAppUrl);
  const emailCsp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: ${escapeHtml(logoUrl.origin)}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`;
  const logo = `<img src="${escapeHtml(logoUrl.href)}" alt="Tripflix" width="150" height="45" style="display:inline-block;max-width:100%;height:auto;vertical-align:middle" referrerpolicy="no-referrer">`;
  const settingsLink = `Bạn có thể <a style="color:${TRIPFLIX_GREEN}" href="${escapeHtml(settingsUrl)}">hủy đăng ký email cập nhật</a> trong tài khoản Tripflix.`;
  const unsubscribeText = `Hủy đăng ký email cập nhật — ${settingsUrl}`;
  if (template === 'custom') {
    // Bản nháp đã lưu trước khi có Markdown vẫn đọc được.
    const rendered =
      customMarkdown === undefined
        ? sanitizePastedEmail(customHtml ?? '')
        : renderEmailMarkdown(customMarkdown, logoUrl.origin);
    if (!rendered.text && !('hasImage' in rendered && rendered.hasImage)) {
      throw new InvalidEmailTemplateError('Mẫu email cần có nội dung có thể hiển thị.');
    }
    return {
      subject,
      html: `<!doctype html><html lang="vi"><head>${EMAIL_META}${emailCsp}<title>${escapeHtml(subject)}</title></head><body><main style="max-width:600px;margin:0 auto;padding:24px 16px;color:#18242B;font:16px/1.6 Arial,sans-serif;overflow-wrap:anywhere"><div style="margin:0 0 20px">${logo}</div>${rendered.html}<p style="margin:24px 0 0;border-top:1px solid #E2E8F0;padding-top:12px;color:#18242B;font:13px Arial,sans-serif">${settingsLink}</p></main></body></html>`,
      text: `${rendered.text || subject}\n\n${unsubscribeText}`,
    };
  }
  const renderedBody =
    bodyFormat === 'markdown'
      ? renderEmailMarkdown(body, logoUrl.origin)
      : { html: `<p style="margin:0">${escapeHtml(body).replace(/\r\n|\r|\n/g, '<br>')}</p>`, text: body };
  if (!renderedBody.text)
    throw new InvalidEmailTemplateError('Nội dung email cần có nội dung có thể hiển thị.');
  const isFeature = template === 'feature';
  const paper = isFeature ? TRIPFLIX_ORANGE_SURFACE : TRIPFLIX_GREEN_SURFACE;
  const brandColor = isFeature ? TRIPFLIX_GREEN : TRIPFLIX_ORANGE;
  const label = isFeature ? 'Tính năng mới' : 'Bảo trì hệ thống';
  const button = buttonUrl
    ? `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:24px 0"><tr><td bgcolor="${accentColor}" style="border-radius:8px"><a href="${escapeHtml(buttonUrl)}" style="display:inline-block;padding:12px 20px;color:${buttonTextColor};font-weight:bold;text-decoration:none">${escapeHtml(buttonLabel)}</a></td></tr></table>`
    : '';
  const html = [
    `<!doctype html><html lang="vi"><head>${EMAIL_META}${emailCsp}`,
    `<title>${escapeHtml(subject)}</title></head><body style="margin:0;background:${paper};color:${textColor};font:16px/1.6 Arial,sans-serif">`,
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" style="padding:24px 12px">',
    `<table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;table-layout:fixed;background:#FFFFFF;border-top:6px solid ${accentColor};overflow-wrap:anywhere">`,
    `<tr><td style="padding:24px;border-bottom:1px solid #E2E8F0;text-align:${isFeature ? 'center' : 'left'}">${logo}`,
    `<p style="margin:4px 0 0;font-size:14px;font-weight:700;color:${brandColor}">${label}</p></td></tr>`,
    `<tr><td style="padding:24px"><h1 style="margin:0 0 16px;line-height:1.3;font-size:26px">${escapeHtml(heading)}</h1>`,
    `${renderedBody.html}${button}</td></tr>`,
    `<tr><td style="padding:16px 24px;border-top:1px solid #E2E8F0;font-size:13px">${settingsLink}</td></tr>`,
    '</table></td></tr></table></body></html>',
  ].join('\n');
  const text = [
    'Tripflix · ' + label,
    heading,
    renderedBody.text,
    ...(buttonUrl ? [`${buttonLabel} — ${buttonUrl}`] : []),
    unsubscribeText,
  ].join('\n\n');
  return { subject, html, text };
}
