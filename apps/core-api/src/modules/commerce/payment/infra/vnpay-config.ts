import { z } from 'zod';
import type { VnpayConfig } from '../application/vnpay.use-cases.js';
import { VNPAY_DEFAULT_API_URL } from './vnpay-refund-gateway.js';

export const VNPAY_SANDBOX_PAYMENT_URL = 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html';

// VNPay có hai tên miền sandbox: merchant đăng ký trước 30/11/2026 dùng sandbox.vnpayment.vn, merchant mới dùng sandbox.vnpaytest.vn.
const SANDBOX_HOSTS = ['sandbox.vnpayment.vn', 'vnpaytest.vn'];

const OptionalVnpayUrlSchema = z.preprocess((value) => (value === '' ? undefined : value), z.url().optional());

const VnpayEnvSchema = z.object({
  NODE_ENV: z.string().optional(),
  VNPAY_TMN_CODE: z.string().optional(),
  VNPAY_HASH_SECRET: z.string().optional(),
  VNPAY_PAYMENT_URL: OptionalVnpayUrlSchema,
  VNPAY_RETURN_URL: z.url().default('http://localhost:3000/api/payments/vnpay/return'),
  VNPAY_API_URL: OptionalVnpayUrlSchema,
  VNPAY_ALLOW_SANDBOX: z.preprocess((value) => (value === '' ? undefined : value), z.enum(['true', 'false']).optional()),
});

export interface VnpayConfigLogger {
  warn(message: string): void;
}

export function isSandboxVnpayHost(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '').toLowerCase();
  return SANDBOX_HOSTS.some((sandboxHost) => host === sandboxHost || host.endsWith(`.${sandboxHost}`));
}

function isHttpsUrl(value: string): boolean {
  return new URL(value).protocol === 'https:';
}

/**
 * Đọc cấu hình VNPay từ env; trả null thì các endpoint VNPay báo chưa cấu hình.
 * Production chỉ nhận cổng thật. Muốn demo sandbox trên production phải bật rõ VNPAY_ALLOW_SANDBOX=true,
 * và khi đó chỉ nhận URL sandbox, không trộn với cổng thật.
 */
export function loadVnpayConfig(source: Record<string, unknown>, logger: VnpayConfigLogger): VnpayConfig | null {
  const env = VnpayEnvSchema.parse(source);
  if (!env.VNPAY_TMN_CODE || !env.VNPAY_HASH_SECRET) return null;
  const paymentUrl = env.VNPAY_PAYMENT_URL ?? VNPAY_SANDBOX_PAYMENT_URL;
  const apiUrl = env.VNPAY_API_URL ?? VNPAY_DEFAULT_API_URL;
  const config: VnpayConfig = { tmnCode: env.VNPAY_TMN_CODE, hashSecret: env.VNPAY_HASH_SECRET, paymentUrl, returnUrl: env.VNPAY_RETURN_URL, apiUrl };
  if (env.NODE_ENV !== 'production') return config;

  const isSandboxAllowed = env.VNPAY_ALLOW_SANDBOX === 'true';
  if (!isSandboxAllowed && (!env.VNPAY_PAYMENT_URL || !env.VNPAY_API_URL)) {
    logger.warn('VNPay tắt: production thiếu VNPAY_PAYMENT_URL hoặc VNPAY_API_URL.');
    return null;
  }
  const urls = [paymentUrl, apiUrl];
  if (!urls.every(isHttpsUrl)) {
    logger.warn('VNPay tắt: production cần VNPAY_PAYMENT_URL và VNPAY_API_URL dạng HTTPS.');
    return null;
  }
  const sandboxCount = urls.filter((url) => isSandboxVnpayHost(new URL(url).hostname)).length;
  if (sandboxCount === 0) return config;
  if (!isSandboxAllowed) {
    logger.warn('VNPay tắt: production đang trỏ về VNPay sandbox. Đặt VNPAY_ALLOW_SANDBOX=true nếu chủ động demo bằng sandbox.');
    return null;
  }
  if (sandboxCount !== urls.length) {
    logger.warn('VNPay tắt: VNPAY_ALLOW_SANDBOX=true nhưng VNPAY_PAYMENT_URL và VNPAY_API_URL không cùng là sandbox.');
    return null;
  }
  logger.warn('VNPay đang chạy SANDBOX trên production (VNPAY_ALLOW_SANDBOX=true): thanh toán không trừ tiền thật, chỉ dùng để demo.');
  return config;
}
