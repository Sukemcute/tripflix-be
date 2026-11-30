// TF123: nhiều admin cùng bấm "Xuất" trên staging. Đo API xuất có giữ nhanh không, và luồng đặt phòng có bị chậm theo không.
//   k6 run -e SCENARIO=same -e PASSWORD=... -e PROBE_PATH=/api/hotels/<slug> k6/export.js
// Kịch bản (SCENARIO):
//   same      1.000 người cùng xin MỘT báo cáo synthetic lớn  → kỳ vọng 1 job, 999 lượt gộp
//   distinct  1.000 báo cáo KHÁC nhau                         → hàng đợi đầy thì 503 (load shedding), Retry-After
//   spam      1 người bấm 50 lần, mỗi lần một báo cáo khác    → từ lần thứ 6 trả 429
//   baseline  chỉ chạy probe đặt phòng, để so sánh
// Song song mọi kịch bản: probe gọi API đọc của commerce (PROBE_PATH) 5 lần mỗi giây để lấy p95 lúc hệ thống đang bận.
// Chỉ dùng loại synthetic (dòng giả sinh trong Postgres): không đọc, không ghi bảng nghiệp vụ nào.
import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'https://api.tripflix.io.vn';
const SCENARIO = __ENV.SCENARIO || 'same';
const USERS = Number(__ENV.USERS || 50);
const REQUESTS = Number(__ENV.REQUESTS || 1000);
const ROWS_SAME = Number(__ENV.ROWS_SAME || 200_000);
const ROWS_DISTINCT = Number(__ENV.ROWS_DISTINCT || 20_000);
const PROBE_PATH = __ENV.PROBE_PATH;
const TREND_STATS = ['count', 'avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'];

const accepted = new Counter('export_accepted');
const deduplicated = new Counter('export_deduplicated');
const rejectedUser = new Counter('export_rejected_user');
const rejectedQueue = new Counter('export_rejected_queue');
const unexpected = new Counter('export_unexpected');

const probe = {
  executor: 'constant-arrival-rate',
  exec: 'probeBooking',
  rate: 5,
  timeUnit: '1s',
  duration: __ENV.PROBE_DURATION || '90s',
  preAllocatedVUs: 10,
};

const burst = {
  same: { executor: 'shared-iterations', vus: REQUESTS, iterations: REQUESTS, maxDuration: '2m', exec: 'requestSame', startTime: '15s' },
  distinct: { executor: 'shared-iterations', vus: REQUESTS, iterations: REQUESTS, maxDuration: '2m', exec: 'requestDistinct', startTime: '15s' },
  spam: { executor: 'per-vu-iterations', vus: 1, iterations: 50, maxDuration: '1m', exec: 'requestSpam', startTime: '15s' },
  baseline: null,
};

if (!(SCENARIO in burst)) throw new Error(`SCENARIO phải là ${Object.keys(burst).join(', ')}`);
if (!PROBE_PATH) throw new Error('Cần PROBE_PATH, ví dụ /api/hotels/<slug>');

export const options = {
  summaryTrendStats: TREND_STATS,
  setupTimeout: '3m',
  scenarios: burst[SCENARIO] ? { probe, burst: burst[SCENARIO] } : { probe },
  // Metric con theo tag chỉ có trong --summary-export khi có threshold: hai dòng count>=0 là để analyze.mjs đọc được.
  thresholds: {
    'http_reqs{name:export_post}': ['count>=0'],
    'http_req_duration{name:probe}': ['p(95)>=0'],
    'http_req_duration{name:export_post}': ['p(95)<300'],
    'http_req_failed{name:export_post}': ['rate<0.01'],
    'http_req_failed{name:probe}': ['rate<0.01'],
    export_unexpected: ['count==0'],
  },
};

/** Đăng nhập các tài khoản staff tạm (setup-bench-staff.mjs), lấy access token. */
export function setup() {
  const password = __ENV.PASSWORD;
  if (!password) throw new Error('Cần PASSWORD của tài khoản bench');
  const tokens = [];
  for (let i = 1; i <= USERS; i++) {
    const res = http.post(
      `${BASE_URL}/api/auth/login`,
      JSON.stringify({ email: `bench-export-${String(i).padStart(3, '0')}@tripflix.local`, password, deviceName: 'k6 bench export' }),
      { headers: { 'Content-Type': 'application/json' }, tags: { name: 'login' } },
    );
    if (res.status !== 200) throw new Error(`Đăng nhập tài khoản ${i} lỗi ${res.status}`);
    tokens.push(res.json('accessToken'));
  }
  return { tokens };
}

/** UUID v4 tự sinh, để không phải tải jslib từ mạng. */
function uuid() {
  const h = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) s += '-';
    else if (i === 14) s += '4';
    else if (i === 19) s += h[8 + Math.floor(Math.random() * 4)];
    else s += h[Math.floor(Math.random() * 16)];
  }
  return s;
}

// 202, 429 và 503 đều là kết quả đúng thiết kế; chỉ mã khác mới tính là lỗi.
const expectedExportStatuses = http.expectedStatuses(202, 429, 503);

function postExport(token, body) {
  const res = http.post(`${BASE_URL}/api/analytics/exports`, JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Idempotency-Key': uuid() },
    tags: { name: 'export_post' },
    responseCallback: expectedExportStatuses,
  });
  if (res.status === 202) {
    accepted.add(1);
    if (res.json('deduplicated') === true) deduplicated.add(1);
  } else if (res.status === 429) rejectedUser.add(1);
  else if (res.status === 503) rejectedQueue.add(1);
  else unexpected.add(1);
  check(res, {
    'trả 202, 429 hoặc 503': (r) => [202, 429, 503].includes(r.status),
    'từ chối có Retry-After': (r) => r.status === 202 || Boolean(r.headers['Retry-After']),
  });
}

const tokenOf = (data) => data.tokens[exec.scenario.iterationInTest % data.tokens.length];

export function requestSame(data) {
  postExport(tokenOf(data), { kind: 'synthetic', rows: ROWS_SAME });
}

export function requestDistinct(data) {
  // Mỗi lượt một số dòng khác nhau: không gộp được, mỗi lượt một job.
  postExport(tokenOf(data), { kind: 'synthetic', rows: ROWS_DISTINCT + exec.scenario.iterationInTest });
}

export function requestSpam(data) {
  postExport(data.tokens[0], { kind: 'synthetic', rows: 30_000 + exec.scenario.iterationInTest });
}

export function probeBooking() {
  const res = http.get(`${BASE_URL}${PROBE_PATH}`, { tags: { name: 'probe' } });
  check(res, { 'probe 200': (r) => r.status === 200 });
}
