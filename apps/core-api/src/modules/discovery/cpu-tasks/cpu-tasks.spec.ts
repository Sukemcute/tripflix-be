import { buildIndex } from '../search/domain/explore/build.js';
import type { ExploreObject } from '../search/domain/explore/types.js';
import { toTypesenseDocWithHash } from '../search/infra/typesense-mapper.js';
import { InProcessCpuTaskRunner, ThreadCpuTaskRunner, type CpuTaskMessage } from './cpu-task-runner.js';
import { CPU_TASKS, type ExplorePart, type PostScoresPart } from './cpu-tasks.js';

const workers = vi.hoisted(
  () =>
    [] as Array<{
      workerData: unknown;
      terminate: ReturnType<typeof vi.fn>;
      emit: (e: string, v: unknown) => boolean;
    }>,
);
vi.mock('node:worker_threads', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class FakeWorker extends Emitter {
    readonly terminate = vi.fn(async () => 0);
    constructor(
      _url: URL,
      readonly options: { workerData: unknown },
    ) {
      super();
      workers.push({
        workerData: options.workerData,
        terminate: this.terminate,
        emit: (e, v) => this.emit(e, v),
      });
    }
  }
  return { Worker: FakeWorker };
});

const objects: ExploreObject[] = [
  {
    id: 'hotel:H1',
    refId: 'H1',
    kind: 'stay',
    title: 'Resort Đà Lạt',
    place: 'Đà Lạt',
    priceNight: 1_500_000,
    stars: 4,
  },
  {
    id: 'post:P1',
    refId: 'P1',
    kind: 'post',
    title: 'Review Đà Lạt',
    place: 'Đà Lạt',
    likes: 5,
    n: 1,
    createdAt: '2026-11-01T00:00:00Z',
  },
];

async function collect<P>(run: (emit: (part: P) => void) => Promise<unknown>) {
  const parts: P[] = [];
  const result = await run((p) => parts.push(p));
  return { parts, result };
}

describe('CPU_TASKS', () => {
  it('explore.index: gửi tài liệu và bộ đếm theo lô, khớp buildIndex', async () => {
    const { parts, result } = await collect<ExplorePart>((emit) =>
      CPU_TASKS['explore.index']({ objects }, emit),
    );
    const expected = buildIndex(objects);
    expect(result).toEqual({ total: 2 });
    expect(parts.flatMap((p) => ('docs' in p ? p.docs : []))).toEqual(expected.docs);
    expect(parts.flatMap((p) => ('counts' in p ? p.counts : []))).toEqual(expected.counts);
  });

  it('explore.typesensePlan chưa có chỉ mục: NDJSON chứa mọi tài liệu, không xoá gì', async () => {
    const { parts, result } = await collect<ExplorePart>((emit) =>
      CPU_TASKS['explore.typesensePlan']({ objects, indexed: null }, emit),
    );
    const lines = parts.flatMap((p) => ('ndjson' in p ? p.ndjson.split('\n') : []));
    expect(lines.map((l) => (JSON.parse(l) as { id: string }).id)).toEqual(['hotel:H1', 'post:P1']);
    expect(result).toEqual({ total: 2, changed: 2, removed: [] });
  });

  it('explore.typesensePlan đối soát: bỏ mục cùng hash, trả id không còn trong nguồn', async () => {
    const hotel = buildIndex(objects).docs.find((d) => d.id === 'hotel:H1')!;
    const indexed: Array<[string, string | undefined]> = [
      ['hotel:H1', toTypesenseDocWithHash(hotel).content_hash],
      ['post:P1', 'hash-cu'],
      ['post:GONE', 'x'],
    ];
    const { parts, result } = await collect<ExplorePart>((emit) =>
      CPU_TASKS['explore.typesensePlan']({ objects, indexed }, emit),
    );
    const ndjson = parts.flatMap((p) => ('ndjson' in p ? [p.ndjson] : []));
    expect(ndjson).toHaveLength(1);
    expect(ndjson[0]).toContain('"id":"post:P1"');
    expect(ndjson[0]).not.toContain('hotel:H1');
    expect(result).toEqual({ total: 2, changed: 1, removed: ['post:GONE'] });
  });

  it('recommend.postScores: builder lỗi chỉ hỏng phần của nó, builder sau vẫn chạy', async () => {
    const { parts } = await collect<PostScoresPart>((emit) =>
      CPU_TASKS['recommend.postScores'](
        { items: [], now: '2026-11-30T00:00:00Z', builderKeys: ['khong-co@v0', 'hot@v0'] },
        emit,
      ),
    );
    expect(parts).toEqual([
      { key: 'khong-co@v0', ok: false, message: expect.stringContaining('khong-co@v0') },
      { key: 'hot@v0', ok: true, out: [] },
    ]);
  });
});

