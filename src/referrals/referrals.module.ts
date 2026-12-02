import { Module, forwardRef } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { ConfigModule } from '../config/config.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { EmailModule } from '../users/email.module.js';
import { AdminAuthModule } from '../admin/auth/admin-auth.module.js';
import { ProviderModule } from '../provider/provider.module.js';
import { OrganizationWalletService } from '../common/services/organization-wallet.service.js';
import { ReferralsController } from './referrals.controller.js';
import { ReferralsService } from './referrals.service.js';
import { ReferralCampaignService } from './referral-campaign.service.js';
import { ReferralQualificationService } from './referral-qualification.service.js';
import { ReferralRewardService } from './referral-reward.service.js';
import { ReferralRedemptionService } from './referral-redemption.service.js';
import { AdminReferralsService } from './admin-referrals.service.js';
import { AdminReferralsController } from './admin-referrals.controller.js';

@Module({
  imports: [
    DatabaseModule,
    ConfigModule,
    NotificationsModule,
    EmailModule,
    forwardRef(() => AdminAuthModule),
    forwardRef(() => ProviderModule),
  ],
  controllers: [ReferralsController, AdminReferralsController],
  providers: [
    ReferralsService,
    ReferralCampaignService,
    ReferralQualificationService,
    ReferralRewardService,
    ReferralRedemptionService,
    AdminReferralsService,
    OrganizationWalletService,
  ],
  exports: [
    ReferralsService,
    ReferralQualificationService,
    ReferralCampaignService,
    ReferralRedemptionService,
  ],
})
export class ReferralsModule {}
