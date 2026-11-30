// TF123: ghép summary k6 (out/) với mẫu của server (thư mục export-<giờ> chép về) thành bảng cho evidence.
//   node analyze.mjs <thư mục mẫu server>
// In mỗi kịch bản: số yêu cầu theo kết quả, p95 API xuất, p95 probe đặt phòng so với baseline, số job tạo ra,
// thời gian worker xả hết hàng đợi, RAM đỉnh core-api, CPU đỉnh Postgres, số kết nối đỉnh của pool export.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const samples = process.argv[2];
if (!samples) throw new Error('Dùng: node analyze.mjs <thư mục mẫu server>');

const csv = (file) => {
  if (!existsSync(file)) return [];
  const [head, ...lines] = readFileSync(file, 'utf8').trim().split('\n');
  const keys = head.split(',');
  return lines.map((line) => Object.fromEntries(line.split(',').map((v, i) => [keys[i], v])));
};
const toMiB = (mem) => {
  const [used] = mem.split('/');
  const n = Number.parseFloat(used);
  return /GiB/.test(used) ? n * 1024 : /KiB/.test(used) ? n / 1024 : n;
};
const metric = (summary, name, stat) => summary.metrics[name]?.[stat] ?? summary.metrics[name]?.values?.[stat];
const inRange = (rows, start, end) => rows.filter((r) => r.ts >= start && r.ts <= end);

const runs = csv(join(here, 'out', 'runs.csv'));
const jobs = csv(join(samples, 'jobs.csv'));
const docker = csv(join(samples, 'docker.csv'));
const pg = csv(join(samples, 'pg.csv'));
const baseline = runs.find((r) => r.scenario === 'baseline');
const baselineP95 = baseline
  ? metric(JSON.parse(readFileSync(join(here, 'out', 'baseline.json'), 'utf8')), 'http_req_duration{name:probe}', 'p(95)')
  : null;

const rows = [];
for (const run of runs) {
  const summary = JSON.parse(readFileSync(join(here, 'out', `${run.scenario}.json`), 'utf8'));
  // Cửa sổ quan sát: từ lúc bắt đầu tới hết thời gian chờ xả hàng đợi (DRAIN) sau lượt.
  const next = runs[runs.indexOf(run) + 1];
  const windowEnd = next ? next.start : '9999';
  const jobRows = inRange(jobs, run.start, windowEnd);
  const createdBefore = Number(inRange(jobs, '0000', run.start).at(-1)?.created_total ?? jobRows[0]?.created_total ?? 0);
  const createdAfter = Number(jobRows.at(-1)?.created_total ?? createdBefore);
  const busy = jobRows.filter((r) => Number(r.queued) + Number(r.running) > 0);
  const drainedAt = busy.length ? jobRows.find((r) => r.ts > busy.at(-1).ts)?.ts : null;
  const seconds = (a, b) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 1000) : null);
  const windowDocker = inRange(docker, run.start, windowEnd);
  const peak = (pattern, pick) =>
    Math.max(0, ...windowDocker.filter((r) => pattern.test(r.container)).map(pick));
  const probeP95 = metric(summary, 'http_req_duration{name:probe}', 'p(95)');
  rows.push({
    'kịch bản': run.scenario,
    'xin xuất': metric(summary, 'http_reqs{name:export_post}', 'count') ?? 0,
    '202 (gộp)': `${metric(summary, 'export_accepted', 'count') ?? 0} (${metric(summary, 'export_deduplicated', 'count') ?? 0})`,
    429: metric(summary, 'export_rejected_user', 'count') ?? 0,
    503: metric(summary, 'export_rejected_queue', 'count') ?? 0,
    'p95 POST ms': Math.round(metric(summary, 'http_req_duration{name:export_post}', 'p(95)') ?? 0),
    'p95 probe ms': Math.round(probeP95 ?? 0),
    'probe so với baseline': baselineP95 && probeP95 ? `${Math.round((probeP95 / baselineP95 - 1) * 100)}%` : '-',
    'job tạo': createdAfter - createdBefore,
    'xả hàng đợi (s)': seconds(run.start, drainedAt) ?? '-',
    'RAM core-api đỉnh MiB': Math.round(peak(/core-api/, (r) => toMiB(r.mem))),
    'CPU Postgres đỉnh %': Math.round(peak(/postgres/, (r) => Number.parseFloat(r.cpu))),
    'kết nối export đỉnh': Math.max(
      0,
      ...inRange(pg, run.start, windowEnd)
        .filter((r) => r.application_name === 'core-api:analytics-export')
        .map((r) => Number(r.total)),
    ),
  });
}
console.table(rows);
