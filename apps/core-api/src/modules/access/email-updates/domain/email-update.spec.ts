import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EMAIL_UPDATE_CONTENT,
  EmailUpdateContentSchema,
  EmailUpdateDraftContentSchema,
  EmailUpdateInputSchema,
  InvalidEmailTemplateError,
  renderEmailUpdate,
} from './email-update.js';

const content = {
  ...DEFAULT_EMAIL_UPDATE_CONTENT.feature,
  subject: 'Tripflix có tính năng mới',
  heading: 'Chào bạn <Tripflix>',
  body: 'Dòng đầu\n<img src=x onerror="alert(1)">',
  textColor: '#123456',
  accentColor: '#ABCDEF',
  buttonTextColor: '#FFFFCC',
  buttonLabel: 'Xem ngay & khám phá',
  buttonUrl: 'https://tripflix.example/features?a=1&b=2',
};

const legacyCustom = { ...DEFAULT_EMAIL_UPDATE_CONTENT.custom };
delete legacyCustom.customMarkdown;

describe('Mẫu email cập nhật', () => {
  it('lưu được bản nháp trống và yêu cầu nội dung trước khi phát hành', () => {
    expect(EmailUpdateDraftContentSchema.safeParse(DEFAULT_EMAIL_UPDATE_CONTENT.feature).success).toBe(true);
    expect(EmailUpdateContentSchema.safeParse(DEFAULT_EMAIL_UPDATE_CONTENT.feature).success).toBe(false);
  });

  it('giữ màu, xuống dòng, thoát HTML và tạo cả bản text', () => {
    const email = renderEmailUpdate('feature', content, 'https://tripflix.example');
    expect(email.html).toContain('color:#123456');
    expect(email.html).toContain('bgcolor="#ABCDEF"');
    expect(email.html).toContain('color:#FFFFCC');
    expect(email.html).toContain('Dòng đầu<br>&lt;img');
    expect(email.html).not.toContain('<img src=x');
    expect(email.html).toContain('a=1&amp;b=2');
    expect(email.text).toContain(content.body);
    expect(email.text).toContain('https://tripflix.example/account?tab=email-updates');
  });

  it('đổi bố cục theo mẫu, bỏ nút khi cả hai trường CTA trống', () => {
    const email = renderEmailUpdate(
      'maintenance',
      { ...content, buttonLabel: '', buttonUrl: '' },
      'https://tripflix.example',
    );
    expect(email.html).toContain('Bảo trì hệ thống');
    expect(email.html).toContain('text-align:left');
    expect(email.html).not.toContain('bgcolor');
  });

  it('dùng cam và xanh theo palette Tripflix cho hai mẫu cài sẵn', () => {
    for (const [template, surface] of [
      ['feature', '#FFF7F2'],
      ['maintenance', '#E7F7F4'],
    ] as const) {
      const defaults = DEFAULT_EMAIL_UPDATE_CONTENT[template];
      const email = renderEmailUpdate(
        template,
        { ...content, accentColor: defaults.accentColor },
        'https://tripflix.example',
      );
      expect(email.html).toContain('background:' + surface);
      expect(email.html).toContain('#BC331E');
      expect(email.html).toContain('#006C63');
    }
  });

  it('giữ bảng, inline CSS, ảnh và liên kết HTTPS của mẫu dán', () => {
    const custom = {
      ...legacyCustom,
      subject: 'Email nhập từ mẫu có sẵn',
      customHtml:
        '<!doctype html><html><head><style>body {color:purple}</style></head><body style="background:#fff"><table width="600"><tr><td style="color:rgb(90, 0, 60);padding:16px"><h1>Xin chào &amp; khám phá</h1><a href="https://tripflix.example/ve?from=email&amp;source=admin">Mở Tripflix</a><img src="https://cdn.example/banner.png" alt="Ảnh banner"></td></tr></table></body></html>',
    };
    expect(EmailUpdateInputSchema.safeParse({ template: 'custom', content: custom }).success).toBe(true);
    const email = renderEmailUpdate('custom', custom, 'https://tripflix.example');
    expect(email.html).toContain('<table width="600" role="presentation">');
    expect(email.html).toContain('color:rgb(90, 0, 60);padding:16px');
    expect(email.html).toContain('Xin chào &amp; khám phá');
    expect(email.html).toContain('href="https://tripflix.example/ve?from=email&amp;source=admin"');
    expect(email.html).toContain('src="https://cdn.example/banner.png"');
    expect(email.html).not.toContain('purple');
    expect(email.text).toContain('Xin chào & khám phá');
    expect(email.text).toContain('Mở Tripflix (https://tripflix.example/ve?from=email&source=admin)');
    expect(email.text).toContain('Ảnh banner');
    expect(email.text).toContain('https://tripflix.example/account?tab=email-updates');
  });

  it('bỏ markup không được hỗ trợ khỏi cả bản xem trước lẫn thư gửi', () => {
    const email = renderEmailUpdate(
      'custom',
      {
        ...legacyCustom,
        subject: 'Mẫu HTML',
        customHtml:
          '<p style="color:#006C63;background:url(//tracking.example);width:300px" onclick="trigger()">Chào bạn<script>alert(1)</script></p>' +
          '<a href="jav&#x61;script:alert(2)">Link</a><img onerror="alert(3)" src="data:image/png;base64,AAAA">' +
          '<svg><a href="javascript:alert(4)">SVG</a></svg><form><input name="password"></form>' +
          '<a href="https://tripflix.example@other.example/">Other</a><!-- <img src=x> -->',
      },
      'https://tripflix.example',
    );
    expect(email.html).toContain('<p style="color:#006C63;width:300px">Chào bạn</p>');
    expect(email.html).toContain('<a>Link</a>');
    expect(email.html).not.toMatch(
      /onclick|javascript|onerror|tracking\.example|other\.example|<script|<svg|<form|data:image/,
    );
    expect(email.text).not.toMatch(/alert\(|SVG/);
  });

  it('từ chối mẫu trống và mẫu chỉ gồm nội dung đã bị lọc', () => {
    const custom = { ...legacyCustom, subject: 'Mẫu HTML' };
    expect(EmailUpdateInputSchema.safeParse({ template: 'custom', content: custom }).success).toBe(false);
    expect(() =>
      renderEmailUpdate(
        'custom',
        { ...custom, customHtml: '<script>alert(1)</script>' },
        'https://tripflix.example',
      ),
    ).toThrow(InvalidEmailTemplateError);
  });

  it('dựng Markdown thành HTML và bản văn bản, ưu tiên Markdown nếu có mẫu cũ', () => {
    const email = renderEmailUpdate(
      'custom',
      {
        ...DEFAULT_EMAIL_UPDATE_CONTENT.custom,
        subject: 'Bản cập nhật tháng này',
        customHtml: '<p>Mẫu cũ</p>',
        customMarkdown:
          '# Tripflix\n\n**Tin mới** và *trải nghiệm*.\n\n- Tìm chuyến đi\n- [Khám phá](https://tripflix.example/inspiration)\n\n1. Mục đầu tiên\n\n![Ảnh](https://cdn.example/banner.png)',
      },
      'https://tripflix.example',
    );
    expect(email.html).toContain('>Tripflix</h1>');
    expect(email.html).toContain('<strong>Tin mới</strong> và <em>trải nghiệm</em>');
    expect(email.html).toContain('<li>Tìm chuyến đi</li>');
    expect(email.html).toContain('<ol ');
    expect(email.html).toContain('src="https://cdn.example/banner.png"');
    expect(email.html).not.toContain('Mẫu cũ');
    expect(email.text).toContain('Khám phá (https://tripflix.example/inspiration)');
    expect(email.text).toContain('Hủy đăng ký');
  });

  it('thoát HTML trong Markdown và bỏ URL ngoài giao thức hỗ trợ', () => {
    const content = {
      ...DEFAULT_EMAIL_UPDATE_CONTENT.custom,
      subject: 'Mẫu Markdown',
      customMarkdown:
        '<script>alert(1)</script>\n\n[Xem](javascript:alert)\n\n![Ảnh](http://cdn.example/img.png)',
    };
    const email = renderEmailUpdate('custom', content, 'https://tripflix.example');
    expect(email.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(email.html).not.toMatch(/<script|href="javascript:|http:\/\/cdn\.example\/img\.png/);
    expect(
      EmailUpdateInputSchema.safeParse({ template: 'custom', content: { ...content, customMarkdown: ' ' } })
        .success,
    ).toBe(false);
  });

  it('gắn logo Tripflix vào cả ba mẫu và cho phép ảnh logo trên web local', () => {
    for (const template of ['feature', 'maintenance', 'custom'] as const) {
      const draft =
        template === 'custom'
          ? { ...DEFAULT_EMAIL_UPDATE_CONTENT.custom, subject: 'Khám phá', customMarkdown: '# Điểm đến' }
          : content;
      const email = renderEmailUpdate(template, draft, 'http://localhost:3100');
      expect(email.html).toContain(
        'src="http://localhost:3100/brand/tripflix-email-logo.png" alt="Tripflix"',
      );
      expect(email.html).toContain('img-src https: http://localhost:3100;');
    }
  });

  it('dựng định dạng cho mẫu có sẵn khi admin dùng thanh công cụ', () => {
    const body =
      '**_Tin mới_**\n\n- Danh sách\n- [Khám phá](https://tripflix.example)\n\n![Ảnh](https://cdn.example/cover.png)';
    const email = renderEmailUpdate(
      'feature',
      { ...content, body, bodyFormat: 'markdown' },
      'https://tripflix.example',
    );
    expect(email.html).toContain('<strong><em>Tin mới</em></strong>');
    expect(email.html).toContain('<li>Danh sách</li>');
    expect(email.html).toContain('src="https://cdn.example/cover.png"');
    expect(email.text).toContain('Tin mới');
    expect(email.text).not.toContain('**');
    expect(renderEmailUpdate('feature', { ...content, body }, 'https://tripflix.example').html).toContain(
      '**_Tin mới_**',
    );
  });

  it('chỉ cho ảnh HTTP đã tải trên đúng Web origin trong môi trường demo', () => {
    const body =
      '![Ảnh tải lên](http://localhost:3100/email-images/12345678-1234-8234-9234-123456789abc)\n' +
      '![Ảnh ngoài](http://other.example/email-images/12345678-1234-8234-9234-123456789abc)';
    const email = renderEmailUpdate(
      'feature',
      { ...content, body, bodyFormat: 'markdown' },
      'http://localhost:3100',
    );
    expect(email.html).toContain(
      'src="http://localhost:3100/email-images/12345678-1234-8234-9234-123456789abc"',
    );
    expect(email.html).not.toContain('http://other.example');
  });

  it.each([
    { textColor: '#123456;display:none' },
    { buttonUrl: 'javascript:alert(1)' },
    { buttonUrl: 'https://tripflix.example@other.example' },
    { buttonLabel: '' },
    { subject: 'Subject\r\nBcc: other@example.com' },
  ])('từ chối đầu vào sai định dạng %o', (invalid) => {
    expect(EmailUpdateContentSchema.safeParse({ ...content, ...invalid }).success).toBe(false);
  });
});
