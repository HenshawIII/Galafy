import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { DatabaseService } from '../database/database.service.js';
import {
  KycTier,
  ReferralActivityActorType,
  ReferralCampaignStatus,
  ReferralRewardType,
  ReferralStatus,
} from '../../generated/prisma/enums.js';
import { REFERRAL_ERRORS } from './referral.constants.js';
import type { Prisma } from '../../generated/prisma/client.js';

export type CreateCampaignInput = {
  name: string;
  description?: string | null;
  startDate: Date;
  endDate?: Date | null;
  asDraft: boolean;
  rewardType: ReferralRewardType;
  referrerReward: number;
  refereeReward?: number | null;
  rewardCap?: number | null;
  requireKyc: boolean;
  minKycTier?: KycTier | null;
  requireMinDeposit: boolean;
  minDepositAmount?: number | null;
  notifyEmail: boolean;
  notifyPush: boolean;
};

export type UpdateCampaignInput = Partial<CreateCampaignInput> & {
  asDraft?: boolean;
};

@Injectable()
export class ReferralCampaignService {
  private readonly logger = new Logger(ReferralCampaignService.name);

  constructor(private readonly databaseService: DatabaseService) {}

  resolveStatus(startDate: Date, endDate: Date | null | undefined, asDraft: boolean, now = new Date()): ReferralCampaignStatus {
    if (asDraft) return ReferralCampaignStatus.DRAFT;
    if (endDate && endDate.getTime() < now.getTime()) return ReferralCampaignStatus.COMPLETED;
    if (startDate.getTime() > now.getTime()) return ReferralCampaignStatus.SCHEDULED;
    return ReferralCampaignStatus.ACTIVE;
  }

  async lazyResolveCampaignStatus(campaignId: string) {
    const campaign = await this.databaseService.referralCampaign.findUnique({
      where: { id: campaignId },
    });
    if (!campaign) return null;
    if (
      campaign.status === ReferralCampaignStatus.DRAFT ||
      campaign.status === ReferralCampaignStatus.ENDED
    ) {
      return campaign;
    }
    const next = this.resolveStatus(campaign.startDate, campaign.endDate, false);
    if (next !== campaign.status) {
      return this.databaseService.referralCampaign.update({
        where: { id: campaignId },
        data: { status: next },
      });
    }
    return campaign;
  }

  async findActiveCampaignForAttribution(now = new Date()) {
    const candidates = await this.databaseService.referralCampaign.findMany({
      where: {
        status: { in: [ReferralCampaignStatus.ACTIVE, ReferralCampaignStatus.SCHEDULED] },
        startDate: { lte: now },
        OR: [{ endDate: null }, { endDate: { gte: now } }],
      },
      orderBy: { startDate: 'desc' },
      take: 5,
    });

    for (const c of candidates) {
      const resolved = await this.lazyResolveCampaignStatus(c.id);
      if (resolved?.status === ReferralCampaignStatus.ACTIVE) {
        return resolved;
      }
    }
    return null;
  }

  private validateQualification(input: {
    requireKyc: boolean;
    requireMinDeposit: boolean;
    minDepositAmount?: number | null;
    minKycTier?: KycTier | null;
  }) {
    if (input.requireMinDeposit) {
      if (input.minDepositAmount == null || input.minDepositAmount <= 0) {
        throw new BadRequestException('Minimum deposit amount is required when deposit qualification is enabled');
      }
    }
    if (input.requireKyc && input.minKycTier === KycTier.Tier_0) {
      throw new BadRequestException('Minimum KYC tier must be Tier_1 or higher');
    }
  }

  async createCampaign(adminId: string, input: CreateCampaignInput) {
    this.validateQualification(input);
    const status = this.resolveStatus(input.startDate, input.endDate ?? null, input.asDraft);
    const campaign = await this.databaseService.referralCampaign.create({
      data: {
        name: input.name.trim(),
        description: input.description?.trim() || null,
        startDate: input.startDate,
        endDate: input.endDate ?? null,
        status,
        rewardType: input.rewardType,
        referrerReward: new Decimal(input.referrerReward),
        refereeReward:
          input.refereeReward != null ? new Decimal(input.refereeReward) : null,
        rewardCap: input.rewardCap != null ? new Decimal(input.rewardCap) : null,
        requireKyc: input.requireKyc,
        minKycTier: input.requireKyc ? input.minKycTier ?? KycTier.Tier_1 : null,
        requireMinDeposit: input.requireMinDeposit,
        minDepositAmount:
          input.requireMinDeposit && input.minDepositAmount != null
            ? new Decimal(input.minDepositAmount)
            : null,
        notifyEmail: input.notifyEmail,
        notifyPush: input.notifyPush,
        createdByAdminId: adminId,
      },
    });

    await this.logActivity(campaign.id, ReferralActivityActorType.ADMIN, adminId, 'CAMPAIGN_CREATED', {
      status: campaign.status,
      name: campaign.name,
    });

    return campaign;
  }

