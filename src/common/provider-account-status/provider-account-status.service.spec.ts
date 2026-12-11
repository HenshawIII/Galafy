import { ForbiddenException } from '@nestjs/common';
import { ProviderAccountStatusService } from './provider-account-status.service.js';

function mockFn<T extends (...args: unknown[]) => unknown>(impl?: T) {
  const fn = (...args: Parameters<T>) => {
    fn.calls.push(args);
    return impl?.(...args);
  };
  fn.calls = [] as Parameters<T>[];
  fn.mockResolvedValue = (value: unknown) => {
    const resolved = (..._args: Parameters<T>) => value;
    resolved.calls = fn.calls;
    return resolved as T;
  };
  fn.mockRejectedValue = (error: unknown) => {
    const rejected = (..._args: Parameters<T>) => Promise.reject(error);
    rejected.calls = fn.calls;
    return rejected as T;
  };
  return fn as T & {
    calls: Parameters<T>[];
    mockResolvedValue: (v: unknown) => T;
    mockRejectedValue: (e: unknown) => T;
  };
}

describe('ProviderAccountStatusService', () => {
  const databaseService = {
    customer: {
      findUnique: mockFn(),
    },
  };
  const providerService = {
    getPartnerAccountKycStatus: mockFn(),
  };
  const cacheService = {
    get: mockFn(async () => undefined),
    set: mockFn(async () => undefined),
    del: mockFn(async () => undefined),
  };

  let service: ProviderAccountStatusService;

  beforeEach(() => {
    databaseService.customer.findUnique = mockFn();
    providerService.getPartnerAccountKycStatus = mockFn();
    cacheService.get = mockFn(async () => undefined);
    cacheService.set = mockFn(async () => undefined);
    cacheService.del = mockFn(async () => undefined);
    service = new ProviderAccountStatusService(
      databaseService as never,
      providerService as never,
      cacheService as never,
    );
  });

  it('assertProviderAllowsOutbound throws when provider account is INACTIVE', async () => {
    databaseService.customer.findUnique = mockFn(async () => ({
      tier1Nuban: '0447131004',
      wallets: [],
    }));
    providerService.getPartnerAccountKycStatus = mockFn(async () => ({
      data: {
        accountNumber: '0447131004',
        accountStatus: 'INACTIVE',
        restrictionStatus: 'D',
      },
    }));

    await expect(service.assertProviderAllowsOutbound('customer-1')).rejects.toThrow(ForbiddenException);
  });

  it('assertProviderAllowsOutbound passes when provider account is ACTIVE', async () => {
    databaseService.customer.findUnique = mockFn(async () => ({
      tier1Nuban: '0447131004',
      wallets: [],
    }));
    providerService.getPartnerAccountKycStatus = mockFn(async () => ({
      data: {
        accountNumber: '0447131004',
        accountStatus: 'ACTIVE',
        restrictionStatus: null,
      },
    }));

    await expect(service.assertProviderAllowsOutbound('customer-1')).resolves.toBeUndefined();
  });

  it('fetchPartnerAccountStatus returns cached snapshot without calling provider', async () => {
    const snapshot = {
      accountNumber: '0447131004',
      accountName: 'ADA',
      accountTier: 'Tier 1 Partnership Account',
      accountStatus: 'ACTIVE' as const,
      restrictionStatus: null,
    };
    cacheService.get = mockFn(async () => snapshot);
    const result = await service.fetchPartnerAccountStatus('0447131004');
    expect(result).toEqual(snapshot);
    expect(providerService.getPartnerAccountKycStatus.calls.length).toBe(0);
  });

  it('assertProviderAllowsOutbound fail-opens when provider call fails', async () => {
    databaseService.customer.findUnique = mockFn(async () => ({
      tier1Nuban: '0447131004',
      wallets: [],
    }));
    providerService.getPartnerAccountKycStatus = mockFn(async () => {
      throw new Error('provider down');
    });

    await expect(service.assertProviderAllowsOutbound('customer-1')).resolves.toBeUndefined();
  });
});
