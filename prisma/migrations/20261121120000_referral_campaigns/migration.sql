-- CreateEnum
CREATE TYPE "ReferralCampaignStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'ACTIVE', 'COMPLETED', 'ENDED');

-- CreateEnum
CREATE TYPE "ReferralRewardType" AS ENUM ('POINTS', 'NAIRA');

-- CreateEnum
CREATE TYPE "ReferralStatus" AS ENUM ('JOINED', 'PENDING', 'COMPLETED');

-- CreateEnum
CREATE TYPE "ReferralRedemptionStatus" AS ENUM ('PENDING_REVIEW', 'APPROVED', 'COMPLETED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ReferralActivityActorType" AS ENUM ('ADMIN', 'SYSTEM');

-- CreateTable
CREATE TABLE "ReferralCampaign" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "startDate" TIMESTAMP(3) NOT NULL,
    "endDate" TIMESTAMP(3),
    "status" "ReferralCampaignStatus" NOT NULL DEFAULT 'DRAFT',
    "rewardType" "ReferralRewardType" NOT NULL DEFAULT 'POINTS',
    "referrerReward" DECIMAL(19,2) NOT NULL,
    "refereeReward" DECIMAL(19,2),
    "rewardCap" DECIMAL(19,2),
    "requireKyc" BOOLEAN NOT NULL DEFAULT false,
    "minKycTier" "KycTier",
    "requireMinDeposit" BOOLEAN NOT NULL DEFAULT false,
    "minDepositAmount" DECIMAL(19,2),
    "notifyEmail" BOOLEAN NOT NULL DEFAULT true,
    "notifyPush" BOOLEAN NOT NULL DEFAULT true,
    "createdByAdminId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReferralCampaign_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "Referral" ADD COLUMN "campaignId" TEXT,
ADD COLUMN "status" "ReferralStatus" NOT NULL DEFAULT 'JOINED',
ADD COLUMN "referrerRewardAmount" DECIMAL(19,2),
ADD COLUMN "refereeRewardAmount" DECIMAL(19,2),
ADD COLUMN "qualifiedAt" TIMESTAMP(3),
ADD COLUMN "completedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ReferralPointsBalance" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "balance" DECIMAL(19,2) NOT NULL DEFAULT 0,
    "lifetimeEarned" DECIMAL(19,2) NOT NULL DEFAULT 0,
    "lifetimeRedeemed" DECIMAL(19,2) NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralPointsBalance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralRedemption" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "points" DECIMAL(19,2) NOT NULL,
    "nairaAmount" DECIMAL(19,2) NOT NULL,
    "status" "ReferralRedemptionStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "payoutBankName" TEXT,
    "payoutAccountLast4" TEXT,
    "payoutAccountName" TEXT,
    "reviewedByAdminId" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReferralRedemption_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralPointsLedger" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "referralId" TEXT,
    "redemptionId" TEXT,
    "delta" DECIMAL(19,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "balanceAfter" DECIMAL(19,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralPointsLedger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralCampaignActivity" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "actorType" "ReferralActivityActorType" NOT NULL,
    "actorAdminId" TEXT,
    "action" TEXT NOT NULL,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralCampaignActivity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReferralCampaign_status_idx" ON "ReferralCampaign"("status");

-- CreateIndex
CREATE INDEX "ReferralCampaign_startDate_idx" ON "ReferralCampaign"("startDate");

-- CreateIndex
CREATE INDEX "ReferralCampaign_endDate_idx" ON "ReferralCampaign"("endDate");

-- CreateIndex
CREATE INDEX "ReferralCampaign_createdByAdminId_idx" ON "ReferralCampaign"("createdByAdminId");

-- CreateIndex
CREATE UNIQUE INDEX "ReferralPointsBalance_userId_key" ON "ReferralPointsBalance"("userId");

-- CreateIndex
CREATE INDEX "ReferralRedemption_userId_idx" ON "ReferralRedemption"("userId");

-- CreateIndex
CREATE INDEX "ReferralRedemption_status_idx" ON "ReferralRedemption"("status");

-- CreateIndex
CREATE INDEX "ReferralRedemption_createdAt_idx" ON "ReferralRedemption"("createdAt");

-- CreateIndex
CREATE INDEX "ReferralRedemption_reviewedByAdminId_idx" ON "ReferralRedemption"("reviewedByAdminId");

-- CreateIndex
CREATE INDEX "ReferralPointsLedger_userId_createdAt_idx" ON "ReferralPointsLedger"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "ReferralPointsLedger_referralId_idx" ON "ReferralPointsLedger"("referralId");

-- CreateIndex
CREATE INDEX "ReferralPointsLedger_redemptionId_idx" ON "ReferralPointsLedger"("redemptionId");

-- CreateIndex
CREATE INDEX "ReferralCampaignActivity_campaignId_createdAt_idx" ON "ReferralCampaignActivity"("campaignId", "createdAt");

-- CreateIndex
CREATE INDEX "ReferralCampaignActivity_actorAdminId_idx" ON "ReferralCampaignActivity"("actorAdminId");

-- CreateIndex
CREATE INDEX "ReferralCampaignActivity_action_idx" ON "ReferralCampaignActivity"("action");

-- CreateIndex
CREATE INDEX "Referral_campaignId_idx" ON "Referral"("campaignId");

-- CreateIndex
CREATE INDEX "Referral_status_idx" ON "Referral"("status");

-- CreateIndex
CREATE INDEX "Referral_createdAt_idx" ON "Referral"("createdAt");

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "ReferralCampaign"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralCampaign" ADD CONSTRAINT "ReferralCampaign_createdByAdminId_fkey" FOREIGN KEY ("createdByAdminId") REFERENCES "Admin"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralPointsBalance" ADD CONSTRAINT "ReferralPointsBalance_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralRedemption" ADD CONSTRAINT "ReferralRedemption_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralRedemption" ADD CONSTRAINT "ReferralRedemption_reviewedByAdminId_fkey" FOREIGN KEY ("reviewedByAdminId") REFERENCES "Admin"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralPointsLedger" ADD CONSTRAINT "ReferralPointsLedger_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralPointsLedger" ADD CONSTRAINT "ReferralPointsLedger_referralId_fkey" FOREIGN KEY ("referralId") REFERENCES "Referral"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralPointsLedger" ADD CONSTRAINT "ReferralPointsLedger_redemptionId_fkey" FOREIGN KEY ("redemptionId") REFERENCES "ReferralRedemption"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralCampaignActivity" ADD CONSTRAINT "ReferralCampaignActivity_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "ReferralCampaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralCampaignActivity" ADD CONSTRAINT "ReferralCampaignActivity_actorAdminId_fkey" FOREIGN KEY ("actorAdminId") REFERENCES "Admin"("id") ON DELETE SET NULL ON UPDATE CASCADE;
