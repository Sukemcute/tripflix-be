import { Module } from '@nestjs/common';
import { ContentModule } from '../../content/index.js';
import { AnalyticsModule } from '../analytics.module.js';
import { BookingFunnelController } from './api/booking-funnel.controller.js';
import { BookingFunnelQueries } from './application/booking-funnel-queries.use-cases.js';

/**
 * Trang phễu đặt chỗ (TF122). Tách khỏi AnalyticsModule như UserActivityModule: cần ContentModule để lấy tiêu đề bài,
 * không kéo module khác vào AnalyticsModule.
 */
@Module({
  imports: [AnalyticsModule, ContentModule],
  controllers: [BookingFunnelController],
  providers: [BookingFunnelQueries],
})
export class BookingFunnelModule {}