  async updateCampaign(adminId: string, campaignId: string, input: UpdateCampaignInput) {
    const existing = await this.databaseService.referralCampaign.findUnique({
      where: { id: campaignId },
    });
    if (!existing) throw new NotFoundException(REFERRAL_ERRORS.CAMPAIGN_NOT_FOUND);
    if (existing.status === ReferralCampaignStatus.ENDED) {
      throw new BadRequestException('Cannot edit an ended campaign');
    }

    const requireKyc = input.requireKyc ?? existing.requireKyc;
    const requireMinDeposit = input.requireMinDeposit ?? existing.requireMinDeposit;
    const minDepositAmount =
      input.minDepositAmount !== undefined
        ? input.minDepositAmount
        : existing.minDepositAmount
          ? Number(existing.minDepositAmount)
          : null;
    const minKycTier =
      input.minKycTier !== undefined ? input.minKycTier : existing.minKycTier;

    this.validateQualification({
      requireKyc,
      requireMinDeposit,
      minDepositAmount,
      minKycTier,
    });

    const startDate = input.startDate ?? existing.startDate;
    const endDate =
      input.endDate !== undefined ? input.endDate : existing.endDate;
    const asDraft =
      input.asDraft ?? existing.status === ReferralCampaignStatus.DRAFT;
    const status = this.resolveStatus(startDate, endDate, asDraft);

    const campaign = await this.databaseService.referralCampaign.update({
      where: { id: campaignId },
      data: {
        name: input.name?.trim() ?? undefined,
        description:
          input.description !== undefined
            ? input.description?.trim() || null
            : undefined,
        startDate: input.startDate,
        endDate: input.endDate === undefined ? undefined : input.endDate,
        status,
        rewardType: input.rewardType,
        referrerReward:
          input.referrerReward != null
            ? new Decimal(input.referrerReward)
            : undefined,
        refereeReward:
          input.refereeReward === undefined
            ? undefined
            : input.refereeReward != null
              ? new Decimal(input.refereeReward)
              : null,
        rewardCap:
          input.rewardCap === undefined
            ? undefined
            : input.rewardCap != null
              ? new Decimal(input.rewardCap)
              : null,
        requireKyc,
        minKycTier: requireKyc ? minKycTier ?? KycTier.Tier_1 : null,
        requireMinDeposit,
        minDepositAmount:
          requireMinDeposit && minDepositAmount != null
            ? new Decimal(minDepositAmount)
            : requireMinDeposit
              ? existing.minDepositAmount
              : null,
        notifyEmail: input.notifyEmail,
        notifyPush: input.notifyPush,
      },
    });

    await this.logActivity(campaign.id, ReferralActivityActorType.ADMIN, adminId, 'CAMPAIGN_UPDATED', {
      status: campaign.status,
    });

    return campaign;
  }

  async endCampaign(adminId: string, campaignId: string) {
    const existing = await this.databaseService.referralCampaign.findUnique({
      where: { id: campaignId },
    });
    if (!existing) throw new NotFoundException(REFERRAL_ERRORS.CAMPAIGN_NOT_FOUND);
    if (existing.status === ReferralCampaignStatus.ENDED) {
      return existing;
    }
    const campaign = await this.databaseService.referralCampaign.update({
      where: { id: campaignId },
      data: { status: ReferralCampaignStatus.ENDED },
    });
    await this.logActivity(campaign.id, ReferralActivityActorType.ADMIN, adminId, 'CAMPAIGN_ENDED', {});
    return campaign;
  }

