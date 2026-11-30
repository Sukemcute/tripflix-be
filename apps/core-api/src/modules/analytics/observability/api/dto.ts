import { ApiProperty } from '@nestjs/swagger';
import { z } from 'zod';

export const RANGE_SECONDS = { '15m': 900, '1h': 3600, '6h': 21600, '24h': 86400 } as const;
export const ObservabilityQuerySchema = z.object({
  range: z.enum(['15m', '1h', '6h', '24h']).default('1h'),
  service: z
    .string()
    .regex(/^[a-zA-Z0-9_.-]{1,80}$/)
    .optional(),
});
export const TraceQuerySchema = ObservabilityQuerySchema.extend({
  includeSuccessfulPreflights: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  errorsOnly: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  minDurationMs: z.coerce.number().int().min(0).max(3_600_000).default(0),
});
export const TRAFFIC_AUDIENCES = ['admin', 'user'] as const;
export const OverviewQuerySchema = ObservabilityQuerySchema.extend({
  audience: z.enum(TRAFFIC_AUDIENCES).optional(),
});
export type ObservabilityQuery = z.infer<typeof OverviewQuerySchema>;
export type TraceQuery = z.infer<typeof TraceQuerySchema>;

export class TelemetrySourceDto {
  @ApiProperty({ enum: ['ready', 'unavailable', 'not_configured'] })
  status!: 'ready' | 'unavailable' | 'not_configured';
}
export class TelemetrySummaryDto {
  @ApiProperty({ type: Number, nullable: true }) requests!: number | null;
  @ApiProperty({ type: Number, nullable: true }) requestRate!: number | null;
  @ApiProperty({ type: Number, nullable: true }) errorRate!: number | null;
  @ApiProperty({ type: Number, nullable: true }) p50Ms!: number | null;
  @ApiProperty({ type: Number, nullable: true }) p95Ms!: number | null;
}
export class TelemetryPointDto {
  @ApiProperty() at!: number;
  @ApiProperty({ type: Number, nullable: true }) requestRate!: number | null;
  @ApiProperty({ type: Number, nullable: true }) errorRate!: number | null;
  @ApiProperty({ type: Number, nullable: true }) p95Ms!: number | null;
}
export class TelemetryServiceDto extends TelemetrySummaryDto {
  @ApiProperty() name!: string;
  @ApiProperty() isHealthy!: boolean;
  @ApiProperty({ type: Number, nullable: true }) lastSeenAt!: number | null;
  @ApiProperty({ type: Number, nullable: true }) memoryBytes!: number | null;
  @ApiProperty({ type: Number, nullable: true }) uptimeSeconds!: number | null;
}
export class TelemetryRouteDto {
  @ApiProperty() service!: string;
  @ApiProperty() method!: string;
  @ApiProperty() route!: string;
  @ApiProperty() requests!: number;
  @ApiProperty({ type: Number, nullable: true }) errorRate!: number | null;
  @ApiProperty({ type: Number, nullable: true }) p95Ms!: number | null;
}
export class ObservabilityDto {
  @ApiProperty() generatedAt!: number;
  @ApiProperty() from!: number;
  @ApiProperty() to!: number;
  @ApiProperty({ type: TelemetrySourceDto }) metricsSource!: TelemetrySourceDto;
  @ApiProperty({ type: TelemetrySummaryDto }) summary!: TelemetrySummaryDto;
  @ApiProperty({ type: [TelemetryPointDto] }) series!: TelemetryPointDto[];
  @ApiProperty({ type: [TelemetryServiceDto] }) services!: TelemetryServiceDto[];
  @ApiProperty({ type: [TelemetryRouteDto] }) routes!: TelemetryRouteDto[];
}
export class TraceSummaryDto {
  @ApiProperty() traceId!: string;
  @ApiProperty() service!: string;
  @ApiProperty() operation!: string;
  @ApiProperty() startedAt!: number;
  @ApiProperty() durationMs!: number;
}
export class TraceListDto {
  @ApiProperty({ type: TelemetrySourceDto }) source!: TelemetrySourceDto;
  @ApiProperty({ type: [TraceSummaryDto] }) traces!: TraceSummaryDto[];
  @ApiProperty() limit!: number;
}
export class TelemetrySpanDto {
  @ApiProperty() spanId!: string;
  @ApiProperty() parentSpanId!: string;
  @ApiProperty() service!: string;
  @ApiProperty() operation!: string;
  @ApiProperty() startedAt!: number;
  @ApiProperty() durationMs!: number;
  @ApiProperty() isError!: boolean;
  @ApiProperty({ type: Number, nullable: true }) httpStatus!: number | null;
}
export class TraceDetailDto {
  @ApiProperty() traceId!: string;
  @ApiProperty({ type: [TelemetrySpanDto] }) spans!: TelemetrySpanDto[];
}

