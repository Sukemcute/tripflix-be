import '../platform/load-env.js';
import 'reflect-metadata';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { STREAMS } from '@tripflix/event-bus';
import type { Redis } from 'ioredis';
import { AppModule } from '../app.module.js';
import { BookingFunnelUseCases } from '../modules/analytics/booking-funnel/application/booking-funnel.use-cases.js';
import { backfillBookingFunnel } from '../modules/analytics/booking-funnel/application/booking-funnel-backfill.js';
import { REDIS } from '../platform/tokens.js';

/**
 * Chạy một lần (TF122): đọc lại stream:app-events và ghi lượt xem đủ điều kiện, lượt bấm Đặt còn thiếu vào phễu.
 * Các sự kiện này phát trước khi consumer core-analytics biết ghi phễu nên đã bị XACK rồi bỏ qua.
 * Đơn đã trả không cần: group core-analytics trên stream:core.commerce mới tạo nên tự đọc từ đầu.
 * Ghi theo eventId: chạy lại bao nhiêu lần cũng không trùng. Chỉ còn những gì stream còn giữ (MAXLEN ~100.000).
 *
 * Dùng: node dist/cli/backfill-booking-funnel.js [--dry-run]
 */
const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--dry-run')) {
  process.stderr.write('Dùng: node dist/cli/backfill-booking-funnel.js [--dry-run]\n');
  process.exit(1);
}
const isDryRun = args.includes('--dry-run');

// Không khởi động consumer, job nền: CLI chỉ đọc stream rồi ghi.
process.env.APP_ROLE = 'api';
let app: INestApplicationContext | undefined;
try {
  app = await NestFactory.createApplicationContext(AppModule, { logger: false, abortOnError: false });
  const funnel = app.get(BookingFunnelUseCases);
  const redis = app.get<Redis>(REDIS);
  const report = await backfillBookingFunnel({
    reader: redis,
    stream: STREAMS.appEvents,
    record: (event) => funnel.record(event),
    isDryRun,
  });
  process.stdout.write(`${JSON.stringify({ stream: STREAMS.appEvents, isDryRun, ...report })}\n`);
} catch (err) {
  process.stderr.write(
    `Không đọc lại được phễu: ${err instanceof Error ? err.message : String(err)}. Kiểm tra kết nối Redis, Postgres rồi chạy lại.\n`,
  );
  process.exitCode = 1;
} finally {
  await app?.close();
}
