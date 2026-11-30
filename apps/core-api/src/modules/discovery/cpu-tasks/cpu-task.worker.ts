// Điểm vào worker_thread của ThreadCpuTaskRunner: chạy một CPU task theo khoá, gửi từng phần rồi kết quả.
// Chỉ import hàm thuần của discovery (CPU_TASKS): không Nest, không DB.
import { parentPort, workerData } from 'node:worker_threads';
import type { CpuTaskMessage, CpuTaskRequest } from './cpu-task-runner.js';
import { CPU_TASKS } from './cpu-tasks.js';

const { key, input } = workerData as CpuTaskRequest;
const send = (message: CpuTaskMessage) => parentPort!.postMessage(message);
const task = CPU_TASKS[key] as (input: unknown, emit: (part: unknown) => void) => Promise<unknown>;

try {
  const result = await task(input, (part) => send({ type: 'part', part }));
  send({ type: 'done', result });
} catch (error) {
  send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
}
