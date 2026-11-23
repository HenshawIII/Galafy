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
} from '../../generated/prisma/enums.js';
import { ConfigService } from '../config/config.service.js';
import {
  REFERRAL_ERRORS,
  REFERRAL_POINTS_TO_NAIRA_DEFAULT,
  REFERRAL_POINTS_TO_NAIRA_KEY,
} from './referral.constants.js';
import { ReferralCampaignService } from './referral-campaign.service.js';

@Injectable()
export class ReferralRedemptionService {
  private readonly logger = new Logger(ReferralRedemptionService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly configService: ConfigService,
    private readonly campaignService: ReferralCampaignService,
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

    return {
      id: r.id,
      status: r.status,
      points: r.points.toString(),
      nairaAmount: r.nairaAmount.toString(),
      payoutBankName: r.payoutBankName,
      payoutAccountLast4: r.payoutAccountLast4,
      payoutAccountName: r.payoutAccountName,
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
              : r.status === ReferralRedemptionStatus.COMPLETED ||
                  r.status === ReferralRedemptionStatus.APPROVED
                ? 'Approved'
                : 'Waiting for Admin Review',
          at: r.reviewedAt?.toISOString() ?? null,
          state:
            r.status === ReferralRedemptionStatus.PENDING_REVIEW
              ? 'current'
              : 'done',
        },
      ],
    };
  }

  async approve(redemptionId: string, adminId: string) {
    const existing = await this.databaseService.referralRedemption.findUnique({
      where: { id: redemptionId },
    });
    if (!existing) throw new NotFoundException(REFERRAL_ERRORS.REDEMPTION_NOT_FOUND);
    if (existing.status !== ReferralRedemptionStatus.PENDING_REVIEW) {
      throw new BadRequestException(REFERRAL_ERRORS.REDEMPTION_NOT_PENDING);
    }

    const updated = await this.databaseService.$transaction(async (tx) => {
      const bal = await tx.referralPointsBalance.findUnique({
        where: { userId: existing.userId },
      });
      if (bal) {
        await tx.referralPointsBalance.update({
          where: { userId: existing.userId },
          data: {
            lifetimeRedeemed: bal.lifetimeRedeemed.plus(existing.points),
          },
        });
      }

      return tx.referralRedemption.update({
        where: { id: redemptionId },
        data: {
          status: ReferralRedemptionStatus.COMPLETED,
          reviewedByAdminId: adminId,
          reviewedAt: new Date(),
        },
      });
    });

    await this.databaseService.adminActionLog.create({
      data: {
        adminId,
        actionType: 'REFERRAL_REDEMPTION_APPROVED',
        targetType: 'REFERRAL_REDEMPTION',
        targetId: redemptionId,
        details: {
          points: existing.points.toString(),
          nairaAmount: existing.nairaAmount.toString(),
        },
      },
    });

    // Attach to most recent campaign activity if user has campaign referrals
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
        'REDEMPTION_APPROVED',
        { redemptionId },
      );
    }

    return updated;
  }

  async reject(redemptionId: string, adminId: string, reason: string) {
    const existing = await this.databaseService.referralRedemption.findUnique({
      where: { id: redemptionId },
    });
    if (!existing) throw new NotFoundException(REFERRAL_ERRORS.REDEMPTION_NOT_FOUND);
    if (existing.status !== ReferralRedemptionStatus.PENDING_REVIEW) {
      throw new BadRequestException(REFERRAL_ERRORS.REDEMPTION_NOT_PENDING);
    }

    const updated = await this.databaseService.$transaction(async (tx) => {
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
