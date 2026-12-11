import { BadRequestException } from '@nestjs/common';
import { KycTier, Tier1FaceStatus, Tier2UpgradeStatus, Tier3UpgradeStatus } from '../../generated/prisma/enums.js';
import { CustomerKycService } from './customer-kyc.service.js';

function createMockFn<T extends (...args: any[]) => any>() {
  const calls: Parameters<T>[] = [];
  const fn = ((...args: Parameters<T>) => {
    calls.push(args);
    return (fn as any).impl ? (fn as any).impl(...args) : undefined;
  }) as T & {
    calls: Parameters<T>[];
    impl?: T;
    mockResolvedValue: (value: any) => void;
    mockRejectedValue: (value: any) => void;
  };
  fn.calls = calls;
  fn.mockResolvedValue = (value: any) => {
    (fn as any).impl = (async () => value) as T;
  };
  fn.mockRejectedValue = (value: any) => {
    (fn as any).impl = (async () => {
      throw value;
    }) as T;
  };
  return fn;
}

describe('CustomerKycService.startCombinedTier', () => {
  const databaseService = {
    user: { findUnique: createMockFn() },
    customer: {
      findUnique: createMockFn(),
      findFirst: createMockFn(),
      update: createMockFn(),
    },
    bvnVerification: { upsert: createMockFn() },
    ninVerification: { upsert: createMockFn() },
    addressVerification: { upsert: createMockFn() },
  };
  const providerService = {
    tier2PartnershipAccountWithoutOtpV2: createMockFn(),
  };
  const bvnCrypto = {
    normalizeBvn: (v: string) => v.trim(),
    encrypt: (v: string) => `enc:${v}`,
    hash: (v: string) => `hash:${v}`,
  };
  const adminNotificationService = { notifyTierUpgrade: createMockFn() };
  const mixpanel = { track: createMockFn(), identify: createMockFn() };
  const emailService = {};
  const cacheService = { invalidateUserCache: createMockFn() };

  let service: CustomerKycService;

  const dto = {
    bvn: '12345678901',
    nin: '12345678901',
    phoneNumber: '08012345678',
    emailAddress: 'user@example.com',
    residentialAddress: { street: '1 Main St', state: 'Lagos', country: 'Nigeria' },
    liveImageOfFace: 'base64face',
    correlationId: 'corr-1',
  };

  beforeEach(() => {
    for (const fn of [
      databaseService.user.findUnique,
      databaseService.customer.findUnique,
      databaseService.customer.findFirst,
      databaseService.customer.update,
      databaseService.bvnVerification.upsert,
      databaseService.ninVerification.upsert,
      databaseService.addressVerification.upsert,
      providerService.tier2PartnershipAccountWithoutOtpV2,
      adminNotificationService.notifyTierUpgrade,
      mixpanel.track,
      mixpanel.identify,
      cacheService.invalidateUserCache,
    ]) {
      fn.calls.length = 0;
    }

    databaseService.user.findUnique.mockResolvedValue({
      id: 'user-1',
      email: 'user@example.com',
      firstName: 'Jane',
      lastName: 'Doe',
    });
    databaseService.customer.findUnique.mockResolvedValue({
      id: 'cust-1',
      userId: 'user-1',
      tier: KycTier.Tier_0,
    });
    databaseService.customer.findFirst.mockResolvedValue(null);
    databaseService.customer.update.mockResolvedValue({});
    databaseService.bvnVerification.upsert.mockResolvedValue({});
    databaseService.ninVerification.upsert.mockResolvedValue({});
    databaseService.addressVerification.upsert.mockResolvedValue({});
    providerService.tier2PartnershipAccountWithoutOtpV2.mockResolvedValue({
      data: {
        trackingId: 'track-1',
        accountGenerationStatus: 'PENDING',
        addressVerificationStatus: 'PENDING',
      },
    });

    service = new CustomerKycService(
      databaseService as any,
      providerService as any,
      bvnCrypto as any,
      adminNotificationService as any,
      mixpanel as any,
      emailService as any,
      cacheService as any,
      { evaluateForReferredUser: async () => undefined } as any,
      { invalidateCachedStatus: async () => undefined } as any,
    );
  });

  it('rejects non-Tier_0 customers', async () => {
    databaseService.customer.findUnique.mockResolvedValue({
      id: 'cust-1',
      userId: 'user-1',
      tier: KycTier.Tier_1,
    });

    await expect(service.startCombinedTier('user-1', dto)).rejects.toBeInstanceOf(BadRequestException);
    expect(providerService.tier2PartnershipAccountWithoutOtpV2.calls.length).toBe(0);
  });

  it('calls provider combined endpoint and lands on Tier_3 PENDING', async () => {
    const result = await service.startCombinedTier('user-1', dto);

    expect(providerService.tier2PartnershipAccountWithoutOtpV2.calls[0]?.[0]).toMatchObject({
      bvn: '12345678901',
      nin: '12345678901',
      phoneNumber: '08012345678',
      emailAddress: 'user@example.com',
      liveImageOfFace: 'base64face',
      correlationId: 'corr-1',
    });

    const successUpdate = databaseService.customer.update.calls.find(
      (call) => call[0]?.data?.tier === KycTier.Tier_3,
    );
    expect(successUpdate?.[0]?.data).toMatchObject({
      tier: KycTier.Tier_3,
      providerTierCode: 3,
      tier3UpgradeStatus: Tier3UpgradeStatus.PENDING,
      tier2UpgradeStatus: Tier2UpgradeStatus.COMPLETED,
      tier1FaceStatus: Tier1FaceStatus.PENDING,
      tier1AccountStatus: 'PENDING',
      tier1CorrelationId: 'corr-1',
      tier1TrackingId: 'track-1',
    });

    expect(databaseService.ninVerification.upsert.calls.length).toBe(1);
    expect(databaseService.addressVerification.upsert.calls[0]?.[0].create).toMatchObject({
      verified: false,
      providerStatus: 'PENDING',
    });

    expect(result).toMatchObject({
      success: true,
      correlationId: 'corr-1',
      trackingId: 'track-1',
      tier: KycTier.Tier_3,
      tier3UpgradeStatus: Tier3UpgradeStatus.PENDING,
    });
    expect(cacheService.invalidateUserCache.calls[0]?.[0]).toBe('user-1');
  });

  it('resets to Tier_0 when provider call fails', async () => {
    providerService.tier2PartnershipAccountWithoutOtpV2.mockRejectedValue(new Error('partner down'));

    await expect(service.startCombinedTier('user-1', dto)).rejects.toThrow('partner down');

    const resetUpdate = databaseService.customer.update.calls.at(-1);
    expect(resetUpdate?.[0]?.data).toMatchObject({
      tier: KycTier.Tier_0,
      providerTierCode: 0,
      tier1FaceStatus: Tier1FaceStatus.FAILED,
      tier3UpgradeStatus: null,
    });
  });
});
