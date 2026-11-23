import { BadRequestException } from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { ReferralRedemptionService } from './referral-redemption.service.js';
import { ReferralRedemptionStatus } from '../../generated/prisma/enums.js';

function mockFn<T extends (...args: any[]) => any>(impl?: T) {
  const fn = ((...args: any[]) => {
    (fn as any).calls.push(args);
    return impl?.(...args);
  }) as T & { calls: any[] };
  fn.calls = [];
  return fn;
}

describe('ReferralRedemptionService', () => {
  const configService = {
    getConfig: mockFn(async () => 10),
  };
  const campaignService = {
    logActivity: mockFn(async () => undefined),
  };

  function makeDb(balance = new Decimal(1000)) {
    const state = {
      balance,
      lifetimeEarned: balance,
      lifetimeRedeemed: new Decimal(0),
    };

    const db: any = {
      referralPointsBalance: {
        findUnique: mockFn(async () => ({ ...state })),
        update: mockFn(async ({ data }: any) => {
          if (data.balance != null) state.balance = data.balance;
          if (data.lifetimeRedeemed != null) state.lifetimeRedeemed = data.lifetimeRedeemed;
          return { ...state };
        }),
      },
      bankAccount: {
        findFirst: mockFn(async () => ({
          bankCode: '058',
          accountNumber: '1234567890',
          accountName: 'Test User',
        })),
      },
      referralRedemption: {
        create: mockFn(async ({ data }: any) => ({
          id: 'red-1',
          ...data,
          createdAt: new Date(),
        })),
        findUnique: mockFn(async () => ({
          id: 'red-1',
          userId: 'u1',
          points: new Decimal(500),
          nairaAmount: new Decimal(5000),
          status: ReferralRedemptionStatus.PENDING_REVIEW,
        })),
        update: mockFn(async ({ data }: any) => ({
          id: 'red-1',
          userId: 'u1',
          points: new Decimal(500),
          nairaAmount: new Decimal(5000),
          ...data,
        })),
      },
      referralPointsLedger: {
        create: mockFn(async () => ({})),
      },
      adminActionLog: {
        create: mockFn(async () => ({})),
      },
      referral: {
        findFirst: mockFn(async () => ({ campaignId: 'camp-1' })),
      },
      $transaction: mockFn(async (fn: any) => fn(db)),
    };
    return db;
  }

  it('createClaim rejects zero balance', async () => {
    const db = makeDb(new Decimal(0));
    const service = new ReferralRedemptionService(
      db as any,
      configService as any,
      campaignService as any,
    );
    await expect(service.createClaim('u1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('approve marks redemption completed and logs', async () => {
    campaignService.logActivity.calls = [];
    const db = makeDb(new Decimal(500));
    const service = new ReferralRedemptionService(
      db as any,
      configService as any,
      campaignService as any,
    );
    const result = await service.approve('red-1', 'admin-1');
    expect(result.status).toBe(ReferralRedemptionStatus.COMPLETED);
    expect(db.adminActionLog.create.calls.length).toBeGreaterThan(0);
    expect(campaignService.logActivity.calls.length).toBeGreaterThan(0);
  });

  it('reject restores points', async () => {
    const db = makeDb(new Decimal(0));
    const service = new ReferralRedemptionService(
      db as any,
      configService as any,
      campaignService as any,
    );
    const result = await service.reject('red-1', 'admin-1', 'Incomplete details');
    expect(result.status).toBe(ReferralRedemptionStatus.REJECTED);
    expect(db.referralPointsLedger.create.calls.length).toBeGreaterThan(0);
  });
});
