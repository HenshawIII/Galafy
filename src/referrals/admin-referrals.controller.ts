import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
  ValidationPipe,
  NotFoundException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AdminJwtAuthGuard } from '../admin/auth/admin-jwt-auth.guard.js';
import { RolesGuard } from '../admin/auth/guards/roles.guard.js';
import { PermissionsGuard } from '../admin/auth/guards/permissions.guard.js';
import { RequirePermission } from '../admin/auth/decorators/permissions.decorator.js';
import { PERMISSIONS } from '../admin/auth/permissions.js';
import { AdminReferralsService } from './admin-referrals.service.js';
import { ReferralCampaignService } from './referral-campaign.service.js';
import { ReferralRedemptionService } from './referral-redemption.service.js';
import {
  CreateReferralCampaignDto,
  ListActivityQueryDto,
  ListCampaignsQueryDto,
  ListRedemptionsQueryDto,
  ListReferralsQueryDto,
  RejectRedemptionDto,
  UpdateReferralCampaignDto,
} from './dto/admin-referrals.dto.js';
@ApiTags('admin-referrals')
@Controller('admin/referrals')
@UseGuards(AdminJwtAuthGuard, RolesGuard, PermissionsGuard)
@ApiBearerAuth('bearer')
@ApiUnauthorizedResponse({ description: 'Unauthorized' })
export class AdminReferralsController {
  constructor(
    private readonly adminReferralsService: AdminReferralsService,
    private readonly campaignService: ReferralCampaignService,
    private readonly redemptionService: ReferralRedemptionService,
  ) {}

  @Get('overview')
  @RequirePermission(PERMISSIONS.VIEW_REFERRALS)
  @ApiOperation({ summary: 'Referrals dashboard overview' })
  getOverview() {
    return this.adminReferralsService.getOverview();
  }

  @Get('config/points-rate')
  @RequirePermission(PERMISSIONS.VIEW_REFERRALS)
  @ApiOperation({ summary: 'Points to Naira conversion rate' })
  async getPointsRate() {
    const rate = await this.adminReferralsService.getPointsRate();
    return { pointsToNaira: rate };
  }

  @Get('campaigns')
  @RequirePermission(PERMISSIONS.VIEW_REFERRALS)
  @ApiOperation({ summary: 'List referral campaigns' })
  async listCampaigns(
    @Query(new ValidationPipe({ transform: true })) query: ListCampaignsQueryDto,
  ) {
    const [list, stats] = await Promise.all([
      this.campaignService.listCampaigns(query),
      this.campaignService.campaignStats(),
    ]);
    return { ...list, stats };
  }

  @Post('campaigns')
  @RequirePermission(PERMISSIONS.MANAGE_REFERRAL_CAMPAIGNS)
  @ApiOperation({ summary: 'Create referral campaign' })
  createCampaign(
    @Request() req: { user: { id: string } },
    @Body(new ValidationPipe({ transform: true, whitelist: true }))
    dto: CreateReferralCampaignDto,
  ) {
    return this.campaignService.createCampaign(req.user.id, {
      name: dto.name,
      description: dto.description,
      startDate: new Date(dto.startDate),
      endDate: dto.endDate ? new Date(dto.endDate) : null,
      asDraft: dto.asDraft ?? false,
      rewardType: dto.rewardType,
      referrerReward: dto.referrerReward,
      refereeReward: dto.refereeReward,
      rewardCap: dto.rewardCap,
      requireKyc: dto.requireKyc,
      minKycTier: dto.minKycTier,
      requireMinDeposit: dto.requireMinDeposit,
      minDepositAmount: dto.minDepositAmount,
      notifyEmail: dto.notifyEmail,
      notifyPush: dto.notifyPush,
    });
  }

  @Get('campaigns/:id')
  @RequirePermission(PERMISSIONS.VIEW_REFERRALS)
  @ApiOperation({ summary: 'Campaign detail + overview metrics' })
  getCampaign(@Param('id') id: string) {
    return this.campaignService.getCampaignOverviewMetrics(id);
  }

