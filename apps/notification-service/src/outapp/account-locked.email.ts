import type { AccessUserLockEmailRequestedV1 } from '@tripflix/contracts';
import { escapeHtml, renderEmailShell } from './html.js';
import type { EmailMessage } from './mailer.js';

const LOCK_REASONS: Record<AccessUserLockEmailRequestedV1['reason'], string> = {
  comment_flood: 'Tài khoản của bạn đã gửi quá nhiều bình luận trong thời gian ngắn.',
  repeated_profanity: 'Tài khoản của bạn đã nhiều lần dùng từ ngữ tục tĩu trong bình luận.',
};

export function buildAccountLockedEmail(payload: AccessUserLockEmailRequestedV1): EmailMessage {
  const heading = 'Tài khoản Tripflix của bạn đã bị khóa';
  const explanation = `Tripflix đã tự động khóa tài khoản của bạn. ${LOCK_REASONS[payload.reason]}`;
  const access =
    'Các phiên đăng nhập đã bị thu hồi. Bạn có thể đăng nhập lại sau khi quản trị viên mở khóa tài khoản.';
  const content = [
    `<p>Chào <strong>${escapeHtml(payload.displayName)}</strong>,</p>`,
    `<p>${escapeHtml(explanation)}</p>`,
    `<p>${escapeHtml(access)}</p>`,
  ].join('\n');

  return {
    to: payload.email,
    subject: heading,
    text: [`Chào ${payload.displayName},`, explanation, access, 'Đội ngũ Tripflix'].join('\n\n'),
    html: renderEmailShell({
      title: heading,
      badge: { text: 'THÔNG BÁO TÀI KHOẢN', bg: '#FFF0EB', color: '#BC331E' },
      heading,
      content,
      footerNote: 'Email tự động gửi đến địa chỉ đã đăng ký tài khoản Tripflix của bạn.',
    }),
  };
}
