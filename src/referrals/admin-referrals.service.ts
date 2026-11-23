import { Injectable } from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { DatabaseService } from '../database/database.service.js';
import {
  ReferralCampaignStatus,
  ReferralStatus,
} from '../../generated/prisma/enums.js';
import { ReferralCampaignService } from './referral-campaign.service.js';
import { ReferralRedemptionService } from './referral-redemption.service.js';

@Injectable()
export class AdminReferralsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly campaignService: ReferralCampaignService,
    private readonly redemptionService: ReferralRedemptionService,
  ) {}

  async getOverview() {
    const campaignCount = await this.databaseService.referralCampaign.count();
    const hasProgramme = campaignCount > 0;

    const [
      totalReferrals,
      completedReferrals,
      pendingRedemptions,
      pointsAgg,
      activeCampaign,
      recentReferrals,
    ] = await Promise.all([
      this.databaseService.referral.count(),
      this.databaseService.referral.count({
        where: { status: ReferralStatus.COMPLETED },
      }),
      this.databaseService.referralRedemption.count({
        where: { status: 'PENDING_REVIEW' },
      }),
      this.databaseService.referral.aggregate({
        where: { status: ReferralStatus.COMPLETED },
        _sum: { referrerRewardAmount: true, refereeRewardAmount: true },
      }),
      this.databaseService.referralCampaign.findFirst({
        where: { status: ReferralCampaignStatus.ACTIVE },
        orderBy: { startDate: 'desc' },
      }),
      this.databaseService.referral.findMany({
        orderBy: { createdAt: 'desc' },
        take: 5,
        include: {
          referredUser: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              username: true,
            },
          },
          referrer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              username: true,
            },
          },
        },
      }),
    ]);

    const pointsAwarded = new Decimal(pointsAgg._sum.referrerRewardAmount ?? 0).plus(
      pointsAgg._sum.refereeRewardAmount ?? 0,
    );
    const pendingReferrals = Math.max(0, totalReferrals - completedReferrals);
    const completionRate =
      totalReferrals > 0
        ? Number(((completedReferrals / totalReferrals) * 100).toFixed(1))
        : 0;
    const avgPoints =
      completedReferrals > 0
        ? pointsAwarded.div(completedReferrals).toFixed(0)
        : '0';

    let activeCampaignCard: {
      id: string;
      name: string;
      status: ReferralCampaignStatus;
      completed: number;
      points: string;
      endsOn: string | null;
    } | null = null;
    if (activeCampaign) {
      const [cCompleted, cPoints] = await Promise.all([
        this.databaseService.referral.count({
          where: {
            campaignId: activeCampaign.id,
            status: ReferralStatus.COMPLETED,
          },
        }),
        this.databaseService.referral.aggregate({
          where: {
            campaignId: activeCampaign.id,
            status: ReferralStatus.COMPLETED,
          },
          _sum: { referrerRewardAmount: true, refereeRewardAmount: true },
        }),
      ]);
      activeCampaignCard = {
        id: activeCampaign.id,
        name: activeCampaign.name,
        status: activeCampaign.status,
        completed: cCompleted,
        points: new Decimal(cPoints._sum.referrerRewardAmount ?? 0)
          .plus(cPoints._sum.refereeRewardAmount ?? 0)
          .toString(),
        endsOn: activeCampaign.endDate?.toISOString() ?? null,
      };
    }

    return {
      hasProgramme,
      stats: {
        totalReferrals,
        completedReferrals,
        completionRate,
        pointsAwarded: pointsAwarded.toString(),
        avgPointsPerReferral: avgPoints,
        pendingRedemptions,
        pendingReferrals,
      },
      activeCampaign: activeCampaignCard,
      performance: {
        completedReferrals,
        pendingReferrals,
        totalLoggedReferrals: totalReferrals,
      },
      recentReferrals: recentReferrals.map((r) => this.mapReferralRow(r)),
    };
  }

  private mapReferralRow(r: {
    id: string;
    status: ReferralStatus;
    referrerRewardAmount: Decimal | null;
    createdAt: Date;
    referredUser: {
      id: string;
      firstName: string | null;
      lastName: string | null;
      email: string | null;
      username: string | null;
    };
    referrer: {
      id: string;
      firstName: string | null;
      lastName: string | null;
      username: string | null;
    };
    campaign?: { id: string; name: string } | null;
  }) {
    const referredName =
      [r.referredUser.firstName, r.referredUser.lastName].filter(Boolean).join(' ') ||
      r.referredUser.username ||
      'User';
    const referrerName =
      [r.referrer.firstName, r.referrer.lastName].filter(Boolean).join(' ') ||
      r.referrer.username ||
      'User';
    return {
      id: r.id,
      referredUser: {
        id: r.referredUser.id,
        name: referredName,
        email: r.referredUser.email,
        username: r.referredUser.username,
      },
      referredBy: {
        id: r.referrer.id,
        name: referrerName,
        username: r.referrer.username,
      },
      status: r.status,
      pointsAwarded: r.referrerRewardAmount?.toString() ?? null,
      createdAt: r.createdAt.toISOString(),
      campaign: r.campaign
        ? { id: r.campaign.id, name: r.campaign.name }
        : null,
    };
  }

  async listReferrals(params: {
    page?: number;
    limit?: number;
    search?: string;
    status?: ReferralStatus | 'ALL';
    campaignId?: string;
  }) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(100, Math.max(1, params.limit ?? 20));
    const where: Record<string, unknown> = {};
    if (params.campaignId) where.campaignId = params.campaignId;
    if (params.status && params.status !== 'ALL') where.status = params.status;
    if (params.search?.trim()) {
      const q = params.search.trim();
      where.OR = [
        { referredUser: { email: { contains: q, mode: 'insensitive' } } },
        { referredUser: { firstName: { contains: q, mode: 'insensitive' } } },
        { referredUser: { lastName: { contains: q, mode: 'insensitive' } } },
        { referredUser: { username: { contains: q, mode: 'insensitive' } } },
        { referrer: { firstName: { contains: q, mode: 'insensitive' } } },
        { referrer: { username: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const [items, total] = await Promise.all([
      this.databaseService.referral.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          referredUser: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              username: true,
            },
          },
          referrer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              username: true,
            },
          },
          campaign: { select: { id: true, name: true } },
        },
      }),
      this.databaseService.referral.count({ where }),
    ]);

    return {
      referrals: items.map((r) => this.mapReferralRow(r)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  async getReferralDetail(referralId: string) {
    const r = await this.databaseService.referral.findUnique({
      where: { id: referralId },
      include: {
        referredUser: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            username: true,
          },
        },
        referrer: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            username: true,
          },
        },
        campaign: {
          select: {
            id: true,
            name: true,
            referrerReward: true,
            refereeReward: true,
            rewardType: true,
          },
        },
      },
    });
    if (!r) return null;

    return {
      id: r.id,
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      qualifiedAt: r.qualifiedAt?.toISOString() ?? null,
      completedAt: r.completedAt?.toISOString() ?? null,
      participants: {
        referrer: {
          id: r.referrer.id,
          name:
            [r.referrer.firstName, r.referrer.lastName].filter(Boolean).join(' ') ||
            r.referrer.username,
          email: r.referrer.email,
          username: r.referrer.username,
        },
        referredUser: {
          id: r.referredUser.id,
          name:
            [r.referredUser.firstName, r.referredUser.lastName]
              .filter(Boolean)
              .join(' ') || r.referredUser.username,
          email: r.referredUser.email,
          username: r.referredUser.username,
        },
      },
      campaign: r.campaign
        ? {
            id: r.campaign.id,
            name: r.campaign.name,
            referrerReward: r.campaign.referrerReward.toString(),
            refereeReward: r.campaign.refereeReward?.toString() ?? null,
            rewardType: r.campaign.rewardType,
          }
        : null,
      referrerReward: r.referrerRewardAmount?.toString() ?? null,
      refereeReward: r.refereeRewardAmount?.toString() ?? null,
      qualificationStatus: r.status === ReferralStatus.COMPLETED ? 'Qualified' : 'Pending',
      rewardPayout:
        r.status === ReferralStatus.COMPLETED ? 'Awarded' : 'Pending',
    };
  }

  getPointsRate() {
    return this.redemptionService.getPointsRate();
  }
}