describe('InProcessCpuTaskRunner', () => {
  it('signal đã huỷ thì không tính', async () => {
    const controller = new AbortController();
    controller.abort(new Error('Dừng khẩn cấp: thử'));
    await expect(
      new InProcessCpuTaskRunner().run('explore.index', { objects }, { signal: controller.signal }),
    ).rejects.toThrow('Dừng khẩn cấp: thử');
  });

  it('chép input như qua thread: task không đụng object của bên gọi', async () => {
    const input = { objects: objects.map((o) => ({ ...o })) };
    const parts: ExplorePart[] = [];
    await new InProcessCpuTaskRunner().run('explore.index', input, { onPart: (p) => parts.push(p) });
    const doc = parts.flatMap((p) => ('docs' in p ? p.docs : []))[0]!;
    expect(doc.obj).not.toBe(input.objects[0]);
  });
});

describe('ThreadCpuTaskRunner', () => {
  const lastWorker = () => workers.at(-1)!;
  const send = (message: CpuTaskMessage) => lastWorker().emit('message', message);

  it('gửi key + input qua workerData, nhận từng phần rồi kết quả, đóng thread', async () => {
    const parts: unknown[] = [];
    const promise = new ThreadCpuTaskRunner().run(
      'explore.index',
      { objects },
      { onPart: (p) => parts.push(p) },
    );
    expect(lastWorker().workerData).toEqual({ key: 'explore.index', input: { objects } });
    send({ type: 'part', part: { docs: [] } });
    send({ type: 'done', result: { total: 0 } });
    await expect(promise).resolves.toEqual({ total: 0 });
    expect(parts).toEqual([{ docs: [] }]);
    expect(lastWorker().terminate).toHaveBeenCalledTimes(1);
  });

  it('dừng khẩn cấp giữa lúc tính: kill thread ngay, ném lý do dừng, bỏ phần gửi muộn', async () => {
    const controller = new AbortController();
    const parts: unknown[] = [];
    const promise = new ThreadCpuTaskRunner().run(
      'explore.index',
      { objects },
      { signal: controller.signal, onPart: (p) => parts.push(p) },
    );
    controller.abort(new Error('Dừng khẩn cấp: thử'));
    await expect(promise).rejects.toThrow('Dừng khẩn cấp: thử');
    expect(lastWorker().terminate).toHaveBeenCalledTimes(1);
    send({ type: 'part', part: { docs: [] } });
    expect(parts).toEqual([]);
  });

  it('task ném lỗi hoặc thread chết mà không trả kết quả: reject', async () => {
    const failed = new ThreadCpuTaskRunner().run('explore.index', { objects });
    send({ type: 'error', message: 'hỏng' });
    await expect(failed).rejects.toThrow('hỏng');

    const crashed = new ThreadCpuTaskRunner().run('explore.index', { objects });
    lastWorker().emit('exit', 1);
    await expect(crashed).rejects.toThrow('mã 1');
  });

  it('signal đã huỷ từ trước thì không mở thread', async () => {
    const before = workers.length;
    const controller = new AbortController();
    controller.abort(new Error('Dừng khẩn cấp: thử'));
    await expect(
      new ThreadCpuTaskRunner().run('explore.index', { objects }, { signal: controller.signal }),
    ).rejects.toThrow('Dừng khẩn cấp: thử');
    expect(workers.length).toBe(before);
  });
});
