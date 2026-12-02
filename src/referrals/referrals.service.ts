import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { randomInt } from 'crypto';
import { DatabaseService } from '../database/database.service.js';
import {
  REFERRAL_CODE_ALPHABET,
  REFERRAL_CODE_LENGTH,
  REFERRAL_ERRORS,
} from './referral.constants.js';
import { ReferralCampaignService } from './referral-campaign.service.js';
import { ReferralQualificationService } from './referral-qualification.service.js';
import { ReferralRedemptionService } from './referral-redemption.service.js';
import { ReferralStatus } from '../../generated/prisma/enums.js';

@Injectable()
export class ReferralsService {
  private readonly logger = new Logger(ReferralsService.name);
  private readonly MAX_CODE_ATTEMPTS = 12;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly campaignService: ReferralCampaignService,
    private readonly qualificationService: ReferralQualificationService,
    private readonly redemptionService: ReferralRedemptionService,
  ) {}

  normalizeCode(code: string): string {
    return code.trim().toUpperCase();
  }

  private generateRandomCode(): string {
    let code = '';
    for (let i = 0; i < REFERRAL_CODE_LENGTH; i++) {
      code += REFERRAL_CODE_ALPHABET[randomInt(REFERRAL_CODE_ALPHABET.length)];
    }
    return code;
  }

  async generateUniqueCode(): Promise<string> {
    for (let attempt = 0; attempt < this.MAX_CODE_ATTEMPTS; attempt++) {
      const code = this.generateRandomCode();
      const existing = await this.databaseService.user.findUnique({
        where: { referralCode: code },
        select: { id: true },
      });
      if (!existing) {
        return code;
      }
    }
    throw new BadRequestException('Unable to generate a unique referral code. Please try again.');
  }

  async ensureUserReferralCode(userId: string): Promise<string> {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      select: { id: true, referralCode: true },
    });
    if (!user) {
      throw new BadRequestException('User not found');
    }
    if (user.referralCode) {
      return user.referralCode;
    }

    for (let attempt = 0; attempt < this.MAX_CODE_ATTEMPTS; attempt++) {
      const code = await this.generateUniqueCode();
      try {
        const updated = await this.databaseService.user.update({
          where: { id: userId },
          data: { referralCode: code },
          select: { referralCode: true },
        });
        return updated.referralCode as string;
      } catch {
        this.logger.warn(`Referral code collision for user ${userId}, retrying`);
      }
    }

    const again = await this.databaseService.user.findUnique({
      where: { id: userId },
      select: { referralCode: true },
    });
    if (again?.referralCode) {
      return again.referralCode;
    }
    throw new BadRequestException('Unable to generate a unique referral code. Please try again.');
  }

  async validateCode(rawCode: string) {
    try {
      const { code, referrerId } = await this.assertValidReferralCode(rawCode);
      const referrer = await this.databaseService.user.findUnique({
        where: { id: referrerId },
        select: { username: true, firstName: true },
      });
      return {
        valid: true,
        code,
        referrer: referrer
          ? { username: referrer.username, firstName: referrer.firstName }
          : null,
      };
    } catch {
      return { valid: false, code: this.normalizeCode(rawCode), referrer: null };
    }
  }

  async assertValidReferralCode(rawCode: string): Promise<{
    code: string;
    referrerId: string;
  }> {
    const code = this.normalizeCode(rawCode);
    if (code.length !== REFERRAL_CODE_LENGTH) {
      throw new BadRequestException(REFERRAL_ERRORS.INVALID);
    }
    const result = await this.databaseService.user.findUnique({
      where: { referralCode: code },
      select: { id: true },
    });
    if (!result) {
      throw new BadRequestException(REFERRAL_ERRORS.INVALID);
    }
    return { code, referrerId: result.id };
  }

  async attributeReferral(referredUserId: string, rawCode: string): Promise<{
    referrerId: string;
    codeUsed: string;
    createdAt: Date;
    referralId: string;
  }> {
    const { code, referrerId } = await this.assertValidReferralCode(rawCode);

    if (referrerId === referredUserId) {
      throw new BadRequestException(REFERRAL_ERRORS.SELF);
    }

    const existing = await this.databaseService.referral.findUnique({
      where: { referredUserId },
      select: { id: true },
    });
    if (existing) {
      throw new BadRequestException(REFERRAL_ERRORS.ALREADY_ATTRIBUTED);
    }

    const campaign = await this.campaignService.findActiveCampaignForAttribution();

    try {
      const row = await this.databaseService.referral.create({
        data: {
          referrerId,
          referredUserId,
          codeUsed: code,
          campaignId: campaign?.id ?? null,
          status: campaign ? ReferralStatus.PENDING : ReferralStatus.JOINED,
        },
        select: {
          id: true,
          referrerId: true,
          codeUsed: true,
          createdAt: true,
        },
      });

      if (campaign) {
        void this.qualificationService.evaluateReferral(row.id);
      }

      return {
        referrerId: row.referrerId,
        codeUsed: row.codeUsed,
        createdAt: row.createdAt,
        referralId: row.id,
      };
    } catch (error: unknown) {
      const again = await this.databaseService.referral.findUnique({
        where: { referredUserId },
        select: { id: true },
      });
      if (again) {
        throw new BadRequestException(REFERRAL_ERRORS.ALREADY_ATTRIBUTED);
      }
      throw error;
    }
  }

  async getReferralSummary(userId: string) {
    const referralCode = await this.ensureUserReferralCode(userId);
    const [balance, pointsToNairaRate, activeCampaign] = await Promise.all([
      this.redemptionService.getBalance(userId),
      this.redemptionService.getPointsRate(),
      this.campaignService.findActiveCampaignForAttribution(),
    ]);

    const [received, given] = await Promise.all([
      this.databaseService.referral.findUnique({
        where: { referredUserId: userId },
        select: {
          createdAt: true,
          status: true,
          campaign: {
            select: {
              id: true,
              name: true,
              requireKyc: true,
              minKycTier: true,
              requireMinDeposit: true,
              minDepositAmount: true,
              status: true,
            },
          },
          referrer: {
            select: {
              id: true,
              username: true,
              firstName: true,
              lastName: true,
            },
          },
        },
      }),
      this.databaseService.referral.findMany({
        where: { referrerId: userId },
        orderBy: { createdAt: 'desc' },
        select: {
          createdAt: true,
          status: true,
          referrerRewardAmount: true,
          referredUser: {
            select: {
              id: true,
              username: true,
              firstName: true,
              lastName: true,
            },
          },
        },
      }),
    ]);

    let qualificationProgress: Awaited<
      ReturnType<ReferralQualificationService['getQualificationProgress']>
    > | null = null;
    if (received?.status === ReferralStatus.PENDING && received.campaign) {
      qualificationProgress = await this.qualificationService.getQualificationProgress(
        userId,
        received.campaign,
      );
    }

    return {
      referralCode,
      referralBalance: balance.toFixed(2),
      pointsToNairaRate,
      activeCampaign: activeCampaign
        ? {
            id: activeCampaign.id,
            name: activeCampaign.name,
            description: activeCampaign.description,
            rewardType: activeCampaign.rewardType,
            referrerReward: activeCampaign.referrerReward.toString(),
            refereeReward: activeCampaign.refereeReward?.toString() ?? null,
            requireKyc: activeCampaign.requireKyc,
            minKycTier: activeCampaign.minKycTier,
            requireMinDeposit: activeCampaign.requireMinDeposit,
            minDepositAmount: activeCampaign.minDepositAmount?.toString() ?? null,
            endDate: activeCampaign.endDate?.toISOString() ?? null,
          }
        : null,
      referredBy: received
        ? {
            id: received.referrer.id,
            username: received.referrer.username,
            firstName: received.referrer.firstName,
            lastName: received.referrer.lastName,
            attributedAt: received.createdAt.toISOString(),
            status: received.status,
          }
        : null,
      qualificationProgress,
      referrals: given.map((row) => ({
        id: row.referredUser.id,
        username: row.referredUser.username,
        firstName: row.referredUser.firstName,
        lastName: row.referredUser.lastName,
        createdAt: row.createdAt.toISOString(),
        status: row.status,
        pointsAwarded: row.referrerRewardAmount?.toString() ?? null,
      })),
    };
  }

  async getPointsRate() {
    const pointsToNairaRate = await this.redemptionService.getPointsRate();
    return { pointsToNairaRate };
  }

  async getLedger(userId: string, page = 1, limit = 20) {
    return this.redemptionService.listUserLedger(userId, page, limit);
  }

  async getMyRedemptions(userId: string, page = 1, limit = 20) {
    return this.redemptionService.listUserRedemptions(userId, page, limit);
  }

  async claimReferralBalance(userId: string) {
    return this.redemptionService.createClaim(userId);
  }
}
