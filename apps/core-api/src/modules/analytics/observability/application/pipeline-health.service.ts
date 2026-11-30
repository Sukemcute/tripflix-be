import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { readPipelineSnapshot, registerPipelineGauges, type PipelineSnapshot } from '@tripflix/event-bus';
import type { Redis } from 'ioredis';
import { REDIS } from '../../../../platform/tokens.js';
import { RANGE_SECONDS, type PipelineQuery } from '../api/dto.js';
import { toPipelineHealth, type PipelineHealth } from '../domain/pipeline-health.js';
import {
  finiteValue,
  PrometheusResponseSchema,
  readTelemetryJson,
  type TelemetryEnv,
} from '../infra/telemetry-store.js';
import { TELEMETRY_ENV } from './observability.service.js';

/** Ảnh chụp Redis dùng chung cho API và gauge trong chừng này thời gian, để trang mở nhiều tab không dồn XINFO. */
const SNAPSHOT_TTL_MS = 10_000;
const PROCESSED = 'tripflix_events_processed_total';
const DURATION = 'tripflix_events_handle_duration_seconds';
const GROUP_LABEL = 'tripflix_consumer_group';

export interface PipelineThroughput {
  group: string;
  processed: number;
  retried: number;
  deadLettered: number;
  p95Ms: number | null;
}

export interface PipelineReport extends PipelineHealth {
  range: PipelineQuery['range'];
  metricsSource: 'ready' | 'unavailable' | 'not_configured';
  /** Theo group, từ Prometheus trong khoảng `range`; rỗng khi chưa cấu hình Prometheus. */
  throughput: PipelineThroughput[];
}

/**
 * Sức khoẻ dây chuyền sự kiện (TF122). Trạng thái tức thời đọc thẳng Redis, nên vẫn đúng khi Prometheus tắt;
 * số đã xử lý, lỗi theo thời gian lấy từ Prometheus (consumer đếm qua libs/event-bus).
 */
@Injectable()
export class PipelineHealthService implements OnModuleInit {
  private readonly logger = new Logger('PipelineHealthService');
  private cached: { expiresAt: number; value: Promise<PipelineSnapshot> } | undefined;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(TELEMETRY_ENV) private readonly env: TelemetryEnv,
  ) {}

  onModuleInit(): void {
    registerPipelineGauges(() => this.readSnapshot());
  }

  readSnapshot(): Promise<PipelineSnapshot> {
    if (this.cached && this.cached.expiresAt > Date.now()) return this.cached.value;
    const value = readPipelineSnapshot(this.redis);
    this.cached = { expiresAt: Date.now() + SNAPSHOT_TTL_MS, value };
    // Lỗi thì bỏ cache để lần sau đọc lại ngay.
    value.catch(() => {
      if (this.cached?.value === value) this.cached = undefined;
    });
    return value;
  }

  async getReport(query: PipelineQuery): Promise<PipelineReport> {
    const [health, throughput] = await Promise.all([
      this.readSnapshot().then(toPipelineHealth),
      this.readThroughput(query.range),
    ]);
    return { ...health, range: query.range, ...throughput };
  }

  private async readThroughput(
    range: PipelineQuery['range'],
  ): Promise<Pick<PipelineReport, 'metricsSource' | 'throughput'>> {
    const base = this.env.ANALYTICS_PROMETHEUS_URL;
    if (!base) return { metricsSource: 'not_configured', throughput: [] };
    const window = `${RANGE_SECONDS[range]}s`;
    const query = [
      `sum by (${GROUP_LABEL}, tripflix_outcome)(increase(${PROCESSED}[${window}]))`,
      `label_replace(histogram_quantile(0.95, sum by (le, ${GROUP_LABEL})(rate(${DURATION}_bucket[5m]))), "tripflix_outcome", "p95", "", "")`,
    ].join(' or ');
    try {
      const rows = PrometheusResponseSchema.parse(
        await readTelemetryJson(base, '/api/v1/query', {
          query,
          time: String(Math.floor(Date.now() / 1000)),
        }),
      ).data.result;
      const byGroup = new Map<string, PipelineThroughput>();
      for (const row of rows) {
        const group = row.metric[GROUP_LABEL];
        if (!group) continue;
        const entry = byGroup.get(group) ?? { group, processed: 0, retried: 0, deadLettered: 0, p95Ms: null };
        const value = finiteValue(row.value?.[1]);
        switch (row.metric.tripflix_outcome) {
          case 'ok':
            entry.processed = Math.round(value ?? 0);
            break;
          case 'retry':
            entry.retried = Math.round(value ?? 0);
            break;
          case 'dead_letter':
            entry.deadLettered = Math.round(value ?? 0);
            break;
          case 'p95':
            entry.p95Ms = value === null ? null : Math.max(0, value * 1000);
            break;
        }
        byGroup.set(group, entry);
      }
      return {
        metricsSource: 'ready',
        throughput: [...byGroup.values()].sort((a, b) => a.group.localeCompare(b.group)),
      };
    } catch (err) {
      this.logger.warn({ err }, 'Không đọc được số dây chuyền từ Prometheus');
      return { metricsSource: 'unavailable', throughput: [] };
    }
  }
}
