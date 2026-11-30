import { randomUUID } from 'node:crypto';
import { EMAIL_UPDATE_REQUESTED, type EventEnvelope } from '@tripflix/contracts';
import { describe, expect, it, vi } from 'vitest';
import { MemoryMailer } from '../outapp/mailer.js';
import { EventRouter, MemoryProcessedEvents } from './event-router.js';

const message = { subject: 'Tin mới', html: '<p>Tripflix</p>', text: 'Tripflix' };

function makeEvent(email: string): EventEnvelope {
  return {
    eventId: randomUUID(),
    type: EMAIL_UPDATE_REQUESTED,
    version: 1,
    producer: 'core-api/access',
    occurredAt: new Date().toISOString(),
    userId: randomUUID(),
    payload: { email, ...message },
  };
}

describe('Gửi email cập nhật qua notification-service', () => {
  it('gửi từng người qua Mailer và bỏ sự kiện đã xử lý', async () => {
    const mailer = new MemoryMailer();
    const router = new EventRouter(mailer, new MemoryProcessedEvents(), vi.fn());
    const first = makeEvent('first@example.com');
    expect(await router.route(first)).toBe('handled');
    expect(await router.route(first)).toBe('duplicate');
    expect(await router.route(makeEvent('second@example.com'))).toBe('handled');
    expect(mailer.sent).toEqual([
      { ...message, to: 'first@example.com' },
      { ...message, to: 'second@example.com' },
    ]);
  });

  it('cho xử lý lại khi SMTP lỗi và từ chối địa chỉ sai', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('SMTP tạm thời lỗi')).mockResolvedValue(undefined);
    const router = new EventRouter({ send }, new MemoryProcessedEvents(), vi.fn());
    const event = makeEvent('test@example.com');
    await expect(router.route(event)).rejects.toThrow('SMTP tạm thời lỗi');
    expect(await router.route(event)).toBe('handled');
    await expect(router.route(makeEvent('invalid-email'))).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(2);
  });
});
