import { Worker } from 'node:worker_threads';
import {
  CPU_TASKS,
  type CpuTaskInput,
  type CpuTaskKey,
  type CpuTaskPart,
  type CpuTaskResult,
} from './cpu-tasks.js';

export const CPU_TASK_RUNNER = Symbol('CPU_TASK_RUNNER');

export interface CpuTaskOptions<K extends CpuTaskKey> {
  /** Admin dừng khẩn cấp: kill thread ngay giữa lúc tính, ném signal.reason. */
  signal?: AbortSignal;
  /** Nhận từng phần kết quả theo thứ tự thread gửi. */
  onPart?: (part: CpuTaskPart<K>) => void;
}

/** Chạy một CPU task (CPU_TASKS) ngoài event loop của luồng chính. */
export interface CpuTaskRunner {
  run<K extends CpuTaskKey>(
    key: K,
    input: CpuTaskInput<K>,
    options?: CpuTaskOptions<K>,
  ): Promise<CpuTaskResult<K>>;
}

export interface CpuTaskRequest {
  key: CpuTaskKey;
  input: unknown;
}
export type CpuTaskMessage =
  { type: 'part'; part: unknown } | { type: 'done'; result: unknown } | { type: 'error'; message: string };

const WORKER_URL = new URL('./cpu-task.worker.js', import.meta.url);

/**
 * Mỗi lần chạy một worker_thread: dữ liệu chép sang qua workerData (≈0,1 giây cho 44k mục explore, đo 30/11), kết quả gửi
 * về từng phần. Event loop của luồng chính không bị vòng lặp CPU chặn (buildIndex ~12–16 giây), nên API vẫn trả lời và
 * lệnh dừng khẩn cấp được thấy ngay; dừng thì terminate() cắt ở bất cứ đâu trong lúc tính.
 * Thread chỉ chạy hàm thuần của discovery (không dựng Nest, không đụng module khác).
 */
export class ThreadCpuTaskRunner implements CpuTaskRunner {
  run<K extends CpuTaskKey>(
    key: K,
    input: CpuTaskInput<K>,
    options: CpuTaskOptions<K> = {},
  ): Promise<CpuTaskResult<K>> {
    const { signal, onPart } = options;
    if (signal?.aborted) return Promise.reject(signal.reason as Error);
    const worker = new Worker(WORKER_URL, { workerData: { key, input } satisfies CpuTaskRequest });
    return new Promise<CpuTaskResult<K>>((resolve, reject) => {
      const onAbort = () => fail(signal!.reason);
      let settled = false;
      const settle = () => {
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        void worker.terminate();
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settle();
        reject(error);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.on('message', (message: CpuTaskMessage) => {
        if (settled) return;
        if (message.type === 'part') {
          try {
            onPart?.(message.part as CpuTaskPart<K>);
          } catch (error) {
            fail(error);
          }
        } else if (message.type === 'done') {
          settle();
          resolve(message.result as CpuTaskResult<K>);
        } else fail(new Error(message.message));
      });
      worker.once('error', fail);
      worker.once('exit', (code) =>
        fail(new Error(`Thread tính ${key} dừng (mã ${code}) mà không trả kết quả`)),
      );
    });
  }
}

/** Chạy ngay trong process (test: vitest không nạp được file worker .ts). Chỉ dừng được trước khi bắt đầu tính. */
export class InProcessCpuTaskRunner implements CpuTaskRunner {
  async run<K extends CpuTaskKey>(
    key: K,
    input: CpuTaskInput<K>,
    options: CpuTaskOptions<K> = {},
  ): Promise<CpuTaskResult<K>> {
    options.signal?.throwIfAborted();
    const task = CPU_TASKS[key] as (
      input: CpuTaskInput<K>,
      emit: (part: CpuTaskPart<K>) => void,
    ) => Promise<CpuTaskResult<K>>;
    // Chép như qua thread để code gọi không lỡ dựa vào việc dùng chung object.
    return task(structuredClone(input), (part) => options.onPart?.(structuredClone(part)));
  }
}
