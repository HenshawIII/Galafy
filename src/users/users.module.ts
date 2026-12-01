import { Module, forwardRef } from '@nestjs/common';
import { UsersService } from './users.service.js';
import { UsersController } from './users.controller.js';
import { DatabaseModule } from '../database/database.module.js';
import { EmailModule } from './email.module.js';
import { CustomerKycModule } from '../customer-kyc/customer-kyc.module.js';
import { JwtModule } from '@nestjs/jwt';
import { CacheModule } from '../cache/cache.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { ReferralsModule } from '../referrals/referrals.module.js';
import { BankDirectoryModule } from '../bank-directory/bank-directory.module.js';
import { config } from 'dotenv';
config();

@Module({
  imports: [
    DatabaseModule,
    EmailModule,
    CustomerKycModule,
    CacheModule,
    NotificationsModule,
    forwardRef(() => ReferralsModule),
    BankDirectoryModule,
    JwtModule.register({
      secret: process.env.JWT_SECRET,
      signOptions: { expiresIn: '7d' }, // 7 days - suitable for mobile apps
    }),
  ],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService, EmailModule],
})
export class UsersModule {}