  @Patch('campaigns/:id')
  @RequirePermission(PERMISSIONS.MANAGE_REFERRAL_CAMPAIGNS)
  @ApiOperation({ summary: 'Update referral campaign' })
  updateCampaign(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true }))
    dto: UpdateReferralCampaignDto,
  ) {
    return this.campaignService.updateCampaign(req.user.id, id, {
      ...dto,
      startDate: dto.startDate ? new Date(dto.startDate) : undefined,
      endDate:
        dto.endDate === undefined
          ? undefined
          : dto.endDate
            ? new Date(dto.endDate)
            : null,
    });
  }

  @Post('campaigns/:id/end')
  @RequirePermission(PERMISSIONS.MANAGE_REFERRAL_CAMPAIGNS)
  @ApiOperation({ summary: 'End a referral campaign' })
  endCampaign(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
  ) {
    return this.campaignService.endCampaign(req.user.id, id);
  }

  @Get('campaigns/:id/referrals')
  @RequirePermission(PERMISSIONS.VIEW_REFERRALS)
  listCampaignReferrals(
    @Param('id') id: string,
    @Query(new ValidationPipe({ transform: true })) query: ListReferralsQueryDto,
  ) {
    return this.adminReferralsService.listReferrals({ ...query, campaignId: id });
  }

  @Get('campaigns/:id/redemptions')
  @RequirePermission(PERMISSIONS.VIEW_REFERRALS)
  listCampaignRedemptions(
    @Query(new ValidationPipe({ transform: true })) query: ListRedemptionsQueryDto,
  ) {
    return this.redemptionService.listRedemptions(query);
  }

  @Get('campaigns/:id/activity')
  @RequirePermission(PERMISSIONS.VIEW_REFERRALS)
  listActivity(
    @Param('id') id: string,
    @Query(new ValidationPipe({ transform: true })) query: ListActivityQueryDto,
  ) {
    return this.campaignService.listActivity(id, query);
  }

  @Get()
  @RequirePermission(PERMISSIONS.VIEW_REFERRALS)
  @ApiOperation({ summary: 'List all referrals' })
  listReferrals(
    @Query(new ValidationPipe({ transform: true })) query: ListReferralsQueryDto,
  ) {
    return this.adminReferralsService.listReferrals(query);
  }

  @Get('detail/:id')
  @RequirePermission(PERMISSIONS.VIEW_REFERRALS)
  @ApiOperation({ summary: 'Referral detail for drawer' })
  async getReferralDetail(@Param('id') id: string) {
    const detail = await this.adminReferralsService.getReferralDetail(id);
    if (!detail) throw new NotFoundException('Referral not found');
    return detail;
  }

  @Get('redemptions')
  @RequirePermission(PERMISSIONS.VIEW_REFERRALS)
  listRedemptions(
    @Query(new ValidationPipe({ transform: true })) query: ListRedemptionsQueryDto,
  ) {
    return this.redemptionService.listRedemptions(query);
  }

  @Get('redemptions/:id')
  @RequirePermission(PERMISSIONS.VIEW_REFERRALS)
  getRedemption(@Param('id') id: string) {
    return this.redemptionService.getRedemptionDetail(id);
  }

  @Post('redemptions/:id/approve')
  @RequirePermission(PERMISSIONS.MANAGE_REFERRAL_REDEMPTIONS)
  approveRedemption(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
  ) {
    return this.redemptionService.approve(id, req.user.id);
  }

  @Post('redemptions/:id/reject')
  @RequirePermission(PERMISSIONS.MANAGE_REFERRAL_REDEMPTIONS)
  rejectRedemption(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true }))
    dto: RejectRedemptionDto,
  ) {
    return this.redemptionService.reject(id, req.user.id, dto.reason);
  }
}
