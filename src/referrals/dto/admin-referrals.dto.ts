import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  KycTier,
  ReferralCampaignStatus,
  ReferralRewardType,
  ReferralStatus,
  ReferralRedemptionStatus,
} from '../../../generated/prisma/enums.js';

export class CreateReferralCampaignDto {
  @ApiProperty({ example: 'Welcome & Earn' })
  @IsString()
  @MinLength(2)
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ example: '2026-11-01T00:00:00.000Z' })
  @IsDateString()
  startDate!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  endDate?: string;

  @ApiPropertyOptional({ description: 'Save as draft instead of activating/scheduling' })
  @IsOptional()
  @IsBoolean()
  asDraft?: boolean;

  @ApiProperty({ enum: ReferralRewardType })
  @IsEnum(ReferralRewardType)
  rewardType!: ReferralRewardType;

  @ApiProperty({ example: 500 })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  referrerReward!: number;

  @ApiPropertyOptional({ example: 250 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  refereeReward?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  rewardCap?: number;

  @ApiProperty()
  @IsBoolean()
  requireKyc!: boolean;

  @ApiPropertyOptional({ enum: KycTier })
  @IsOptional()
  @IsEnum(KycTier)
  minKycTier?: KycTier;

  @ApiProperty()
  @IsBoolean()
  requireMinDeposit!: boolean;

  @ApiPropertyOptional({ example: 150000 })
  @ValidateIf((o: CreateReferralCampaignDto) => o.requireMinDeposit === true)
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  minDepositAmount?: number;

  @ApiProperty()
  @IsBoolean()
  notifyEmail!: boolean;

  @ApiProperty()
  @IsBoolean()
  notifyPush!: boolean;
}

export class UpdateReferralCampaignDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(2)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  startDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  endDate?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  asDraft?: boolean;

  @ApiPropertyOptional({ enum: ReferralRewardType })
  @IsOptional()
  @IsEnum(ReferralRewardType)
  rewardType?: ReferralRewardType;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  referrerReward?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  refereeReward?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  rewardCap?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  requireKyc?: boolean;

  @ApiPropertyOptional({ enum: KycTier })
  @IsOptional()
  @IsEnum(KycTier)
  minKycTier?: KycTier | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  requireMinDeposit?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  minDepositAmount?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  notifyEmail?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  notifyPush?: boolean;
}

export class ListCampaignsQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  page?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  limit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ enum: ReferralCampaignStatus })
  @IsOptional()
  @IsEnum(ReferralCampaignStatus)
  status?: ReferralCampaignStatus;
}

export class ListReferralsQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  page?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  limit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ enum: ReferralStatus })
  @IsOptional()
  @IsEnum(ReferralStatus)
  status?: ReferralStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  campaignId?: string;
}

export class ListRedemptionsQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  page?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  limit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ enum: ReferralRedemptionStatus })
  @IsOptional()
  @IsEnum(ReferralRedemptionStatus)
  status?: ReferralRedemptionStatus;
}

export class ListActivityQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  page?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  limit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  action?: string;
}

export class RejectRedemptionDto {
  @ApiProperty({ example: 'Incomplete payout details' })
  @IsString()
  @MinLength(3)
  reason!: string;
}
