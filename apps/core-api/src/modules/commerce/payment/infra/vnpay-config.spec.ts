import { describe, expect, it } from 'vitest';
import { isSandboxVnpayHost, loadVnpayConfig } from './vnpay-config.js';

const KEYS = { VNPAY_TMN_CODE: 'TESTCODE', VNPAY_HASH_SECRET: 'test-secret' };
const OLD_SANDBOX = {
  VNPAY_PAYMENT_URL: 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
  VNPAY_API_URL: 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
};
const NEW_SANDBOX = {
  VNPAY_PAYMENT_URL: 'https://sandbox.vnpaytest.vn/paymentv2/vpcpay.html',
  VNPAY_API_URL: 'https://sandbox.vnpaytest.vn/merchant_webapi/api/transaction',
};
const LIVE = {
  VNPAY_PAYMENT_URL: 'https://pay.vnpay.vn/vpcpay.html',
  VNPAY_API_URL: 'https://merchant.vnpay.vn/merchant_webapi/api/transaction',
};

function load(env: Record<string, string>) {
  const warnings: string[] = [];
  const config = loadVnpayConfig(env, { warn: (message) => warnings.push(message) });
  return { config, warnings };
}

describe('isSandboxVnpayHost', () => {
  it('nhận cả hai tên miền sandbox của VNPay', () => {
    expect(isSandboxVnpayHost('sandbox.vnpayment.vn')).toBe(true);
    expect(isSandboxVnpayHost('sandbox.vnpaytest.vn')).toBe(true);
    expect(isSandboxVnpayHost('SANDBOX.VNPAYTEST.VN.')).toBe(true);
  });

  it('không coi cổng thật hay tên miền giả mạo là sandbox', () => {
    expect(isSandboxVnpayHost('pay.vnpay.vn')).toBe(false);
    expect(isSandboxVnpayHost('evilvnpaytest.vn')).toBe(false);
  });
});

describe('loadVnpayConfig', () => {
  it('thiếu mã merchant hoặc khoá ký thì tắt VNPay', () => {
    expect(load({ NODE_ENV: 'development' }).config).toBeNull();
    expect(load({ VNPAY_TMN_CODE: 'TESTCODE' }).config).toBeNull();
  });

  it('ngoài production dùng sandbox mặc định, không cần cờ', () => {
    const { config, warnings } = load({ NODE_ENV: 'development', ...KEYS });
    expect(config?.paymentUrl).toBe(OLD_SANDBOX.VNPAY_PAYMENT_URL);
    expect(warnings).toEqual([]);
  });

  it('production thiếu URL thì tắt và ghi lý do', () => {
    const { config, warnings } = load({ NODE_ENV: 'production', ...KEYS, VNPAY_PAYMENT_URL: '', VNPAY_API_URL: '' });
    expect(config).toBeNull();
    expect(warnings).toEqual(['VNPay tắt: production thiếu VNPAY_PAYMENT_URL hoặc VNPAY_API_URL.']);
  });

  it('production có cờ mà thiếu URL thì dùng sandbox mặc định', () => {
    const { config, warnings } = load({ NODE_ENV: 'production', ...KEYS, VNPAY_ALLOW_SANDBOX: 'true' });
    expect(config?.paymentUrl).toBe(OLD_SANDBOX.VNPAY_PAYMENT_URL);
    expect(warnings[0]).toContain('SANDBOX');
  });

  it.each([
    ['sandbox.vnpayment.vn', OLD_SANDBOX],
    ['sandbox.vnpaytest.vn', NEW_SANDBOX],
  ])('production chặn %s khi chưa bật VNPAY_ALLOW_SANDBOX', (_host, urls) => {
    const { config, warnings } = load({ NODE_ENV: 'production', ...KEYS, ...urls });
    expect(config).toBeNull();
    expect(warnings[0]).toContain('VNPAY_ALLOW_SANDBOX');
  });

  it('VNPAY_ALLOW_SANDBOX=false vẫn chặn sandbox', () => {
    expect(load({ NODE_ENV: 'production', ...KEYS, ...NEW_SANDBOX, VNPAY_ALLOW_SANDBOX: 'false' }).config).toBeNull();
  });

  it.each([OLD_SANDBOX, NEW_SANDBOX])('production bật sandbox khi có cờ và luôn ghi cảnh báo', (urls) => {
    const { config, warnings } = load({ NODE_ENV: 'production', ...KEYS, ...urls, VNPAY_ALLOW_SANDBOX: 'true' });
    expect(config?.paymentUrl).toBe(urls.VNPAY_PAYMENT_URL);
    expect(config?.apiUrl).toBe(urls.VNPAY_API_URL);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('SANDBOX');
  });

  it('có cờ nhưng trộn sandbox với cổng thật thì tắt', () => {
    const { config } = load({
      NODE_ENV: 'production',
      ...KEYS,
      VNPAY_PAYMENT_URL: NEW_SANDBOX.VNPAY_PAYMENT_URL,
      VNPAY_API_URL: LIVE.VNPAY_API_URL,
      VNPAY_ALLOW_SANDBOX: 'true',
    });
    expect(config).toBeNull();
  });

  it('production với cổng thật thì bật, không cần cờ và không cảnh báo', () => {
    const { config, warnings } = load({ NODE_ENV: 'production', ...KEYS, ...LIVE });
    expect(config?.paymentUrl).toBe(LIVE.VNPAY_PAYMENT_URL);
    expect(warnings).toEqual([]);
  });

  it('production không nhận URL http', () => {
    const { config } = load({ NODE_ENV: 'production', ...KEYS, ...LIVE, VNPAY_API_URL: 'http://merchant.vnpay.vn/api' });
    expect(config).toBeNull();
  });

  it('giá trị cờ lạ thì báo lỗi cấu hình thay vì đoán', () => {
    expect(() => load({ NODE_ENV: 'production', ...KEYS, ...NEW_SANDBOX, VNPAY_ALLOW_SANDBOX: 'yes' })).toThrow();
  });
});
