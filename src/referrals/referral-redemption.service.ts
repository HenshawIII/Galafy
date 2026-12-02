import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { DatabaseService } from '../database/database.service.js';
import {
  ReferralActivityActorType,
  ReferralRedemptionStatus,
  TransactionDirection,
  TransactionStatus,
  TransactionType,
} from '../../generated/prisma/enums.js';
import { ConfigService } from '../config/config.service.js';
import {
  REFERRAL_ERRORS,
  REFERRAL_POINTS_TO_NAIRA_DEFAULT,
  REFERRAL_POINTS_TO_NAIRA_KEY,
} from './referral.constants.js';
import { ReferralCampaignService } from './referral-campaign.service.js';
import { OrganizationWalletService } from '../common/services/organization-wallet.service.js';
import { ProviderService } from '../provider/provider.service.js';
import { buildUniqueProviderRef } from '../common/utils/provider-transaction-reference.util.js';

@Injectable()
export class ReferralRedemptionService {
  private readonly logger = new Logger(ReferralRedemptionService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly configService: ConfigService,
    private readonly campaignService: ReferralCampaignService,
    private readonly organizationWalletService: OrganizationWalletService,
    private readonly providerService: ProviderService,
  ) {}

  async getPointsRate(): Promise<number> {
    const rate = await this.configService.getConfig<number>(
      REFERRAL_POINTS_TO_NAIRA_KEY,
      REFERRAL_POINTS_TO_NAIRA_DEFAULT,
    );
    return Number(rate) || REFERRAL_POINTS_TO_NAIRA_DEFAULT;
  }

  async getBalance(userId: string): Promise<Decimal> {
    const row = await this.databaseService.referralPointsBalance.findUnique({
      where: { userId },
      select: { balance: true },
    });
    return row?.balance ?? new Decimal(0);
  }

