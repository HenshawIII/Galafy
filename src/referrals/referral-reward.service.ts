import { Injectable, Logger } from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { DatabaseService } from '../database/database.service.js';
import {
  ReferralActivityActorType,
  ReferralCampaignStatus,
  ReferralRewardType,
  ReferralStatus,
  TransactionDirection,
  TransactionStatus,
  TransactionType,
} from '../../generated/prisma/enums.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { EmailService } from '../users/email.service.js';
import { ReferralCampaignService } from './referral-campaign.service.js';

@Injectable()
export class ReferralRewardService {
  private readonly logger = new Logger(ReferralRewardService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly notificationsService: NotificationsService,
    private readonly emailService: EmailService,
    private readonly campaignService: ReferralCampaignService,
  ) {}

  private async creditPoints(
    tx: Parameters<Parameters<DatabaseService['$transaction']>[0]>[0],
    userId: string,
    amount: Decimal,
    reason: string,
    referralId: string,
  ) {
    const existing = await tx.referralPointsBalance.findUnique({
      where: { userId },
    });
    const balance = existing
      ? await tx.referralPointsBalance.update({
          where: { userId },
          data: {
            balance: existing.balance.plus(amount),
            lifetimeEarned: existing.lifetimeEarned.plus(amount),
          },
        })
      : await tx.referralPointsBalance.create({
          data: {
            userId,
            balance: amount,
            lifetimeEarned: amount,
          },
        });

    await tx.referralPointsLedger.create({
      data: {
        userId,
        referralId,
        delta: amount,
        reason,
        balanceAfter: balance.balance,
      },
    });

    return balance.balance;
  }

  private async creditNairaWallet(
    tx: Parameters<Parameters<DatabaseService['$transaction']>[0]>[0],
    userId: string,
    amount: Decimal,
    referralId: string,
  ) {
    const customer = await tx.customer.findUnique({
      where: { userId },
      select: {
        id: true,
        wallets: {
          where: { isDefault: true },
          take: 1,
          select: { id: true, currencyId: true, availableBalance: true, ledgerBalance: true },
        },
      },
    });
    const wallet =
      customer?.wallets[0] ??
      (
        await tx.wallet.findFirst({
          where: { customer: { userId } },
          select: { id: true, currencyId: true, availableBalance: true, ledgerBalance: true },
        })
      );

    if (!wallet) {
      this.logger.warn(`No wallet for naira referral reward user=${userId} referral=${referralId}`);
      return;
    }

    await tx.$queryRaw`SELECT id FROM "Wallet" WHERE id = ${wallet.id} FOR UPDATE`;
    const locked = await tx.wallet.findUnique({
      where: { id: wallet.id },
      select: { id: true, currencyId: true, availableBalance: true, ledgerBalance: true },
    });
    if (!locked) return;

    await tx.wallet.update({
      where: { id: locked.id },
      data: {
        availableBalance: locked.availableBalance.plus(amount),
        ledgerBalance: locked.ledgerBalance.plus(amount),
      },
    });

    await tx.transaction.create({
      data: {
        walletId: locked.id,
        type: TransactionType.ADJUSTMENT,
        direction: TransactionDirection.CREDIT,
        status: TransactionStatus.SUCCESS,
        amount,
        currencyId: locked.currencyId,
        reference: `REF-REWARD-${referralId}-${userId.slice(0, 8)}`,
        narration: 'Referral reward credit',
        metadata: {
          referralReward: true,
          referralId,
          userId,
        },
      },
    });
  }

