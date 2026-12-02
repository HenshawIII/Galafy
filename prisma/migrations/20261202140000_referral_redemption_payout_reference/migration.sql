-- AlterTable
ALTER TABLE "ReferralRedemption" ADD COLUMN "payoutReference" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "ReferralRedemption_payoutReference_key" ON "ReferralRedemption"("payoutReference");
