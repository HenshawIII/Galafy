import { Injectable, Logger } from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { DatabaseService } from '../database/database.service.js';
import {
  FundingStatus,
  KycTier,
  ReferralCampaignStatus,
  ReferralStatus,
} from '../../generated/prisma/enums.js';
import { TIER_RANK } from './referral.constants.js';
import { ReferralRewardService } from './referral-reward.service.js';

@Injectable()
export class ReferralQualificationService {
  private readonly logger = new Logger(ReferralQualificationService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly rewardService: ReferralRewardService,
  ) {}

  private tierMeets(actual: KycTier, required: KycTier): boolean {
    return (TIER_RANK[actual] ?? 0) >= (TIER_RANK[required] ?? 0);
  }

  async getSuccessfulDepositTotal(userId: string): Promise<Decimal> {
    const customer = await this.databaseService.customer.findUnique({
      where: { userId },
      select: { id: true, wallets: { select: { id: true } } },
    });
    if (!customer?.wallets.length) return new Decimal(0);

    const walletIds = customer.wallets.map((w) => w.id);
    const agg = await this.databaseService.fundingTransaction.aggregate({
      where: {
        walletId: { in: walletIds },
        status: FundingStatus.SUCCESS,
      },
      _sum: { amount: true },
    });
    return new Decimal(agg._sum.amount ?? 0);
  }

  async getQualificationProgress(
    referredUserId: string,
    campaign: {
      requireKyc: boolean;
      minKycTier: KycTier | null;
      requireMinDeposit: boolean;
      minDepositAmount: Decimal | null;
      status: ReferralCampaignStatus;
    },
  ) {
    const requiredTier = campaign.requireKyc
      ? (campaign.minKycTier ?? KycTier.Tier_1)
      : null;
    const customer = await this.databaseService.customer.findUnique({
      where: { userId: referredUserId },
      select: { tier: true },
    });
    const currentTier = customer?.tier ?? KycTier.Tier_0;
    const kycMet =
      !campaign.requireKyc ||
      (requiredTier != null && this.tierMeets(currentTier, requiredTier));

    const depositRequired = campaign.requireMinDeposit
      ? (campaign.minDepositAmount ?? new Decimal(0))
      : null;
    const depositTotal = campaign.requireMinDeposit
      ? await this.getSuccessfulDepositTotal(referredUserId)
      : new Decimal(0);
    const depositMet =
      !campaign.requireMinDeposit ||
      (depositRequired != null && depositTotal.gte(depositRequired));

    const qualified = await this.isQualified(referredUserId, campaign);

    return {
      kycMet,
      currentTier,
      requiredTier,
      depositTotal: depositTotal.toFixed(2),
      depositRequired: depositRequired?.toFixed(2) ?? null,
      depositMet,
      qualified,
    };
  }

  async isQualified(
    referredUserId: string,
    campaign: {
      requireKyc: boolean;
      minKycTier: KycTier | null;
      requireMinDeposit: boolean;
      minDepositAmount: Decimal | null;
      status: ReferralCampaignStatus;
    },
  ): Promise<boolean> {
    if (
      campaign.status === ReferralCampaignStatus.ENDED ||
      campaign.status === ReferralCampaignStatus.DRAFT ||
      campaign.status === ReferralCampaignStatus.COMPLETED
    ) {
      return false;
    }

    if (!campaign.requireKyc && !campaign.requireMinDeposit) {
      // Join-only: qualify immediately
      return true;
    }

    if (campaign.requireKyc) {
      const customer = await this.databaseService.customer.findUnique({
        where: { userId: referredUserId },
        select: { tier: true },
      });
      const required = campaign.minKycTier ?? KycTier.Tier_1;
      if (!customer || !this.tierMeets(customer.tier, required)) {
        return false;
      }
    }

    if (campaign.requireMinDeposit) {
      const min = campaign.minDepositAmount ?? new Decimal(0);
      const total = await this.getSuccessfulDepositTotal(referredUserId);
      if (total.lt(min)) return false;
    }

    return true;
  }

  /**
   * Re-evaluate a single referral row (by referred user or referral id).
   */
  async evaluateReferral(referralId: string): Promise<void> {
    const referral = await this.databaseService.referral.findUnique({
      where: { id: referralId },
      include: { campaign: true },
    });
    if (!referral || referral.status === ReferralStatus.COMPLETED) return;
    if (!referral.campaignId || !referral.campaign) return;

    const campaign = referral.campaign;
    if (
      campaign.status !== ReferralCampaignStatus.ACTIVE &&
      campaign.status !== ReferralCampaignStatus.SCHEDULED
    ) {
      return;
    }

    const qualified = await this.isQualified(referral.referredUserId, campaign);
    if (!qualified) {
      if (referral.status === ReferralStatus.JOINED) {
        await this.databaseService.referral.update({
          where: { id: referral.id },
          data: { status: ReferralStatus.PENDING },
        });
      }
      return;
    }

    await this.rewardService.awardForQualifiedReferral(referral.id);
  }

  async evaluateForReferredUser(referredUserId: string): Promise<void> {
    const referral = await this.databaseService.referral.findUnique({
      where: { referredUserId },
      select: { id: true, status: true },
    });
    if (!referral || referral.status === ReferralStatus.COMPLETED) return;
    try {
      await this.evaluateReferral(referral.id);
    } catch (error) {
      this.logger.warn(
        `Referral qualification failed for user ${referredUserId}: ${String(error)}`,
      );
    }
  }
}
