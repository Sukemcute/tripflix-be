import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { CoreEnv } from '../../../../platform/env.js';
import type { AccessStore } from '../../auth/application/ports.js';
import { DEFAULT_EMAIL_UPDATE_CONTENT } from '../domain/email-update.js';
import type { EmailUpdateRepository } from '../infra/email-update.repository.js';
import { EmailUpdateUseCases } from './email-update.use-cases.js';

const saved = {
  id: '203d3df0-4b6a-4029-8f3c-dce27566663d',
  template: 'feature' as const,
  content: {
    ...DEFAULT_EMAIL_UPDATE_CONTENT.feature,
    subject: 'Tiêu đề đã gửi',
    heading: 'Tiêu đề trong thư',
    body: 'Nội dung đã gửi',
  },
};

function setup(publication: object | undefined) {
  const repository = { findPublication: vi.fn().mockResolvedValue(publication) };
  const service = new EmailUpdateUseCases(
    repository as unknown as EmailUpdateRepository,
    {} as AccessStore,
    { WEB_APP_URL: 'https://tripflix.example' } as CoreEnv,
  );
  return { service, repository };
}

describe('Xem nội dung lịch sử phát hành', () => {
  it('trả về nguyên HTML đã ghi khi phát hành', async () => {
    const renderedHtml = '<p>HTML lưu cùng bản phát hành</p>';
    const { service, repository } = setup({ ...saved, content: { ...saved.content, renderedHtml } });
    await expect(service.getPublicationPreview(saved.id)).resolves.toEqual({
      subject: saved.content.subject,
      html: renderedHtml,
      isReconstructed: false,
    });
    expect(repository.findPublication).toHaveBeenCalledWith(saved.id);
  });

  it('dựng bản xem cho lịch sử cũ từ nội dung đã lưu', async () => {
    const { service } = setup(saved);
    await expect(service.getPublicationPreview(saved.id)).resolves.toEqual({
      subject: saved.content.subject,
      html: expect.stringContaining(saved.content.body),
      isReconstructed: true,
    });
  });

  it('trả lỗi khi không tìm thấy bản phát hành', async () => {
    const { service } = setup(undefined);
    await expect(service.getPublicationPreview(saved.id)).rejects.toBeInstanceOf(NotFoundException);
  });
});
