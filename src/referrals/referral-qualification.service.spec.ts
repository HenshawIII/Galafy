import { Decimal } from '@prisma/client/runtime/library';
import { ReferralQualificationService } from './referral-qualification.service.js';
import { KycTier, ReferralCampaignStatus } from '../../generated/prisma/enums.js';

function mockFn<T extends (...args: any[]) => any>(impl?: T) {
  const fn = ((...args: any[]) => {
    (fn as any).calls.push(args);
    return impl?.(...args);
  }) as T & { calls: any[] };
  fn.calls = [];
  return fn;
}

describe('ReferralQualificationService.isQualified', () => {
  const rewardService = { awardForQualifiedReferral: mockFn(async () => true) };

  function makeService(overrides?: {
    tier?: KycTier;
    depositTotal?: Decimal;
  }) {
    const databaseService = {
      customer: {
        findUnique: mockFn(async () =>
          overrides?.tier != null
            ? { tier: overrides.tier, wallets: [{ id: 'w1' }] }
            : { tier: KycTier.Tier_0, wallets: [{ id: 'w1' }] },
        ),
      },
      fundingTransaction: {
        aggregate: mockFn(async () => ({
          _sum: { amount: overrides?.depositTotal ?? new Decimal(0) },
        })),
      },
      referral: {
        findUnique: mockFn(),
        update: mockFn(),
      },
    };
    return {
      service: new ReferralQualificationService(databaseService as any, rewardService as any),
      databaseService,
    };
  }

  const baseCampaign = {
    requireKyc: false,
    minKycTier: null as KycTier | null,
    requireMinDeposit: false,
    minDepositAmount: null as Decimal | null,
    status: ReferralCampaignStatus.ACTIVE,
  };

  it('qualifies immediately when no criteria enabled', async () => {
    const { service } = makeService();
    await expect(service.isQualified('u1', baseCampaign)).resolves.toBe(true);
  });

  it('requires KYC tier when requireKyc is on', async () => {
    const { service } = makeService({ tier: KycTier.Tier_0 });
    await expect(
      service.isQualified('u1', {
        ...baseCampaign,
        requireKyc: true,
        minKycTier: KycTier.Tier_1,
      }),
    ).resolves.toBe(false);

    const { service: s2 } = makeService({ tier: KycTier.Tier_2 });
    await expect(
      s2.isQualified('u1', {
        ...baseCampaign,
        requireKyc: true,
        minKycTier: KycTier.Tier_1,
      }),
    ).resolves.toBe(true);
  });

  it('requires minimum deposit when enabled', async () => {
    const { service } = makeService({ depositTotal: new Decimal(50_000) });
    await expect(
      service.isQualified('u1', {
        ...baseCampaign,
        requireMinDeposit: true,
        minDepositAmount: new Decimal(100_000),
      }),
    ).resolves.toBe(false);

    const { service: s2 } = makeService({ depositTotal: new Decimal(150_000) });
    await expect(
      s2.isQualified('u1', {
        ...baseCampaign,
        requireMinDeposit: true,
        minDepositAmount: new Decimal(100_000),
      }),
    ).resolves.toBe(true);
  });

  it('ANDs KYC and deposit when both enabled', async () => {
    const { service } = makeService({
      tier: KycTier.Tier_1,
      depositTotal: new Decimal(50_000),
    });
    await expect(
      service.isQualified('u1', {
        ...baseCampaign,
        requireKyc: true,
        minKycTier: KycTier.Tier_1,
        requireMinDeposit: true,
        minDepositAmount: new Decimal(100_000),
      }),
    ).resolves.toBe(false);

    const { service: s2 } = makeService({
      tier: KycTier.Tier_1,
      depositTotal: new Decimal(100_000),
    });
    await expect(
      s2.isQualified('u1', {
        ...baseCampaign,
        requireKyc: true,
        minKycTier: KycTier.Tier_1,
        requireMinDeposit: true,
        minDepositAmount: new Decimal(100_000),
      }),
    ).resolves.toBe(true);
  });

  it('rejects ended campaigns', async () => {
    const { service } = makeService({ tier: KycTier.Tier_3 });
    await expect(
      service.isQualified('u1', {
        ...baseCampaign,
        status: ReferralCampaignStatus.ENDED,
        requireKyc: true,
        minKycTier: KycTier.Tier_1,
      }),
    ).resolves.toBe(false);
  });

  it('getQualificationProgress reports KYC and deposit flags', async () => {
    const { service } = makeService({
      tier: KycTier.Tier_0,
      depositTotal: new Decimal(2_000),
    });
    const progress = await service.getQualificationProgress('u1', {
      ...baseCampaign,
      requireKyc: true,
      minKycTier: KycTier.Tier_1,
      requireMinDeposit: true,
      minDepositAmount: new Decimal(5_000),
    });
    expect(progress.kycMet).toBe(false);
    expect(progress.currentTier).toBe(KycTier.Tier_0);
    expect(progress.requiredTier).toBe(KycTier.Tier_1);
    expect(progress.depositTotal).toBe('2000.00');
    expect(progress.depositRequired).toBe('5000.00');
    expect(progress.depositMet).toBe(false);
    expect(progress.qualified).toBe(false);
  });

  it('getQualificationProgress marks qualified when criteria met', async () => {
    const { service } = makeService({
      tier: KycTier.Tier_2,
      depositTotal: new Decimal(10_000),
    });
    const progress = await service.getQualificationProgress('u1', {
      ...baseCampaign,
      requireKyc: true,
      minKycTier: KycTier.Tier_1,
      requireMinDeposit: true,
      minDepositAmount: new Decimal(5_000),
    });
    expect(progress.kycMet).toBe(true);
    expect(progress.depositMet).toBe(true);
    expect(progress.qualified).toBe(true);
  });
});