export const PipelineQuerySchema = z.object({ range: z.enum(['15m', '1h', '6h', '24h']).default('1h') });
export type PipelineQuery = z.infer<typeof PipelineQuerySchema>;
const PIPELINE_STATUS_VALUES = ['ok', 'lagging', 'stalled', 'idle'];

export class PipelineGroupDto {
  @ApiProperty({ example: 'stream:core.content' }) stream!: string;
  @ApiProperty({ example: 'core-analytics' }) group!: string;
  @ApiProperty({
    enum: PIPELINE_STATUS_VALUES,
    description: 'ok; lagging: tồn từ 100 sự kiện; stalled: còn việc mà không consumer nào chạy; idle: không consumer, không việc',
  })
  status!: string;
  @ApiProperty({ type: Number, nullable: true, description: 'Sự kiện chưa đọc; null khi Redis không tính được' }) lag!: number | null;
  @ApiProperty({ description: 'Đã đọc, chưa xử lý xong' }) pending!: number;
  @ApiProperty({ description: 'Consumer gọi Redis trong 60 giây qua, hoặc đang giữ việc dưới 15 phút' }) activeConsumers!: number;
  @ApiProperty() totalConsumers!: number;
  @ApiProperty({ type: Number, nullable: true, description: 'Mili giây từ sự kiện cuối cùng group nhận' }) lastDeliveredAgoMs!: number | null;
}
export class DeadLetterEntryDto {
  @ApiProperty() id!: string;
  @ApiProperty({ description: 'Thời điểm vào dead-letter (ms)' }) at!: number;
  @ApiProperty({ type: String, nullable: true }) group!: string | null;
  @ApiProperty({ type: String, nullable: true }) stream!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Loại sự kiện; không trả payload' }) type!: string | null;
  @ApiProperty({ type: String, nullable: true }) reason!: string | null;
}
export class DeadLetterDto {
  @ApiProperty() length!: number;
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'number' },
    description: 'Đếm theo group trong 500 bản ghi mới nhất',
  })
  byGroup!: Record<string, number>;
  @ApiProperty({ type: [DeadLetterEntryDto], description: '10 bản ghi mới nhất' }) recent!: DeadLetterEntryDto[];
}
export class PipelineThroughputDto {
  @ApiProperty() group!: string;
  @ApiProperty({ description: 'Xử lý xong trong khoảng' }) processed!: number;
  @ApiProperty({ description: 'Lỗi, sẽ giao lại' }) retried!: number;
  @ApiProperty({ description: 'Chuyển vào dead-letter' }) deadLettered!: number;
  @ApiProperty({ type: Number, nullable: true, description: 'p95 thời gian xử lý một sự kiện (5 phút gần nhất)' }) p95Ms!: number | null;
}
export class PipelineHealthDto {
  @ApiProperty({ description: 'Lúc đọc Redis (ms)' }) readAt!: number;
  @ApiProperty({ enum: ['15m', '1h', '6h', '24h'] }) range!: string;
  @ApiProperty({ enum: PIPELINE_STATUS_VALUES, description: 'Trạng thái xấu nhất trong các group' }) status!: string;
  @ApiProperty({ type: [PipelineGroupDto], description: 'Group tệ nhất trước' }) groups!: PipelineGroupDto[];
  @ApiProperty({ type: DeadLetterDto }) deadLetter!: DeadLetterDto;
  @ApiProperty({ enum: ['ready', 'unavailable', 'not_configured'] }) metricsSource!: string;
  @ApiProperty({ type: [PipelineThroughputDto], description: 'Từ Prometheus; rỗng khi chưa cấu hình' }) throughput!: PipelineThroughputDto[];
}
