import { CommerceCacheInvalidator } from './cache-invalidator.js';

describe('CommerceCacheInvalidator', () => {
  it('làm mới nguồn trước rồi mới bỏ cache, dù đăng ký theo thứ tự nào', async () => {
    const invalidator = new CommerceCacheInvalidator();
    const order: string[] = [];
    invalidator.registerCache('cache', () => void order.push('cache'));
    invalidator.registerSource('snapshot', async () => {
      await Promise.resolve();
      order.push('snapshot');
    });
    await invalidator.invalidate('test');
    expect(order).toEqual(['snapshot', 'cache']);
  });

  it('một bước lỗi không chặn các bước sau và không ném lỗi', async () => {
    const invalidator = new CommerceCacheInvalidator();
    const cleared = vi.fn();
    invalidator.registerSource('snapshot', () => Promise.reject(new Error('db')));
    invalidator.registerCache('cache', cleared);
    await expect(invalidator.invalidate('test')).resolves.toBeUndefined();
    expect(cleared).toHaveBeenCalledOnce();
  });
});