  async getCampaign(campaignId: string) {
    const campaign = await this.lazyResolveCampaignStatus(campaignId);
    if (!campaign) throw new NotFoundException(REFERRAL_ERRORS.CAMPAIGN_NOT_FOUND);
    return campaign;
  }

  async listCampaigns(params: {
    page?: number;
    limit?: number;
    search?: string;
    status?: ReferralCampaignStatus | 'ALL';
  }) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(100, Math.max(1, params.limit ?? 20));
    const where: Record<string, unknown> = {};
    if (params.status && params.status !== 'ALL') {
      where.status = params.status;
    }
    if (params.search?.trim()) {
      where.name = { contains: params.search.trim(), mode: 'insensitive' };
    }

    const [items, total] = await Promise.all([
      this.databaseService.referralCampaign.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.databaseService.referralCampaign.count({ where }),
    ]);

    return {
      campaigns: items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  async campaignStats() {
    const [total, active, completed, draft] = await Promise.all([
      this.databaseService.referralCampaign.count(),
      this.databaseService.referralCampaign.count({
        where: { status: ReferralCampaignStatus.ACTIVE },
      }),
      this.databaseService.referralCampaign.count({
        where: {
          status: {
            in: [ReferralCampaignStatus.COMPLETED, ReferralCampaignStatus.ENDED],
          },
        },
      }),
      this.databaseService.referralCampaign.count({
        where: { status: ReferralCampaignStatus.DRAFT },
      }),
    ]);
    return {
      totalCampaigns: total,
      activeCampaigns: active,
      completedCampaigns: completed,
      draftCampaigns: draft,
    };
  }

  async logActivity(
    campaignId: string,
    actorType: ReferralActivityActorType,
    actorAdminId: string | null,
    action: string,
    details?: Record<string, unknown>,
  ) {
    try {
      await this.databaseService.referralCampaignActivity.create({
        data: {
          campaignId,
          actorType,
          actorAdminId,
          action,
          details: (details ?? undefined) as Prisma.InputJsonValue | undefined,
        },
      });
    } catch (error) {
      this.logger.warn(`Failed to log campaign activity ${action}: ${String(error)}`);
    }
  }

  async listActivity(
    campaignId: string,
    params: { page?: number; limit?: number; search?: string; action?: string },
  ) {
    await this.getCampaign(campaignId);
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(100, Math.max(1, params.limit ?? 20));
    const where: Record<string, unknown> = { campaignId };
    if (params.action) where.action = params.action;
    if (params.search?.trim()) {
      where.OR = [
        { action: { contains: params.search.trim(), mode: 'insensitive' } },
      ];
    }

    const [items, total] = await Promise.all([
      this.databaseService.referralCampaignActivity.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          actorAdmin: { select: { id: true, email: true } },
        },
      }),
      this.databaseService.referralCampaignActivity.count({ where }),
    ]);

    return {
      activities: items.map((a) => ({
        id: a.id,
        action: a.action,
        performedBy:
          a.actorType === ReferralActivityActorType.SYSTEM
            ? 'System'
            : a.actorAdmin?.email ?? 'Admin',
        actorType: a.actorType,
        details: a.details,
        createdAt: a.createdAt.toISOString(),
      })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  async getCampaignOverviewMetrics(campaignId: string) {
    const campaign = await this.getCampaign(campaignId);
    const [totalReferrals, completedReferrals, pointsAgg, redemptions] =
      await Promise.all([
        this.databaseService.referral.count({ where: { campaignId } }),
        this.databaseService.referral.count({
          where: { campaignId, status: ReferralStatus.COMPLETED },
        }),
        this.databaseService.referral.aggregate({
          where: { campaignId, status: ReferralStatus.COMPLETED },
          _sum: { referrerRewardAmount: true, refereeRewardAmount: true },
        }),
        this.databaseService.referralRedemption.count({
          where: {
            status: {
              in: ['PENDING_REVIEW', 'APPROVED', 'COMPLETED'],
            },
          },
        }),
      ]);

    const pointsAwarded = new Decimal(pointsAgg._sum.referrerRewardAmount ?? 0).plus(
      pointsAgg._sum.refereeRewardAmount ?? 0,
    );

    return {
      campaign,
      metrics: {
        totalReferrals,
        completedReferrals,
        pointsAwarded: pointsAwarded.toString(),
        redemptions,
      },
    };
  }
}
