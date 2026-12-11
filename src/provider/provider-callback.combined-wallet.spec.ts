import { KycTier } from '../users/dto/create-user-dto.js';
import { ProviderCallbackService } from './provider-callback.service.js';

function createMockFn<T extends (...args: any[]) => any>() {
  const calls: Parameters<T>[] = [];
  const fn = ((...args: Parameters<T>) => {
    calls.push(args);
    return (fn as any).impl ? (fn as any).impl(...args) : undefined;
  }) as T & { calls: Parameters<T>[]; impl?: T; mockResolvedValue: (value: any) => void };
  fn.calls = calls;
  fn.mockResolvedValue = (value: any) => {
    (fn as any).impl = (async () => value) as T;
  };
  return fn;
}

describe('ProviderCallbackService account-creation wallet gate for combined KYC', () => {
  const databaseService = {
    customer: {
      findFirst: createMockFn(),
      findMany: createMockFn(),
      update: createMockFn(),
    },
    bvnVerification: { upsert: createMockFn() },
    wallet: {
      findFirst: createMockFn(),
      create: createMockFn(),
      update: createMockFn(),
    },
    providerWebhookEvent: {
      create: createMockFn(),
      update: createMockFn(),
    },
  };
  const mixpanel = { track: createMockFn(), identify: createMockFn() };
  const emailService = { sendKycFailureComplianceEmail: createMockFn() };
  const customerKycService = { bustKycViewCache: createMockFn() };

  let service: ProviderCallbackService;

  beforeEach(() => {
    for (const fn of [
      databaseService.customer.findFirst,
      databaseService.customer.findMany,
      databaseService.customer.update,
      databaseService.bvnVerification.upsert,
      databaseService.wallet.findFirst,
      databaseService.wallet.create,
      mixpanel.track,
      mixpanel.identify,
      customerKycService.bustKycViewCache,
    ]) {
      fn.calls.length = 0;
    }

    databaseService.customer.update.mockResolvedValue({});
    databaseService.bvnVerification.upsert.mockResolvedValue({});
    databaseService.wallet.findFirst.mockResolvedValue(null);
    databaseService.wallet.create.mockResolvedValue({ id: 'wallet-1' });
    customerKycService.bustKycViewCache.mockResolvedValue(undefined);

    service = new ProviderCallbackService(
      databaseService as any,
      mixpanel as any,
      emailService as any,
      customerKycService as any,
    );
  });

  const payload = {
    data: {
      email: 'user@example.com',
      phoneNumber: '08012345678',
      nuban: '0447131004',
      nubanName: 'JANE DOE',
      nubanStatus: 'Active',
    },
  };

  it('creates wallet for Tier_3 combined-KYC customers', async () => {
    databaseService.customer.findFirst.mockResolvedValue({
      id: 'cust-1',
      userId: 'user-1',
      tier: KycTier.Tier_3,
      tier1AccountStatus: 'PENDING',
      providerCustomerId: null,
      tier1CorrelationId: 'corr-1',
      tier1TrackingId: 'track-1',
    });

    const result = await service.handleAccountCreationCallback(payload);

    expect(result).toEqual({ received: true });
    expect(databaseService.wallet.create.calls.length).toBe(1);
    expect(databaseService.wallet.create.calls[0]?.[0].data).toMatchObject({
      customerId: 'cust-1',
      virtualAccountNumber: '0447131004',
      name: 'JANE DOE',
    });
    // Must not overwrite tier on success
    expect(databaseService.customer.update.calls[0]?.[0].data.tier).toBeUndefined();
  });

  it('still creates wallet for Tier_1 customers', async () => {
    databaseService.customer.findFirst.mockResolvedValue({
      id: 'cust-1',
      userId: 'user-1',
      tier: KycTier.Tier_1,
      tier1AccountStatus: 'PENDING',
      providerCustomerId: null,
    });

    await service.handleAccountCreationCallback(payload);
    expect(databaseService.wallet.create.calls.length).toBe(1);
  });

  it('skips wallet for Tier_0 customers', async () => {
    databaseService.customer.findFirst.mockResolvedValue({
      id: 'cust-1',
      userId: 'user-1',
      tier: KycTier.Tier_0,
      tier1AccountStatus: 'PENDING',
      providerCustomerId: null,
    });

    await service.handleAccountCreationCallback(payload);
    expect(databaseService.wallet.create.calls.length).toBe(0);
  });
});