  async listUserLedger(userId: string, page = 1, limit = 20) {
    const safePage = Math.max(1, page);
    const safeLimit = Math.min(50, Math.max(1, limit));
    const where = { userId };

    const [items, total] = await Promise.all([
      this.databaseService.referralPointsLedger.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
        select: {
          id: true,
          delta: true,
          reason: true,
          balanceAfter: true,
          referralId: true,
          redemptionId: true,
          createdAt: true,
        },
      }),
      this.databaseService.referralPointsLedger.count({ where }),
    ]);

    return {
      entries: items.map((row) => ({
        id: row.id,
        delta: row.delta.toString(),
        reason: row.reason,
        balanceAfter: row.balanceAfter.toString(),
        referralId: row.referralId,
        redemptionId: row.redemptionId,
        createdAt: row.createdAt.toISOString(),
      })),
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.ceil(total / safeLimit) || 1,
    };
  }

  async listUserRedemptions(userId: string, page = 1, limit = 20) {
    const safePage = Math.max(1, page);
    const safeLimit = Math.min(50, Math.max(1, limit));
    const where = { userId };

    const [items, total] = await Promise.all([
      this.databaseService.referralRedemption.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
        select: {
          id: true,
          points: true,
          nairaAmount: true,
          status: true,
          rejectReason: true,
          payoutReference: true,
          createdAt: true,
          reviewedAt: true,
        },
      }),
      this.databaseService.referralRedemption.count({ where }),
    ]);

    return {
      redemptions: items.map((r) => ({
        id: r.id,
        points: r.points.toString(),
        nairaAmount: r.nairaAmount.toString(),
        status: r.status,
        rejectReason: r.rejectReason,
        payoutReference: r.payoutReference,
        createdAt: r.createdAt.toISOString(),
        reviewedAt: r.reviewedAt?.toISOString() ?? null,
      })),
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.ceil(total / safeLimit) || 1,
    };
  }

  async createClaim(userId: string, points?: number) {
    const balance = await this.getBalance(userId);
    const claimPoints = points != null ? new Decimal(points) : balance;
    if (claimPoints.lte(0) || balance.lt(claimPoints)) {
      throw new BadRequestException(
        balance.lte(0)
          ? REFERRAL_ERRORS.NOTHING_TO_CLAIM
          : REFERRAL_ERRORS.INSUFFICIENT_BALANCE,
      );
    }

    const rate = await this.getPointsRate();
    const nairaAmount = claimPoints.mul(rate);

    const bank = await this.databaseService.bankAccount.findFirst({
      where: { customer: { userId } },
      select: {
        bankCode: true,
        accountNumber: true,
        accountName: true,
      },
    });

    const redemption = await this.databaseService.$transaction(async (tx) => {
      const existing = await tx.referralPointsBalance.findUnique({
        where: { userId },
      });
      if (!existing || existing.balance.lt(claimPoints)) {
        throw new BadRequestException(REFERRAL_ERRORS.INSUFFICIENT_BALANCE);
      }

      // Hold points by debiting balance immediately; reject restores them
      const updated = await tx.referralPointsBalance.update({
        where: { userId },
        data: {
          balance: existing.balance.minus(claimPoints),
        },
      });

      const row = await tx.referralRedemption.create({
        data: {
          userId,
          points: claimPoints,
          nairaAmount,
          status: ReferralRedemptionStatus.PENDING_REVIEW,
          payoutBankName: bank?.bankCode ?? null,
          payoutAccountLast4: bank?.accountNumber
            ? bank.accountNumber.slice(-4)
            : null,
          payoutAccountName: bank?.accountName ?? null,
        },
      });

      await tx.referralPointsLedger.create({
        data: {
          userId,
          redemptionId: row.id,
          delta: claimPoints.negated(),
          reason: 'REDEMPTION_HOLD',
          balanceAfter: updated.balance,
        },
      });

      return row;
    });

    return {
      id: redemption.id,
      points: redemption.points.toString(),
      nairaAmount: redemption.nairaAmount.toString(),
      status: redemption.status,
      createdAt: redemption.createdAt.toISOString(),
    };
  }

  async listRedemptions(params: {
    page?: number;
    limit?: number;
    search?: string;
    status?: ReferralRedemptionStatus | 'ALL';
    campaignId?: string;
  }) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(100, Math.max(1, params.limit ?? 20));
    const where: Record<string, unknown> = {};
    if (params.status && params.status !== 'ALL') {
      where.status = params.status;
    }
    if (params.search?.trim()) {
      const q = params.search.trim();
      where.OR = [
        { id: { contains: q, mode: 'insensitive' } },
        { user: { email: { contains: q, mode: 'insensitive' } } },
        { user: { firstName: { contains: q, mode: 'insensitive' } } },
        { user: { lastName: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const [items, total] = await Promise.all([
      this.databaseService.referralRedemption.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              username: true,
            },
          },
        },
      }),
      this.databaseService.referralRedemption.count({ where }),
    ]);

    return {
      redemptions: items.map((r) => ({
        id: r.id,
        referrer: {
          id: r.user.id,
          name: [r.user.firstName, r.user.lastName].filter(Boolean).join(' ') || r.user.username,
          email: r.user.email,
          username: r.user.username,
        },
        points: r.points.toString(),
        nairaAmount: r.nairaAmount.toString(),
        status: r.status,
        payoutBankName: r.payoutBankName,
        payoutAccountLast4: r.payoutAccountLast4,
        createdAt: r.createdAt.toISOString(),
      })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  async getRedemptionDetail(redemptionId: string) {
    const r = await this.databaseService.referralRedemption.findUnique({
      where: { id: redemptionId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            phone: true,
            firstName: true,
            lastName: true,
            username: true,
          },
        },
        reviewedByAdmin: { select: { id: true, email: true } },
      },
    });
    if (!r) throw new NotFoundException(REFERRAL_ERRORS.REDEMPTION_NOT_FOUND);

    const completedReferrals = await this.databaseService.referral.count({
      where: { referrerId: r.userId, status: 'COMPLETED' },
    });

    let payoutTxnStatus: string | null = null;
    if (r.payoutReference) {
      const payoutTxn = await this.databaseService.transaction.findUnique({
        where: { reference: r.payoutReference },
        select: { status: true },
      });
      payoutTxnStatus = payoutTxn?.status ?? null;
    }

    const payoutInFlight = r.status === ReferralRedemptionStatus.APPROVED;
    const payoutCompleted = r.status === ReferralRedemptionStatus.COMPLETED;
    const canRetryPayout =
      r.status === ReferralRedemptionStatus.APPROVED &&
      (payoutTxnStatus == null || payoutTxnStatus === TransactionStatus.FAILED);

    return {
      id: r.id,
      status: r.status,
      points: r.points.toString(),
      nairaAmount: r.nairaAmount.toString(),
      payoutBankName: r.payoutBankName,
      payoutAccountLast4: r.payoutAccountLast4,
      payoutAccountName: r.payoutAccountName,
      payoutReference: r.payoutReference,
      payoutTxnStatus,
      canRetryPayout,
      rejectReason: r.rejectReason,
      reviewedAt: r.reviewedAt?.toISOString() ?? null,
      reviewedBy: r.reviewedByAdmin?.email ?? null,
      createdAt: r.createdAt.toISOString(),
      user: {
        id: r.user.id,
        name: [r.user.firstName, r.user.lastName].filter(Boolean).join(' ') || r.user.username,
        email: r.user.email,
        phone: r.user.phone,
        username: r.user.username,
      },
      eligibility: {
        eligible: true,
        completedReferrals,
        message: `This user has successfully referred ${completedReferrals} qualified user(s) and meets current compliance criteria.`,
      },
      timeline: [
        {
          label: 'Redemption Request Initiated',
          at: r.createdAt.toISOString(),
          state: 'done',
        },
        {
          label: 'System Automated Checks Passed',
          at: r.createdAt.toISOString(),
          state: 'done',
        },
        {
          label:
            r.status === ReferralRedemptionStatus.REJECTED
              ? 'Rejected'
              : payoutInFlight || payoutCompleted
                ? 'Approved — payout in flight'
                : 'Waiting for Admin Review',
          at: r.reviewedAt?.toISOString() ?? null,
          state:
            r.status === ReferralRedemptionStatus.PENDING_REVIEW
              ? 'current'
              : payoutInFlight
                ? 'current'
                : 'done',
        },
        {
          label: 'Wallet credited',
          at: payoutCompleted ? (r.updatedAt?.toISOString() ?? r.reviewedAt?.toISOString() ?? null) : null,
          state: payoutCompleted ? 'done' : 'pending',
        },
      ],
    };
  }

  private async canRetryPayout(redemption: {
    status: ReferralRedemptionStatus;
    payoutReference: string | null;
  }): Promise<boolean> {
    if (redemption.status !== ReferralRedemptionStatus.APPROVED) return false;
    if (!redemption.payoutReference) return true;
    const txn = await this.databaseService.transaction.findUnique({
      where: { reference: redemption.payoutReference },
      select: { status: true },
    });
    if (!txn) return true;
    return txn.status === TransactionStatus.FAILED;
  }

  async approve(redemptionId: string, adminId: string) {
    const existing = await this.databaseService.referralRedemption.findUnique({
      where: { id: redemptionId },
    });
    if (!existing) throw new NotFoundException(REFERRAL_ERRORS.REDEMPTION_NOT_FOUND);

    const isFirstApprove = existing.status === ReferralRedemptionStatus.PENDING_REVIEW;
    const isRetry = await this.canRetryPayout(existing);
    if (!isFirstApprove && !isRetry) {
      throw new BadRequestException(REFERRAL_ERRORS.REDEMPTION_NOT_ACTIONABLE);
    }

    const orgWallet = await this.organizationWalletService.getAdminWalletRecord();
    if (!orgWallet?.virtualAccountNumber) {
      throw new BadRequestException(REFERRAL_ERRORS.PAYOUT_ORG_WALLET_MISSING);
    }

    const customer = await this.databaseService.customer.findUnique({
      where: { userId: existing.userId },
      select: {
        firstName: true,
        lastName: true,
        wallets: {
          where: { isDefault: true },
          take: 1,
          select: {
            id: true,
            currencyId: true,
            virtualAccountNumber: true,
            virtualBankCode: true,
            virtualBankName: true,
          },
        },
      },
    });

    let userWallet = customer?.wallets[0] ?? null;
    if (!userWallet) {
      userWallet = await this.databaseService.wallet.findFirst({
        where: { customer: { userId: existing.userId } },
        select: {
          id: true,
          currencyId: true,
          virtualAccountNumber: true,
          virtualBankCode: true,
          virtualBankName: true,
        },
      });
    }

    if (!userWallet?.virtualAccountNumber || !userWallet.virtualBankCode) {
      throw new BadRequestException(REFERRAL_ERRORS.PAYOUT_USER_WALLET_MISSING);
    }

    const adminOrgSecurity = process.env.ADMIN_DEBIT_WALLET_SECURITY_INFO?.trim();
    if (!adminOrgSecurity) {
      throw new BadRequestException(REFERRAL_ERRORS.PAYOUT_SECURITY_MISSING);
    }

    const payoutRef = buildUniqueProviderRef('REFPAY');
    const destName =
      `${customer?.firstName ?? ''} ${customer?.lastName ?? ''}`.trim() || 'Customer';
    const amount = existing.nairaAmount;

    const updated = await this.databaseService.$transaction(async (tx) => {
      await tx.transaction.create({
        data: {
          walletId: orgWallet.id,
          type: TransactionType.ADJUSTMENT,
          direction: TransactionDirection.DEBIT,
          status: TransactionStatus.PENDING,
          amount,
          currencyId: orgWallet.currencyId,
          reference: payoutRef,
          destinationAccountNumber: userWallet!.virtualAccountNumber,
          destinationAccountName: destName,
          narration: `Referral redemption payout ${redemptionId}`,
          groupReference: `REFPAY-GRP-${redemptionId}`,
          metadata: {
            referralRedemptionPayout: true,
            redemptionId,
            userWalletId: userWallet!.id,
          },
        },
      });

      return tx.referralRedemption.update({
        where: { id: redemptionId },
        data: {
          status: ReferralRedemptionStatus.APPROVED,
          reviewedByAdminId: adminId,
          reviewedAt: new Date(),
          payoutReference: payoutRef,
          rejectReason: null,
        },
      });
    });

    try {
      await this.providerService.processClientTransfer({
        securityInfo: adminOrgSecurity,
        amount: amount.toNumber(),
        destinationBankCode: userWallet.virtualBankCode,
        destinationBankName: userWallet.virtualBankName?.trim() || 'Wallet',
        destinationAccountNumber: userWallet.virtualAccountNumber,
        destinationAccountName: destName,
        sourceAccountNumber: orgWallet.virtualAccountNumber,
        narration: `Referral payout ${redemptionId.slice(0, 8)}`,
        transactionReference: payoutRef,
        useCustomNarration: true,
      });
    } catch (err: any) {
      this.logger.error(
        `Referral payout initiate failed redemption=${redemptionId} ref=${payoutRef}: ${err?.message ?? err}`,
      );
      await this.databaseService.transaction
        .update({
          where: { reference: payoutRef },
          data: {
            status: TransactionStatus.FAILED,
            providerStatus: 'FAILED',
            providerCallbackReceivedAt: new Date(),
          },
        })
        .catch((e) =>
          this.logger.error(`Failed to mark referral payout txn failed: ${e.message}`),
        );

      if (isFirstApprove) {
        await this.databaseService.referralRedemption
          .update({
            where: { id: redemptionId },
            data: {
              status: ReferralRedemptionStatus.PENDING_REVIEW,
              reviewedByAdminId: null,
              reviewedAt: null,
              payoutReference: null,
            },
          })
          .catch((e) =>
            this.logger.error(`Failed to revert redemption after payout init error: ${e.message}`),
          );
      }

      throw new BadRequestException(REFERRAL_ERRORS.PAYOUT_INIT_FAILED);
    }

    await this.databaseService.adminActionLog.create({
      data: {
        adminId,
        actionType: isRetry
          ? 'REFERRAL_REDEMPTION_PAYOUT_RETRY'
          : 'REFERRAL_REDEMPTION_APPROVED',
        targetType: 'REFERRAL_REDEMPTION',
        targetId: redemptionId,
        details: {
          points: existing.points.toString(),
          nairaAmount: existing.nairaAmount.toString(),
          payoutReference: payoutRef,
          status: ReferralRedemptionStatus.APPROVED,
        },
      },
    });

    const lastReferral = await this.databaseService.referral.findFirst({
      where: { referrerId: existing.userId, campaignId: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { campaignId: true },
    });
    if (lastReferral?.campaignId) {
      await this.campaignService.logActivity(
        lastReferral.campaignId,
        ReferralActivityActorType.ADMIN,
        adminId,
        isRetry ? 'REDEMPTION_PAYOUT_RETRY' : 'REDEMPTION_APPROVED',
        { redemptionId, payoutReference: payoutRef },
      );
    }

    return updated;
  }

  async reject(redemptionId: string, adminId: string, reason: string) {
    const existing = await this.databaseService.referralRedemption.findUnique({
      where: { id: redemptionId },
    });
    if (!existing) throw new NotFoundException(REFERRAL_ERRORS.REDEMPTION_NOT_FOUND);
    if (
      existing.status !== ReferralRedemptionStatus.PENDING_REVIEW &&
      existing.status !== ReferralRedemptionStatus.APPROVED
    ) {
      throw new BadRequestException(REFERRAL_ERRORS.REDEMPTION_CANNOT_REJECT);
    }

    if (existing.status === ReferralRedemptionStatus.APPROVED && existing.payoutReference) {
      const txn = await this.databaseService.transaction.findUnique({
        where: { reference: existing.payoutReference },
        select: { status: true },
      });
      if (txn?.status === TransactionStatus.SUCCESS) {
        throw new BadRequestException(REFERRAL_ERRORS.REDEMPTION_CANNOT_REJECT);
      }
      if (txn?.status === TransactionStatus.PENDING) {
        throw new BadRequestException(
          'Payout transfer is still pending at the provider; wait for settlement or failure before rejecting',
        );
      }
    }

    const updated = await this.databaseService.$transaction(async (tx) => {
      if (existing.payoutReference) {
        const txn = await tx.transaction.findUnique({
          where: { reference: existing.payoutReference },
          select: { status: true },
        });
        if (txn && txn.status !== TransactionStatus.SUCCESS) {
          await tx.transaction.update({
            where: { reference: existing.payoutReference },
            data: {
              status: TransactionStatus.FAILED,
              providerStatus: 'CANCELLED_ON_REJECT',
            },
          });
        }
      }

      const bal = await tx.referralPointsBalance.findUnique({
        where: { userId: existing.userId },
      });
      if (bal) {
        const restored = await tx.referralPointsBalance.update({
          where: { userId: existing.userId },
          data: { balance: bal.balance.plus(existing.points) },
        });
        await tx.referralPointsLedger.create({
          data: {
            userId: existing.userId,
            redemptionId,
            delta: existing.points,
            reason: 'REDEMPTION_REJECTED_RESTORE',
            balanceAfter: restored.balance,
          },
        });
      }

      return tx.referralRedemption.update({
        where: { id: redemptionId },
        data: {
          status: ReferralRedemptionStatus.REJECTED,
          reviewedByAdminId: adminId,
          reviewedAt: new Date(),
          rejectReason: reason,
        },
      });
    });

    await this.databaseService.adminActionLog.create({
      data: {
        adminId,
        actionType: 'REFERRAL_REDEMPTION_REJECTED',
        targetType: 'REFERRAL_REDEMPTION',
        targetId: redemptionId,
        reason,
        details: { points: existing.points.toString() },
      },
    });

    return updated;
  }
}
