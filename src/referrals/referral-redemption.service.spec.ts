import { BadRequestException } from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { ReferralRedemptionService } from './referral-redemption.service.js';
import {
  ReferralRedemptionStatus,
  TransactionStatus,
} from '../../generated/prisma/enums.js';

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
  const organizationWalletService = {
    getAdminWalletRecord: mockFn(async () => ({
      id: 'org-w',
      currencyId: 'ngn',
      virtualAccountNumber: 'ORGVA001',
    })),
  };
  const providerService = {
    processClientTransfer: mockFn(async () => ({ status: 'Pending' })),
  };

  const prevSecurity = process.env.ADMIN_DEBIT_WALLET_SECURITY_INFO;

  beforeAll(() => {
    process.env.ADMIN_DEBIT_WALLET_SECURITY_INFO = 'test-security';
  });

  afterAll(() => {
    if (prevSecurity === undefined) {
      delete process.env.ADMIN_DEBIT_WALLET_SECURITY_INFO;
    } else {
      process.env.ADMIN_DEBIT_WALLET_SECURITY_INFO = prevSecurity;
    }
  });

  function makeDb(balance = new Decimal(1000), redemptionOverrides: Record<string, unknown> = {}) {
    const state = {
      balance,
      lifetimeEarned: balance,
      lifetimeRedeemed: new Decimal(0),
    };

    const redemption = {
      id: 'red-1',
      userId: 'u1',
      points: new Decimal(500),
      nairaAmount: new Decimal(5000),
      status: ReferralRedemptionStatus.PENDING_REVIEW,
      payoutReference: null as string | null,
      ...redemptionOverrides,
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
      customer: {
        findUnique: mockFn(async () => ({
          firstName: 'Test',
          lastName: 'User',
          wallets: [
            {
              id: 'uw1',
              currencyId: 'ngn',
              virtualAccountNumber: 'USERVA001',
              virtualBankCode: '035',
              virtualBankName: 'WEMA BANK',
            },
          ],
        })),
      },
      wallet: {
        findFirst: mockFn(async () => null),
      },
      transaction: {
        create: mockFn(async ({ data }: any) => ({ id: 'txn-1', ...data })),
        findUnique: mockFn(async () => null),
        update: mockFn(async ({ data }: any) => ({ ...data })),
      },
      referralRedemption: {
        create: mockFn(async ({ data }: any) => ({
          id: 'red-1',
          ...data,
          createdAt: new Date(),
        })),
        findUnique: mockFn(async () => ({ ...redemption })),
        findMany: mockFn(async () => [{ ...redemption, createdAt: new Date(), reviewedAt: null }]),
        count: mockFn(async () => 1),
        update: mockFn(async ({ data }: any) => {
          Object.assign(redemption, data);
          return { ...redemption };
        }),
      },
      referralPointsLedger: {
        create: mockFn(async () => ({})),
        findMany: mockFn(async () => [
          {
            id: 'led-1',
            delta: new Decimal(500),
            reason: 'REFERRER_REWARD',
            balanceAfter: new Decimal(500),
            referralId: 'ref-1',
            redemptionId: null,
            createdAt: new Date(),
          },
        ]),
        count: mockFn(async () => 1),
      },
      adminActionLog: {
        create: mockFn(async () => ({})),
      },
      referral: {
        findFirst: mockFn(async () => ({ campaignId: 'camp-1' })),
        count: mockFn(async () => 2),
      },
      $transaction: mockFn(async (fn: any) => fn(db)),
    };
    return { db, redemption, state };
  }

  function makeService(db: any) {
    return new ReferralRedemptionService(
      db,
      configService as any,
      campaignService as any,
      organizationWalletService as any,
      providerService as any,
    );
  }

  beforeEach(() => {
    campaignService.logActivity.calls = [];
    providerService.processClientTransfer.calls = [];
    organizationWalletService.getAdminWalletRecord.calls = [];
  });

  it('createClaim rejects zero balance', async () => {
    const { db } = makeDb(new Decimal(0));
    const service = makeService(db);
    await expect(service.createClaim('u1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('listUserLedger returns paginated entries', async () => {
    const { db } = makeDb();
    const service = makeService(db);
    const result = await service.listUserLedger('u1', 1, 20);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].reason).toBe('REFERRER_REWARD');
    expect(result.total).toBe(1);
  });

  it('listUserRedemptions returns paginated claims', async () => {
    const { db } = makeDb();
    const service = makeService(db);
    const result = await service.listUserRedemptions('u1', 1, 20);
    expect(result.redemptions).toHaveLength(1);
    expect(result.redemptions[0].status).toBe(ReferralRedemptionStatus.PENDING_REVIEW);
  });

  it('getPointsRate returns config value', async () => {
    const { db } = makeDb();
    const service = makeService(db);
    await expect(service.getPointsRate()).resolves.toBe(10);
  });

  it('approve marks APPROVED, creates payout txn, and calls provider', async () => {
    const { db } = makeDb(new Decimal(500));
    const service = makeService(db);
    const result = await service.approve('red-1', 'admin-1');
    expect(result.status).toBe(ReferralRedemptionStatus.APPROVED);
    expect(result.payoutReference).toBeTruthy();
    expect(db.transaction.create.calls.length).toBe(1);
    expect(providerService.processClientTransfer.calls.length).toBe(1);
    expect(db.adminActionLog.create.calls.length).toBeGreaterThan(0);
    expect(campaignService.logActivity.calls.length).toBeGreaterThan(0);
    // lifetimeRedeemed only on COMPLETED (callback), not on approve
    expect(db.referralPointsBalance.update.calls.some((c: any[]) => c[0]?.data?.lifetimeRedeemed != null)).toBe(
      false,
    );
  });

  it('approve reverts to PENDING_REVIEW when provider initiate fails', async () => {
    providerService.processClientTransfer = mockFn(async () => {
      throw new Error('bank down');
    });
    const { db } = makeDb(new Decimal(500));
    const service = makeService(db);
    await expect(service.approve('red-1', 'admin-1')).rejects.toBeInstanceOf(BadRequestException);
    const revertCall = db.referralRedemption.update.calls.find(
      (c: any[]) => c[0]?.data?.status === ReferralRedemptionStatus.PENDING_REVIEW,
    );
    expect(revertCall).toBeTruthy();
    providerService.processClientTransfer = mockFn(async () => ({ status: 'Pending' }));
  });

  it('approve retries when APPROVED with failed payout txn', async () => {
    const { db } = makeDb(new Decimal(0), {
      status: ReferralRedemptionStatus.APPROVED,
      payoutReference: 'OLD-REF',
    });
    db.transaction.findUnique = mockFn(async () => ({ status: TransactionStatus.FAILED }));
    const service = makeService(db);
    const result = await service.approve('red-1', 'admin-1');
    expect(result.status).toBe(ReferralRedemptionStatus.APPROVED);
    expect(providerService.processClientTransfer.calls.length).toBe(1);
  });

  it('reject restores points from PENDING_REVIEW', async () => {
    const { db } = makeDb(new Decimal(0));
    const service = makeService(db);
    const result = await service.reject('red-1', 'admin-1', 'Incomplete details');
    expect(result.status).toBe(ReferralRedemptionStatus.REJECTED);
    expect(db.referralPointsLedger.create.calls.length).toBeGreaterThan(0);
  });

  it('reject allowed from APPROVED when payout failed', async () => {
    const { db } = makeDb(new Decimal(0), {
      status: ReferralRedemptionStatus.APPROVED,
      payoutReference: 'FAIL-REF',
    });
    db.transaction.findUnique = mockFn(async () => ({ status: TransactionStatus.FAILED }));
    const service = makeService(db);
    const result = await service.reject('red-1', 'admin-1', 'Fraud check');
    expect(result.status).toBe(ReferralRedemptionStatus.REJECTED);
  });
});
