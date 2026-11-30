import type { PostBuildItem, PostBuildOutput } from '../recommend/domain/contracts.js';
import { BUILDERS } from '../recommend/domain/registry.js';
import { buildIndex } from '../search/domain/explore/build.js';
import type { CountRow, ExploreObject, IndexedDoc } from '../search/domain/explore/types.js';
import { toTypesenseDocWithHash } from '../search/infra/typesense-mapper.js';

/**
 * Phần tính nặng (CPU) của job discovery, chạy trong worker_thread (CpuTaskRunner). Chỉ hàm thuần trên dữ liệu đã đọc sẵn:
 * không Nest, không DB, không facade. Luồng chính đọc → chép sang thread → thread tính → trả về → luồng chính ghi.
 * Kết quả lớn gửi dần từng phần (`emit`) để luồng chính mỗi lần chỉ nhận một lô nhỏ, không đứng lâu vì deserialize.
 */
const DOC_CHUNK = 1_000;
const COUNT_CHUNK = 20_000;

export type PostScoresPart =
  { key: string; ok: true; out: PostBuildOutput[] } | { key: string; ok: false; message: string };
export type ExplorePart = { docs: IndexedDoc[] } | { ndjson: string } | { counts: CountRow[] };

export interface CpuTaskDefs {
  /** Chạy các post builder trên cùng một tập bài; mỗi builder một phần (lỗi của builder nào chỉ hỏng builder đó). */
  'recommend.postScores': {
    input: { items: PostBuildItem[]; now: string; builderKeys: string[] };
    part: PostScoresPart;
    result: void;
  };
  /** Dựng chỉ mục khám phá (Postgres): tài liệu theo lô + bộ đếm theo lô. */
  'explore.index': { input: { objects: ExploreObject[] }; part: ExplorePart; result: { total: number } };
  /**
   * Dựng chỉ mục rồi lập phần cần ghi lên Typesense. `indexed` = [id, content_hash] đang có trên collection hiện tại
   * (đối soát: chỉ gửi mục mới/đổi, trả id cần xoá); null = dựng collection mới (gửi hết).
   */
  'explore.typesensePlan': {
    input: { objects: ExploreObject[]; indexed: Array<[string, string | undefined]> | null };
    part: ExplorePart;
    result: { total: number; changed: number; removed: string[] };
  };
}
export type CpuTaskKey = keyof CpuTaskDefs;
export type CpuTaskInput<K extends CpuTaskKey> = CpuTaskDefs[K]['input'];
export type CpuTaskPart<K extends CpuTaskKey> = CpuTaskDefs[K]['part'];
export type CpuTaskResult<K extends CpuTaskKey> = CpuTaskDefs[K]['result'];
type CpuTask<K extends CpuTaskKey> = (
  input: CpuTaskInput<K>,
  emit: (part: CpuTaskPart<K>) => void,
) => Promise<CpuTaskResult<K>>;

function emitCounts(counts: readonly CountRow[], emit: (part: ExplorePart) => void) {
  for (let i = 0; i < counts.length; i += COUNT_CHUNK) emit({ counts: counts.slice(i, i + COUNT_CHUNK) });
}

/** Tính điểm một post builder rồi kiểm featuresSchema. */
export async function buildPostScores(
  key: string,
  items: PostBuildItem[],
  now: Date,
): Promise<PostBuildOutput[]> {
  const entry = BUILDERS.get(key);
  if (entry?.kind !== 'post') throw new Error(`Không có post builder ${key}`);
  const out = await entry.builder.build(items, now);
  for (const o of out) entry.builder.featuresSchema.parse(o.features);
  return out;
}

export const CPU_TASKS: { [K in CpuTaskKey]: CpuTask<K> } = {
  'recommend.postScores': async ({ items, now, builderKeys }, emit) => {
    const at = new Date(now);
    for (const key of builderKeys) {
      try {
        emit({ key, ok: true, out: await buildPostScores(key, items, at) });
      } catch (error) {
        emit({ key, ok: false, message: error instanceof Error ? error.message : String(error) });
      }
    }
  },

  'explore.index': async ({ objects }, emit) => {
    const index = buildIndex(objects);
    for (let i = 0; i < index.docs.length; i += DOC_CHUNK) emit({ docs: index.docs.slice(i, i + DOC_CHUNK) });
    emitCounts(index.counts, emit);
    return { total: index.docs.length };
  },

  'explore.typesensePlan': async ({ objects, indexed }, emit) => {
    const index = buildIndex(objects);
    const remaining = indexed ? new Map(indexed) : null;
    let lines: string[] = [];
    let changed = 0;
    for (const d of index.docs) {
      const doc = toTypesenseDocWithHash(d);
      const isSame = remaining?.get(d.id) === doc.content_hash;
      remaining?.delete(d.id);
      if (isSame) continue;
      lines.push(JSON.stringify(doc));
      changed += 1;
      if (lines.length === DOC_CHUNK) {
        emit({ ndjson: lines.join('\n') });
        lines = [];
      }
    }
    if (lines.length) emit({ ndjson: lines.join('\n') });
    emitCounts(index.counts, emit);
    return { total: index.docs.length, changed, removed: remaining ? [...remaining.keys()] : [] };
  },
};