  async awardForQualifiedReferral(referralId: string): Promise<boolean> {
    const referral = await this.databaseService.referral.findUnique({
      where: { id: referralId },
      include: { campaign: true },
    });
    if (!referral?.campaign || referral.status === ReferralStatus.COMPLETED) {
      return false;
    }

    const campaign = referral.campaign;
    if (campaign.status === ReferralCampaignStatus.ENDED) return false;

    let referrerAmount = new Decimal(campaign.referrerReward);
    let refereeAmount = campaign.refereeReward
      ? new Decimal(campaign.refereeReward)
      : new Decimal(0);

    if (campaign.rewardCap) {
      const awarded = await this.databaseService.referral.aggregate({
        where: {
          campaignId: campaign.id,
          status: ReferralStatus.COMPLETED,
        },
        _sum: { referrerRewardAmount: true },
      });
      const spent = new Decimal(awarded._sum.referrerRewardAmount ?? 0);
      const remaining = new Decimal(campaign.rewardCap).minus(spent);
      if (remaining.lte(0)) {
        this.logger.log(`Campaign ${campaign.id} reward cap reached; skipping award`);
        await this.databaseService.referral.update({
          where: { id: referralId },
          data: {
            status: ReferralStatus.COMPLETED,
            qualifiedAt: new Date(),
            completedAt: new Date(),
            referrerRewardAmount: new Decimal(0),
            refereeRewardAmount: new Decimal(0),
          },
        });
        return false;
      }
      if (referrerAmount.gt(remaining)) {
        referrerAmount = remaining;
        refereeAmount = new Decimal(0);
      }
    }

    await this.databaseService.$transaction(async (tx) => {
      const locked = await tx.referral.findUnique({ where: { id: referralId } });
      if (!locked || locked.status === ReferralStatus.COMPLETED) return;

      if (campaign.rewardType === ReferralRewardType.POINTS) {
        if (referrerAmount.gt(0)) {
          await this.creditPoints(
            tx,
            referral.referrerId,
            referrerAmount,
            'REFERRER_REWARD',
            referralId,
          );
        }
        if (refereeAmount.gt(0)) {
          await this.creditPoints(
            tx,
            referral.referredUserId,
            refereeAmount,
            'REFEREE_REWARD',
            referralId,
          );
        }
      } else {
        if (referrerAmount.gt(0)) {
          await this.creditNairaWallet(tx, referral.referrerId, referrerAmount, referralId);
        }
        if (refereeAmount.gt(0)) {
          await this.creditNairaWallet(tx, referral.referredUserId, refereeAmount, referralId);
        }
      }

      await tx.referral.update({
        where: { id: referralId },
        data: {
          status: ReferralStatus.COMPLETED,
          qualifiedAt: new Date(),
          completedAt: new Date(),
          referrerRewardAmount: referrerAmount,
          refereeRewardAmount: refereeAmount.gt(0) ? refereeAmount : null,
        },
      });
    });

    await this.campaignService.logActivity(
      campaign.id,
      ReferralActivityActorType.SYSTEM,
      null,
      'POINTS_AWARDED',
      {
        referralId,
        referrerReward: referrerAmount.toString(),
        refereeReward: refereeAmount.toString(),
        rewardType: campaign.rewardType,
      },
    );

    void this.notifyReward(referral.referrerId, referral.referredUserId, campaign, referrerAmount, refereeAmount);

    return true;
  }

  private async notifyReward(
    referrerId: string,
    referredUserId: string,
    campaign: {
      id: string;
      name: string;
      notifyEmail: boolean;
      notifyPush: boolean;
      rewardType: ReferralRewardType;
    },
    referrerAmount: Decimal,
    refereeAmount: Decimal,
  ) {
    const unit = campaign.rewardType === ReferralRewardType.POINTS ? 'pts' : 'NGN';
    const title = 'Referral reward earned';
    try {
      if (campaign.notifyPush) {
        if (referrerAmount.gt(0)) {
          await this.notificationsService.sendNotificationIfEnabled(referrerId, {
            data: {
              type: 'REFERRAL_REWARD',
              campaignId: campaign.id,
            },
            notification: {
              title,
              body: `You earned ${referrerAmount.toString()} ${unit} from campaign ${campaign.name}`,
            },
          });
        }
        if (refereeAmount.gt(0)) {
          await this.notificationsService.sendNotificationIfEnabled(referredUserId, {
            data: {
              type: 'REFERRAL_REWARD',
              campaignId: campaign.id,
            },
            notification: {
              title,
              body: `You earned ${refereeAmount.toString()} ${unit} as a welcome referral reward`,
            },
          });
        }
      }
      if (campaign.notifyEmail) {
        const users = await this.databaseService.user.findMany({
          where: { id: { in: [referrerId, referredUserId] } },
          select: { id: true, email: true, firstName: true },
        });
        for (const u of users) {
          if (!u.email) continue;
          const amount =
            u.id === referrerId ? referrerAmount : refereeAmount;
          if (!amount.gt(0)) continue;
          await this.emailService.sendReferralRewardEmail(u.email, {
            firstName: u.firstName,
            amountLabel: `${amount.toString()} ${unit}`,
            campaignName: campaign.name,
          });
        }
      }
    } catch (error) {
      this.logger.warn(`Referral reward notify failed: ${String(error)}`);
    }
  }
}
