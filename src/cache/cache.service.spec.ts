import { CacheService } from './cache.service.js';

describe('CacheService', () => {
  it('converts TTL seconds to milliseconds for cache-manager', async () => {
    const set = async (...args: unknown[]) => {
      set.calls.push(args);
    };
    set.calls = [] as unknown[][];
    const cacheManager = { set, get: async () => undefined, del: async () => undefined, clear: async () => undefined };
    const service = new CacheService(cacheManager as never);

    await service.set('banks-list', [{ bankcode: '035' }], 3600);

    expect(set.calls[0]).toEqual(['banks-list', [{ bankcode: '035' }], 3_600_000]);
  });
});
