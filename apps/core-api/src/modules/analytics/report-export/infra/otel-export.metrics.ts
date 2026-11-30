import { metrics } from '@opentelemetry/api';
import type { ExportMetrics, ReportExportStore } from '../application/ports.js';

/** Gauge đọc database tối đa một lần trong khoảng này dù có nhiều lần thu số. */
const GAUGE_CACHE_MS = 10_000;

/**
 * Số đo hàng đợi xuất báo cáo (TF123), cùng cách với libs/event-bus/src/metrics.ts. OTel chưa bật thì không tốn gì.
 * - tripflix.exports.requests: yêu cầu theo kết quả (tạo mới, gộp, từ chối vì người dùng, từ chối vì hàng đợi đầy)
 * - tripflix.exports.runs: lượt chạy theo kết quả
 * - tripflix.exports.duration / .rows / .bytes: mỗi file xuất xong
 * - tripflix.exports.jobs: số job đang chờ và đang chạy
 */
export function createExportMetrics(store: ReportExportStore): ExportMetrics {
  const meter = metrics.getMeter('tripflix-analytics-export');
  const requests = meter.createCounter('tripflix.exports.requests', { description: 'Yêu cầu xuất theo kết quả' });
  const runs = meter.createCounter('tripflix.exports.runs', { description: 'Lượt chạy job xuất theo kết quả' });
  const duration = meter.createHistogram('tripflix.exports.duration', {
    unit: 's',
    description: 'Thời gian tạo một file xuất',
    advice: { explicitBucketBoundaries: [0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600] },
  });
  const rows = meter.createHistogram('tripflix.exports.rows', { description: 'Số dòng mỗi file xuất' });
  const bytes = meter.createHistogram('tripflix.exports.bytes', { unit: 'By', description: 'Dung lượng nén mỗi file' });
  const jobs = meter.createObservableGauge('tripflix.exports.jobs', { description: 'Job xuất theo trạng thái' });

  let cached: { at: number; counts: Awaited<ReturnType<ReportExportStore['countByStatus']>> } | undefined;
  jobs.addCallback(async (observer) => {
    try {
      if (!cached || Date.now() - cached.at > GAUGE_CACHE_MS) cached = { at: Date.now(), counts: await store.countByStatus() };
    } catch {
      return;
    }
    for (const status of ['queued', 'running'] as const) {
      observer.observe(cached.counts[status] ?? 0, { 'tripflix.export.status': status });
    }
  });

  return {
    recordRequest(outcome) {
      requests.add(1, { 'tripflix.export.outcome': outcome });
    },
    recordRun(outcome, stats) {
      runs.add(1, { 'tripflix.export.outcome': outcome });
      if (!stats) return;
      duration.record(stats.durationSeconds);
      rows.record(stats.rows);
      bytes.record(stats.bytes);
    },
  };
}
