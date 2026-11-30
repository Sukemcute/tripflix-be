import type { TypesenseClient } from '../../search/infra/typesense.client.js';
import { TypesenseTasteRetrieval } from './typesense-taste.retrieval.js';

describe('TypesenseTasteRetrieval', () => {
  it('một multi_search: nơi theo ngăn place_bins, tag theo exp_bins/hashtag (bỏ tag trào lưu); chỉ trả id bài, không trùng', async () => {
    const multiSearch = vi.fn(async () => [
      { hits: [{ document: { id: 'post:A' } }, { document: { id: 'post:B' } }] },
      { hits: [{ document: { id: 'post:B' } }, { document: { id: 'hotel:H' } }] },
    ]);
    const retrieval = new TypesenseTasteRetrieval({ multiSearch } as unknown as TypesenseClient, 'explore');
    const ids = await retrieval.findPostIds({ places: ['da-lat'], tags: ['fyp', 'homestay'], postType: 'video', hasPlan: false, limitPerSource: 150 });
    expect(ids).toEqual(['A', 'B']);
    expect(multiSearch).toHaveBeenCalledWith(
      [
        expect.objectContaining({ filter_by: 'vertical:=`videos` && place_bins:=[`da-lat`]', include_fields: 'id', per_page: 150 }),
        expect.objectContaining({ filter_by: 'vertical:=`videos` && (exp_bins:=[`homestay`] || tags_folded:=[`homestay`])' }),
      ],
      { collection: 'explore' },
    );
  });

  it('kiểu chuyến: thêm một nguồn neo vào nơi, khớp ít nhất một chiều (chi phí, đi cùng, độ dài)', async () => {
    const multiSearch = vi.fn(async () => [{ hits: [] }, { hits: [] }, { hits: [{ document: { id: 'post:C' } }] }]);
    const retrieval = new TypesenseTasteRetrieval({ multiSearch } as unknown as TypesenseClient);
    const style = { cost: ['binh_dan'], with: ['gia_dinh', 'cap_doi'], len: [] };
    expect(await retrieval.findPostIds({ places: ['da-lat'], tags: ['nui'], style, postType: null, hasPlan: false, limitPerSource: 150 })).toEqual(['C']);
    const searches = (multiSearch.mock.calls as unknown as Array<[Array<{ filter_by: string }>]>)[0]![0];
    expect(searches).toHaveLength(3);
    expect(searches[2]!.filter_by).toBe(
      'vertical:=[`plans`,`videos`] && place_bins:=[`da-lat`] && (cost_bins:=[`binh_dan`] || with_bins:=[`gia_dinh`,`cap_doi`])',
    );
  });

  it('kiểu chuyến không có nơi: neo vào chủ đề; không có chiều nào thì không thêm nguồn', async () => {
    const multiSearch = vi.fn(async () => [{ hits: [] }, { hits: [] }]);
    const retrieval = new TypesenseTasteRetrieval({ multiSearch } as unknown as TypesenseClient);
    await retrieval.findPostIds({ places: [], tags: ['nui'], style: { cost: [], with: [], len: ['ngan'] }, postType: 'video', hasPlan: false, limitPerSource: 10 });
    expect((multiSearch.mock.calls as unknown as Array<[Array<{ filter_by: string }>]>)[0]![0].map((s) => s.filter_by)).toEqual([
      'vertical:=`videos` && (exp_bins:=[`nui`] || tags_folded:=[`nui`])',
      'vertical:=`videos` && exp_bins:=[`nui`] && (len_bins:=[`ngan`])',
    ]);
    multiSearch.mockClear();
    await retrieval.findPostIds({ places: [], tags: ['nui'], style: { cost: [], with: [], len: [] }, postType: 'video', hasPlan: false, limitPerSource: 10 });
    expect((multiSearch.mock.calls as unknown as Array<[unknown[]]>)[0]![0]).toHaveLength(1);
  });

  it('không còn nơi/tag dùng được thì không gọi Typesense', async () => {
    const multiSearch = vi.fn();
    const retrieval = new TypesenseTasteRetrieval({ multiSearch } as unknown as TypesenseClient);
    expect(await retrieval.findPostIds({ places: [], tags: ['fyp'], postType: null, hasPlan: false, limitPerSource: 150 })).toEqual([]);
    expect(multiSearch).not.toHaveBeenCalled();
  });

  it('search con lỗi thì ném (use case bắt và dùng hot/fresh)', async () => {
    const multiSearch = vi.fn(async () => [{ code: 400, error: 'bad filter' }]);
    const retrieval = new TypesenseTasteRetrieval({ multiSearch } as unknown as TypesenseClient);
    await expect(retrieval.findPostIds({ places: ['da-lat'], tags: [], postType: null, hasPlan: false, limitPerSource: 10 })).rejects.toThrow('bad filter');
  });

  it('mode has_plan: chỉ lấy bài có lịch trình (section plan), khỏi lấy về rồi bị Postgres bỏ', async () => {
    const multiSearch = vi.fn(async () => [{ hits: [] }]);
    const retrieval = new TypesenseTasteRetrieval({ multiSearch } as unknown as TypesenseClient);
    await retrieval.findPostIds({ places: ['da-lat'], tags: [], postType: null, hasPlan: true, limitPerSource: 150 });
    expect(multiSearch).toHaveBeenCalledWith(
      [expect.objectContaining({ filter_by: 'vertical:=[`plans`,`videos`] && sections:=[`plan`] && place_bins:=[`da-lat`]' })],
      { collection: 'explore' },
    );
  });
});
