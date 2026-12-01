import { BankDirectoryService, PROVIDER_BANKS_CACHE_KEY, PROVIDER_BANKS_CACHE_TTL_SEC } from './bank-directory.service.js';

function mockFn<T extends (...args: unknown[]) => unknown>(impl?: T) {
  const fn = (...args: Parameters<T>) => {
    fn.calls.push(args);
    return impl?.(...args);
  };
  fn.calls = [] as Parameters<T>[];
  return fn as T & { calls: Parameters<T>[] };
}

describe('BankDirectoryService', () => {
  it('returns cached banks without calling the provider', async () => {
    const banks = [{ bankcode: '035', bankname: 'WEMA BANK' }];
    const cacheService = {
      get: mockFn(async () => banks),
      set: mockFn(async () => undefined),
    };
    const providerService = {
      getBanks: mockFn(async () => []),
    };
    const service = new BankDirectoryService(providerService as never, cacheService as never);

    await expect(service.getBanks()).resolves.toEqual(banks);
    expect(providerService.getBanks.calls.length).toBe(0);
  });

  it('fetches from the provider on cache miss and stores for 24 hours', async () => {
    const banks = [{ bankcode: '035', bankname: 'WEMA BANK' }];
    const cacheService = {
      get: mockFn(async () => undefined),
      set: mockFn(async () => undefined),
    };
    const providerService = {
      getBanks: mockFn(async () => banks),
    };
    const service = new BankDirectoryService(providerService as never, cacheService as never);

    await expect(service.getBanks()).resolves.toEqual(banks);
    expect(cacheService.set.calls[0]).toEqual([PROVIDER_BANKS_CACHE_KEY, banks, PROVIDER_BANKS_CACHE_TTL_SEC]);
  });
});
