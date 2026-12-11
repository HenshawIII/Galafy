import { forwardRef, Inject, Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { KycTier } from '../users/dto/create-user-dto.js';
import { Tier1FaceStatus, WebhookProcessingStatus } from '../../generated/prisma/enums.js';
import { MixpanelService } from '../analytics/mixpanel.service.js';
import { MixpanelEvent } from '../analytics/mixpanel.events.js';
import { EmailService } from '../users/email.service.js';
import { CustomerKycService } from '../customer-kyc/customer-kyc.service.js';
import {
  classifyAccountUpgradeOutcome,
  extractAccountUpgradeCallbackFields,
} from '../common/utils/account-upgrade-callback.util.js';

const DEFAULT_CURRENCY_ID = 'fd5e474d-bb42-4db1-ab74-e8d2a01047e9';

type Tier1AccountStatus = 'PENDING' | 'COMPLETED' | 'FAILED';

@Injectable()
export class ProviderCallbackService {
  private readonly logger = new Logger(ProviderCallbackService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly mixpanel: MixpanelService,
    private readonly emailService: EmailService,
    @Inject(forwardRef(() => CustomerKycService))
    private readonly customerKycService: CustomerKycService,
  ) {}

  private notifyComplianceOfKycFailure(params: {
    userId: string;
    customerId: string;
    currentTier?: string | number | null;
    maskedNuban?: string | null;
    correlationId?: string | null;
    trackingId?: string | null;
    providerMessage?: string | null;
  }): void {
    void this.sendKycFailureComplianceEmailSafe(params).catch((err) => {
      this.logger.warn(
        `KYC compliance email failed (user=${params.userId} reason=account_creation_failed): ${(err as Error)?.message ?? err}`,
      );
    });
  }

  private async sendKycFailureComplianceEmailSafe(params: {
    userId: string;
    customerId: string;
    currentTier?: string | number | null;
    maskedNuban?: string | null;
    correlationId?: string | null;
    trackingId?: string | null;
    providerMessage?: string | null;
  }): Promise<void> {
    const user = await this.databaseService.user.findUnique({ where: { id: params.userId } });
    await this.emailService.sendKycFailureComplianceEmail({
      tier: 1,
      reason: 'account_creation_failed',
      user: {
        id: params.userId,
        email: user?.email,
        username: user?.username,
        firstName: user?.firstName,
        lastName: user?.lastName,
        phone: user?.phone,
      },
      customerId: params.customerId,
      currentTier: params.currentTier,
      maskedNuban: params.maskedNuban,
      providerMessage: params.providerMessage,
      correlationId: params.correlationId,
      trackingId: params.trackingId,
    });
  }

  private mask(value: unknown, visibleTail = 4): string {
    const str = typeof value === 'string' ? value.trim() : value != null ? String(value).trim() : '';
    if (!str) return 'n/a';
    if (str.length <= visibleTail) return '*'.repeat(str.length);
    return `${'*'.repeat(str.length - visibleTail)}${str.slice(-visibleTail)}`;
  }

  private isDevMode(): boolean {
    const nodeEnv = (process.env.NODE_ENV ?? 'development').toLowerCase();
    return nodeEnv !== 'production';
  }

  /**
   * Dev-safe policy:
   * In non-production environments, optionally treat "pending" callback status as completed.
   * This helps when sandbox callbacks are dummy and never move to Active.
   *
   * Enable with:
   * - ALAT_DEV_ACCEPT_PENDING_CALLBACK=true
   */
  private shouldAcceptPendingInDev(): boolean {
    if (!this.isDevMode()) return false;
    return (process.env.ALAT_DEV_ACCEPT_PENDING_CALLBACK ?? '').toLowerCase() === 'true';
  }

  private mapNubanStatusToTier1AccountStatus(nubanStatus: string | null | undefined): Tier1AccountStatus {
    const normalized = (nubanStatus ?? '').toLowerCase().trim();

    // Provider docs commonly return "Active" when wallet provisioning is successful.
    if (normalized === 'active') return 'COMPLETED';
    if (normalized === 'pending') return 'PENDING';

    // Unknown statuses are treated as failure for now to prevent stuck accounts.
    return 'FAILED';
  }

  /**
   * Provider calls this when the account (nuban) is created.
   * We must:
   *  - Map payload to Customer using `phoneNumber + email`
   *  - Idempotently update tier1 account fields
   *  - Drive tier1FaceStatus from callback outcome (COMPLETED on success, FAILED on failure)
   *  - Create wallet record only on successful callback
   *
   * Returns `{ received: true }` to avoid leaking existence.
   */
  async handleAccountCreationCallback(raw: any): Promise<{ received: true }> {
    // Accept provider payloads with extra fields; only depend on the documented subset.
    const providerCustomerId = raw?.data?.customerId?.trim();
    const email = raw?.data?.email?.trim().toLowerCase();
    const phoneNumber = raw?.data?.phoneNumber?.trim();
    const nuban = raw?.data?.nuban?.trim();
    const nubanName = raw?.data?.nubanName?.trim();
    const rawNubanStatus = raw?.data?.nubanStatus;

    // Quick sanity-check log to aid sandbox/debug diagnostics.
    this.logger.log(
      `Account creation callback received: providerCustomerId=${this.mask(providerCustomerId)} email=${this.mask(email)} phone=${this.mask(phoneNumber)} nuban=${this.mask(nuban)} nubanStatus=${rawNubanStatus ?? 'n/a'}`,
    );

    if (!phoneNumber || !nuban || !nubanName) {
      // Callback payload is malformed; we still avoid throwing to provider systems if possible.
      this.logger.warn(`Account creation callback: missing required fields (phone/nuban/nubanName).`);
      return { received: true };
    }

    const mappedStatus = this.mapNubanStatusToTier1AccountStatus(rawNubanStatus);
    const treatPendingAsCompleted = mappedStatus === 'PENDING' && this.shouldAcceptPendingInDev();
    const tier1AccountStatus: Tier1AccountStatus = treatPendingAsCompleted ? 'COMPLETED' : mappedStatus;
    if (treatPendingAsCompleted) {
      this.logger.warn(
        `Account creation callback (DEV POLICY): pending status accepted as COMPLETED for nuban=${nuban}. Disable with ALAT_DEV_ACCEPT_PENDING_CALLBACK=false`,
      );
    }
    const now = new Date();

    // Prefer phone + email; if email is empty, fall back to a unique phone-only match.
    let customer: Awaited<ReturnType<typeof this.databaseService.customer.findFirst>> = null;
    if (email) {
      this.logger.log(
        `Account creation callback: matching strategy=phone+email phone=${this.mask(phoneNumber)} email=${this.mask(email)}`,
      );
      customer = await this.databaseService.customer.findFirst({
        where: {
          mobileNumber: phoneNumber,
          emailAddress: { equals: email, mode: 'insensitive' },
        },
      });
      if (!customer) {
        this.logger.warn(
          `Account creation callback: no local customer found for phone=${this.mask(phoneNumber)}, email=${this.mask(email)}`,
        );
        return { received: true };
      }
    } else {
      this.logger.log(
        `Account creation callback: matching strategy=phone-only phone=${this.mask(phoneNumber)} (email empty)`,
      );
      const phoneMatches = await this.databaseService.customer.findMany({
        where: { mobileNumber: phoneNumber },
        take: 2,
      });
      if (phoneMatches.length === 0) {
        this.logger.warn(
          `Account creation callback: no local customer found for phone=${this.mask(phoneNumber)} (phone-only)`,
        );
        return { received: true };
      }
      if (phoneMatches.length > 1) {
        this.logger.warn(
          `Account creation callback: ambiguous phone-only match for phone=${this.mask(phoneNumber)} (matches=${phoneMatches.length})`,
        );
        return { received: true };
      }
      customer = phoneMatches[0];
    }

    let shouldSetProviderCustomerId = false;
    if (providerCustomerId) {
      const existingCustomerWithProviderId = await this.databaseService.customer.findFirst({
        where: {
          providerCustomerId,
          id: { not: customer.id },
        },
        select: { id: true },
      });

      if (existingCustomerWithProviderId) {
        this.logger.warn(
          `Account creation callback: providerCustomerId=${this.mask(providerCustomerId)} already belongs to customer=${existingCustomerWithProviderId.id}. Skipping update for customer=${customer.id}.`,
        );
      } else {
        shouldSetProviderCustomerId = true;
        this.logger.log(
          `Account creation callback: linking providerCustomerId=${this.mask(providerCustomerId)} to customer=${customer.id}`,
        );
      }
    }

    const previousAccountStatus = customer.tier1AccountStatus;

    // Update tier1 account fields idempotently.
    await this.databaseService.customer.update({
      where: { id: customer.id },
      data: {
        providerCustomerId: shouldSetProviderCustomerId ? providerCustomerId : customer.providerCustomerId,
        tier1AccountStatus,
        tier1FaceStatus: tier1AccountStatus === 'COMPLETED' ? Tier1FaceStatus.COMPLETED : Tier1FaceStatus.FAILED,
        tier1Nuban: nuban,
        tier1NubanName: nubanName,
        tier1AccountCompletedAt: tier1AccountStatus === 'COMPLETED' ? now : null,
        tier1CompletedAt: tier1AccountStatus === 'COMPLETED' ? now : null,
        ...(tier1AccountStatus === 'FAILED'
          ? { tier1PendingBvn: null, tier1BvnHash: null }
          : {}),
      },
    });
    this.logger.log(
      `Account creation callback processed: customer=${customer.id} tier1AccountStatus=${tier1AccountStatus} nuban=${this.mask(nuban)}`,
    );
    await this.customerKycService.bustKycViewCache(customer.userId, nuban);

    if (tier1AccountStatus === 'FAILED' && previousAccountStatus !== 'FAILED') {
      if (customer.tier === KycTier.Tier_2 || customer.tier === KycTier.Tier_3) {
        this.logger.error(
          `Account creation callback FAILED for higher-tier customer=${customer.id} tier=${customer.tier}; clearing BVN pending fields only (NIN/address retained)`,
        );
      }
      this.mixpanel.track(customer.userId, MixpanelEvent.KycFailed, {
        tier: 1,
        reason: 'account_creation_failed',
      });
      this.notifyComplianceOfKycFailure({
        userId: customer.userId,
        customerId: customer.id,
        currentTier: customer.tier,
        maskedNuban: nuban ? this.mask(nuban) : null,
        correlationId: customer.tier1CorrelationId,
        trackingId: customer.tier1TrackingId,
        providerMessage: rawNubanStatus != null ? String(rawNubanStatus) : null,
      });
    }

    // Create/update wallet only when account provisioning succeeded.
    if (tier1AccountStatus !== 'COMPLETED') return { received: true };

    await this.databaseService.bvnVerification.upsert({
      where: { customerId: customer.id },
      create: { customerId: customer.id },
      update: {},
    });

    // Combined KYC lands on Tier_3 before NUBAN arrives; allow Tier_1/2/3 wallet provisioning.
    // Do not overwrite customer.tier / tier3UpgradeStatus here.
    const walletEligibleTiers = new Set<string>([KycTier.Tier_1, KycTier.Tier_2, KycTier.Tier_3]);
    if (!walletEligibleTiers.has(customer.tier)) {
      this.logger.warn(
        `Account creation callback: customer tier is not wallet-eligible (customer=${customer.id}, tier=${customer.tier}). Skipping wallet creation.`,
      );
      return { received: true };
    }

    // Idempotently upsert by (customerId + virtualAccountNumber).
    // We don't have providerWalletId yet because the callback doesn't include it.
    const existingWallet = await this.databaseService.wallet.findFirst({
      where: { customerId: customer.id, virtualAccountNumber: nuban },
    });

    if (existingWallet) {
      // Update local wallet fields with callback-provided data.
      await this.databaseService.wallet.update({
        where: { id: existingWallet.id },
        data: {
          name: nubanName,
          mobNum: phoneNumber,
          virtualAccountNumber: nuban,
          // Bank code/name not present in callback docs; keep as-is (usually null).
          virtualBankCode: existingWallet.virtualBankCode,
          virtualBankName: existingWallet.virtualBankName,
          isDefault: existingWallet.isDefault ?? true,
        },
      });
      this.logger.log(
        `Account creation callback wallet updated: customer=${customer.id} wallet=${existingWallet.id} nuban=${this.mask(nuban)}`,
      );
      return { received: true };
    }

    await this.databaseService.wallet.create({
      data: {
        customerId: customer.id,
        currencyId: DEFAULT_CURRENCY_ID,
        availableBalance: 0,
        ledgerBalance: 0,
        isInternal: false,
        isDefault: true,
        name: nubanName,
        mobNum: phoneNumber,
        virtualAccountNumber: nuban,
        // Callback docs do not include bankCode/bankName; wallet fields remain optional.
      },
    });
    this.logger.log(`Account creation callback wallet created: customer=${customer.id} nuban=${this.mask(nuban)}`);
    this.mixpanel.track(customer.userId, MixpanelEvent.WalletCreated, { currency: 'NGN' });
    this.mixpanel.identify(customer.userId, { has_wallet: true });

    return { received: true };
  }

  /**
   * Provider account-upgrade / address-verification webhook (Tier 3).
   * Always acknowledges with `{ received: true }` and persists every payload.
   */
  async handleAccountUpgradeCallback(raw: unknown): Promise<{ received: true }> {
    const fields = extractAccountUpgradeCallbackFields(raw);
    const outcome = classifyAccountUpgradeOutcome(fields.title, fields.message);

    const webhookEvent = await this.databaseService.providerWebhookEvent.create({
      data: {
        event: 'account-upgrade',
        paymentReference: fields.nuban ? `upgrade-${fields.nuban}` : undefined,
        payload: (raw ?? {}) as object,
        processingStatus: WebhookProcessingStatus.PENDING,
      },
    });

    this.logger.log(
      `Account upgrade callback entry: eventId=${webhookEvent.id} nuban=${this.mask(fields.nuban)} email=${this.mask(fields.email)} requestType=${fields.requestType ?? 'n/a'} outcome=${outcome} title=${fields.title ?? 'n/a'}`,
    );

    try {
      if (!fields.nuban) {
        await this.finalizeWebhookEvent(webhookEvent.id, WebhookProcessingStatus.FAILED, 'Missing data.nuban');
        return { received: true };
      }

      const customerId = await this.resolveCustomerIdByNuban(fields.nuban);
      if (!customerId) {
        await this.finalizeWebhookEvent(
          webhookEvent.id,
          WebhookProcessingStatus.FAILED,
          `No customer found for nuban=${this.mask(fields.nuban)}`,
        );
        return { received: true };
      }

      if (outcome === 'success') {
        await this.customerKycService.completeTier3FromProviderWebhook(customerId, {
          webhookEventId: webhookEvent.id,
          nuban: fields.nuban,
        });
        await this.finalizeWebhookEvent(webhookEvent.id, WebhookProcessingStatus.PROCESSED);
        return { received: true };
      }

      if (outcome === 'failure') {
        await this.customerKycService.markTier3AddressVerificationFailedFromProviderWebhook(customerId, {
          webhookEventId: webhookEvent.id,
          nuban: fields.nuban,
        });
        await this.finalizeWebhookEvent(webhookEvent.id, WebhookProcessingStatus.PROCESSED);
        return { received: true };
      }

      await this.finalizeWebhookEvent(
        webhookEvent.id,
        WebhookProcessingStatus.PROCESSED,
        `Unknown outcome title/message; no KYC mutation. title=${fields.title ?? 'n/a'}`,
      );
      this.logger.warn(
        `Account upgrade callback unknown outcome eventId=${webhookEvent.id} customerId=${customerId} title=${fields.title ?? 'n/a'}`,
      );
      return { received: true };
    } catch (error: any) {
      const message = error?.message || 'Account upgrade callback processing failed';
      this.logger.error(`Account upgrade callback failed eventId=${webhookEvent.id}: ${message}`);
      await this.finalizeWebhookEvent(webhookEvent.id, WebhookProcessingStatus.FAILED, message);
      return { received: true };
    }
  }

  private async resolveCustomerIdByNuban(nuban: string): Promise<string | null> {
    const byTier1 = await this.databaseService.customer.findFirst({
      where: { tier1Nuban: nuban },
      select: { id: true },
    });
    if (byTier1?.id) return byTier1.id;

    const wallet = await this.databaseService.wallet.findFirst({
      where: { virtualAccountNumber: nuban },
      select: { customerId: true },
    });
    return wallet?.customerId ?? null;
  }

  private async finalizeWebhookEvent(
    eventId: string,
    processingStatus: WebhookProcessingStatus,
    errorMessage?: string,
  ): Promise<void> {
    await this.databaseService.providerWebhookEvent.update({
      where: { id: eventId },
      data: {
        processingStatus,
        errorMessage: errorMessage ?? null,
        processedAt: new Date(),
      },
    });
  }
}

