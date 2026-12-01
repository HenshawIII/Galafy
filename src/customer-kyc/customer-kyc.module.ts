import { Module, forwardRef } from '@nestjs/common';
import { CustomerKycController } from './customer-kyc.controller.js';
import { CustomerKycService } from './customer-kyc.service.js';
import { DatabaseModule } from '../database/database.module.js';
import { ProviderModule } from '../provider/provider.module.js';
import { CacheModule } from '../cache/cache.module.js';
import { ReferralsModule } from '../referrals/referrals.module.js';
import { ProviderAccountStatusModule } from '../common/provider-account-status/provider-account-status.module.js';

@Module({
  imports: [
    DatabaseModule,
    CacheModule,
    forwardRef(() => ProviderModule),
    forwardRef(() => ReferralsModule),
    ProviderAccountStatusModule,
  ],
  controllers: [CustomerKycController],
  providers: [CustomerKycService],
  exports: [CustomerKycService],
})
export class CustomerKycModule {}
