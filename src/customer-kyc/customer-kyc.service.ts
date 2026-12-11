import { Injectable, NotFoundException, BadRequestException, ConflictException, Logger, Inject, forwardRef } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { ProviderService } from '../provider/provider.service.js';
import { CreateCustomerDto } from './dto/create-customer.dto.js';
import { UpdateCustomerNameDto, UpdateCustomerContactsDto } from './dto/update-customer.dto.js';
import { GetAllCustomersQueryDto } from './dto/customer-query.dto.js';
import { KycTier } from '../users/dto/create-user-dto.js';
import { Tier1FaceStatus, Tier2UpgradeStatus, Tier3UpgradeStatus } from '../../generated/prisma/enums.js';
import { BvnCryptoService } from '../common/crypto/bvn-crypto.service.js';
import { resolvePartnershipAccountNumber } from '../common/utils/customer-account.util.js';
import { hasTier3Benefits } from '../common/utils/kyc-tier.util.js';
import type { AlatPartnerAccountKycStatusData } from '../provider/dto/provider-account-upgrade.dto.js';
import { AdminNotificationService } from '../admin/admin-notification.service.js';
import { MixpanelService } from '../analytics/mixpanel.service.js';
import { MixpanelEvent } from '../analytics/mixpanel.events.js';
import { kycTierNumber } from '../analytics/mixpanel.kyc.js';
import { EmailService } from '../users/email.service.js';
import { CacheService } from '../cache/cache.service.js';
import {
  describeCaughtProviderError,
  type KycFailureReason,
} from '../common/utils/kyc-failure-compliance-email.util.js';
import { ReferralQualificationService } from '../referrals/referral-qualification.service.js';
import { ProviderAccountStatusService } from '../common/provider-account-status/provider-account-status.service.js';

@Injectable()
export class CustomerKycService {
  private readonly logger = new Logger(CustomerKycService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly providerService: ProviderService,
    private readonly bvnCrypto: BvnCryptoService,
    private readonly adminNotificationService: AdminNotificationService,
    private readonly mixpanel: MixpanelService,
    private readonly emailService: EmailService,
    private readonly cacheService: CacheService,
    @Inject(forwardRef(() => ReferralQualificationService))
    private readonly referralQualificationService: ReferralQualificationService,
    private readonly providerAccountStatusService: ProviderAccountStatusService,
  ) {}

  private triggerReferralQualification(userId: string) {
    void this.referralQualificationService.evaluateForReferredUser(userId);
  }

  /**
   * Safely parse a date string from provider responses
   * Returns null if the date is invalid or cannot be parsed
   * This prevents server crashes when provider returns invalid date strings
   */
  private safeParseDate(dateString: string | null | undefined): Date | null {
    if (!dateString || typeof dateString !== 'string' || dateString.trim() === '') {
      return null;
    }

    // Check for common invalid date strings from providers
    const lowerDateString = dateString.toLowerCase().trim();
    if (lowerDateString === 'invalid date' || lowerDateString === 'null' || lowerDateString === 'undefined') {
      this.logger.warn(`Invalid date string received from provider: "${dateString}"`);
      return null;
    }

    try {
      const date = new Date(dateString);

      // Check if the date is valid
      if (isNaN(date.getTime()) || date.toString() === 'Invalid Date') {
        this.logger.warn(`Failed to parse date string from provider: "${dateString}"`);
        return null;
      }

      return date;
    } catch (error) {
      this.logger.warn(`Error parsing date string from provider: "${dateString}"`, error);
      return null;
    }
  }

  /**
   * Legacy face callback handler (endpoint currently disabled).
   * Tier 1 face completion is now driven by account-creation callback status.
   * This method is retained for backward compatibility and non-breaking reuse if needed.
   */
  async handleFaceCallback(body: { success: boolean; c_id: string; id: string; id_type: 'bvn' | 'nin' }) {
    if (body.id_type !== 'bvn') {
      this.logger.debug(`Face callback: id_type=${body.id_type} not handled`);
      return { received: true };
    }

    const bvnHash = this.bvnCrypto.hash(body.id);
    const customer = await this.databaseService.customer.findFirst({
      where: {
        OR: [{ tier1BvnHash: bvnHash }, { tier1PendingBvn: body.id }],
      },
    });

    if (!customer) {
      this.logger.debug(`Face callback: no customer for id (bvn)=${body.id}`);
      return { received: true };
    }

    if (!body.success) {
      await this.databaseService.customer.update({
        where: { id: customer.id },
        data: {
          tier1FaceStatus: Tier1FaceStatus.FAILED,
          tier1PendingBvn: null,
          tier1BvnHash: null,
          tier1CompletedAt: null,
        },
      });
      this.logger.log(`Face callback: face failed for customer ${customer.id}`);
      this.mixpanel.track(customer.userId, MixpanelEvent.KycFailed, { tier: 1, reason: 'face_failed' });
      this.notifyComplianceOfKycFailure({
        userId: customer.userId,
        customerId: customer.id,
        currentTier: customer.tier,
        maskedNuban: customer.tier1Nuban ? this.maskAccountNumber(customer.tier1Nuban) : null,
        tier: 1,
        reason: 'face_failed',
        correlationId: customer.tier1CorrelationId,
        trackingId: customer.tier1TrackingId,
      });
      return { received: true };
    }

    // Provider Tier1 is called in `startTier1` now. This callback only updates face status.
    await this.databaseService.customer.update({
      where: { id: customer.id },
      data: {
        tier1FaceStatus: Tier1FaceStatus.COMPLETED,
        tier1CompletedAt: new Date(),
      },
    });
    this.logger.log(`Face callback: Tier 1 face completed for customer ${customer.id}, c_id=${body.c_id}`);

    return { received: true };
  }

  /**
   * Register and call Tier 1 provider immediately (BVN + account-creation callback flow).
   * The frontend provides `correlationId` up-front so we can return provider feedback immediately.
   */
  async startTier1(
    userId: string,
    dto: { phoneNumber: string; email: string; bvn: string; correlationId: string },
  ): Promise<{
    success: true;
    correlationId: string;
    trackingId?: string | null;
    accountGenerationStatus?: string | null;
    providerTierCode?: number;
  }> {
    const user = await this.databaseService.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException("We couldn't find your account. Please create an account to proceed.");

    let customer = await this.databaseService.customer.findUnique({ where: { userId } });
    const phone = dto.phoneNumber?.trim() ?? '';
    const email = dto.email?.trim().toLowerCase() ?? '';
    const bvn = this.bvnCrypto.normalizeBvn(dto.bvn ?? '');
    const encryptedBvn = this.bvnCrypto.encrypt(bvn);
    const bvnHash = this.bvnCrypto.hash(bvn);
    const correlationId = dto.correlationId?.trim() ?? '';

    const excludeCurrent = customer ? { id: { not: customer.id } } : {};
    const existingByPhone = await this.databaseService.customer.findFirst({
      where: { mobileNumber: phone, ...excludeCurrent },
    });
    if (existingByPhone) {
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 1, reason: 'duplicate_identity' });
      this.notifyComplianceOfKycFailure({
        userId,
        customerId: customer?.id,
        currentTier: customer?.tier,
        tier: 1,
        reason: 'duplicate_identity',
        correlationId,
        extra: { duplicateOn: 'phone' },
      });
      throw new ConflictException(
        'This phone number is already linked to another account. Please use a different number or log in to the existing account.',
      );
    }
    const existingByEmail = await this.databaseService.customer.findFirst({
      where: { emailAddress: { equals: email, mode: 'insensitive' }, ...excludeCurrent },
    });
    if (existingByEmail) {
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 1, reason: 'duplicate_identity' });
      this.notifyComplianceOfKycFailure({
        userId,
        customerId: customer?.id,
        currentTier: customer?.tier,
        tier: 1,
        reason: 'duplicate_identity',
        correlationId,
        extra: { duplicateOn: 'email' },
      });
      throw new ConflictException(
        'This email address is already linked to another account. Please use a different email or log in to the existing account.',
      );
    }
    const existingByBvn = await this.databaseService.customer.findFirst({
      where: {
        OR: [{ tier1BvnHash: bvnHash }, { tier1PendingBvn: bvn }],
        ...excludeCurrent,
      },
    });
    if (existingByBvn) {
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 1, reason: 'duplicate_identity' });
      this.notifyComplianceOfKycFailure({
        userId,
        customerId: customer?.id,
        currentTier: customer?.tier,
        tier: 1,
        reason: 'duplicate_identity',
        correlationId,
        extra: { duplicateOn: 'bvn' },
      });
      throw new ConflictException(
        'This BVN is already linked to another Galafy account. Please check your details or contact support if you believe this is a mistake.',
      );
    }

    if (!customer) {
      await this.createCustomer(userId, {
        userId,
        firstName: user.firstName ?? undefined,
        lastName: user.lastName ?? undefined,
        emailAddress: email || user.email,
        mobileNumber: phone,
      });
      customer = await this.databaseService.customer.findUnique({ where: { userId } });
      if (!customer) throw new BadRequestException("We couldn't complete your account verification right now. Please try again.");
    }

    await this.databaseService.customer.update({
      where: { id: customer.id },
      data: {
        tier1PendingBvn: encryptedBvn,
        tier1BvnHash: bvnHash,
        mobileNumber: phone,
        emailAddress: email,
        tier1FaceStatus: Tier1FaceStatus.PENDING,
        tier1CompletedAt: null,
        tier1AccountStatus: 'PENDING',
        tier1AccountCompletedAt: null,
        tier1Nuban: null,
        tier1NubanName: null,
      },
    });

    try {
      const res = await this.providerService.tier1BvnWithoutOtpV2({
        phoneNumber: phone,
        email,
        bvn,
        correlationId,
      });

      const trackingId = res.data?.trackingId ?? null;
      const accountGenerationStatus = res.data?.accountGenerationStatus ?? null;

      // trackingId is not globally unique from the provider (e.g. sandbox); keep it in tier1TrackingId only.
      // Do not copy into providerCustomerId (@unique) — legacy /api/v1/customer flows are not used for ALAT Tier 1.
      await this.databaseService.customer.update({
        where: { id: customer.id },
        data: {
          tier1CorrelationId: correlationId,
          tier1TrackingId: trackingId,
          tier1FaceStatus: Tier1FaceStatus.PENDING,
          tier1CompletedAt: null,
          tier: KycTier.Tier_1,
          providerTierCode: 1,
          tier1PendingBvn: encryptedBvn,
          tier1BvnHash: bvnHash,
          // Wallet/account provisioning is async; callback sets COMPLETED/FAILED (BVN retained encrypted).
          tier1AccountStatus: 'PENDING',
          tier1AccountCompletedAt: null,
        },
      });

      this.logger.log(
        `Tier 1 started via startTier1 for customer ${customer.id}, correlationId=${correlationId}, trackingId=${trackingId}`,
      );
      this.triggerReferralQualification(userId);

      const fromTier = kycTierNumber(customer.tier);
      this.mixpanel.track(userId, MixpanelEvent.KycStarted, { tier: 1 });
      if (fromTier !== 1) {
        this.mixpanel.track(userId, MixpanelEvent.KycTierUpgraded, { from_tier: fromTier, to_tier: 1 });
      }
      this.mixpanel.identify(userId, { kyc_tier: 1 });

      await this.bustKycViewCache(userId);

      return {
        success: true,
        correlationId,
        trackingId,
        accountGenerationStatus,
        providerTierCode: 1,
      };
    } catch (err) {
      this.logger.warn(`Tier 1 provider call failed for customer ${customer.id}: ${err}`);
      await this.databaseService.customer.update({
        where: { id: customer.id },
        data: {
          tier: KycTier.Tier_0,
          providerTierCode: 0,
          tier1FaceStatus: Tier1FaceStatus.FAILED,
          tier1PendingBvn: null,
          tier1BvnHash: null,
          tier1CompletedAt: null,
          tier1AccountStatus: 'FAILED',
          tier1AccountCompletedAt: null,
          tier1Nuban: null,
          tier1NubanName: null,
        },
      });
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 1, reason: 'provider_error' });
      this.notifyComplianceOfKycFailure({
        userId,
        customerId: customer.id,
        currentTier: KycTier.Tier_0,
        tier: 1,
        reason: 'provider_error',
        error: err,
        correlationId,
      });
      await this.bustKycViewCache(userId);
      throw err;
    }
  }

  private maskAccountNumber(accountNumber: string): string {
    const s = accountNumber.trim();
    if (s.length <= 4) return '****';
    return `${'*'.repeat(Math.max(0, s.length - 4))}${s.slice(-4)}`;
  }

  /** Drop cached user-details / partner KYC snapshots after local tier or NUBAN changes. */
  async bustKycViewCache(userId: string | null | undefined, accountNumber?: string | null): Promise<void> {
    if (userId) {
      await this.cacheService.invalidateUserCache(userId);
    }
    const nuban = accountNumber?.trim();
    if (nuban) {
      await this.providerAccountStatusService.invalidateCachedStatus(nuban);
    }
  }

  private notifyComplianceOfKycFailure(params: {
    userId: string;
    customerId?: string | null;
    currentTier?: string | number | null;
    maskedNuban?: string | null;
    tier: 1 | 2 | 3;
    reason: KycFailureReason | string;
    error?: unknown;
    correlationId?: string | null;
    trackingId?: string | null;
    addressFields?: Record<string, string | undefined> | null;
    extra?: Record<string, string | number | boolean | null | undefined>;
  }): void {
    void this.sendKycFailureComplianceEmailSafe(params).catch((err) => {
      this.logger.warn(
        `KYC compliance email failed (user=${params.userId} reason=${params.reason}): ${(err as Error)?.message ?? err}`,
      );
    });
  }

  private async sendKycFailureComplianceEmailSafe(params: {
    userId: string;
    customerId?: string | null;
    currentTier?: string | number | null;
    maskedNuban?: string | null;
    tier: 1 | 2 | 3;
    reason: KycFailureReason | string;
    error?: unknown;
    correlationId?: string | null;
    trackingId?: string | null;
    addressFields?: Record<string, string | undefined> | null;
    extra?: Record<string, string | number | boolean | null | undefined>;
  }): Promise<void> {
    const user = await this.databaseService.user.findUnique({ where: { id: params.userId } });
    let customerId = params.customerId ?? null;
    let currentTier = params.currentTier ?? null;
    let maskedNuban = params.maskedNuban ?? null;
    let correlationId = params.correlationId ?? null;
    let trackingId = params.trackingId ?? null;

    if (!customerId || currentTier == null || !maskedNuban || (params.tier === 1 && (!correlationId || !trackingId))) {
      const customer = await this.databaseService.customer.findFirst({
        where: customerId ? { id: customerId } : { userId: params.userId },
        include: { wallets: { select: { virtualAccountNumber: true, isDefault: true } } },
      });
      if (customer) {
        customerId = customer.id;
        currentTier = currentTier ?? customer.tier;
        correlationId = correlationId ?? customer.tier1CorrelationId;
        trackingId = trackingId ?? customer.tier1TrackingId;
        if (!maskedNuban) {
          try {
            maskedNuban = this.maskAccountNumber(resolvePartnershipAccountNumber(customer));
          } catch {
            if (customer.tier1Nuban) {
              maskedNuban = this.maskAccountNumber(customer.tier1Nuban);
            }
          }
        }
      }
    }

    const fromError: { httpStatus?: number; message?: string } =
      params.error != null ? describeCaughtProviderError(params.error) : {};

    await this.emailService.sendKycFailureComplianceEmail({
      tier: params.tier,
      reason: params.reason,
      user: {
        id: params.userId,
        email: user?.email,
        username: user?.username,
        firstName: user?.firstName,
        lastName: user?.lastName,
        phone: user?.phone,
      },
      customerId,
      currentTier,
      maskedNuban,
      httpStatus: fromError.httpStatus,
      providerMessage: fromError.message,
      correlationId,
      trackingId,
      addressFields: params.addressFields,
      extra: params.extra,
    });
  }

  /**
   * Submit Tier 2 account upgrade (NIN + live face). Requires Tier 1 wallet account (COMPLETED).
   */
  /**
   * Combined Tier 1+2 partnership KYC (Tier_0 only).
   * Calls ALAT tier2-partnershipaccount-withoutOtp-v2 and lands on Tier_3 PENDING.
   * NUBAN still arrives via account-creation callback; Tier 3 COMPLETED via upgrade webhook.
   */
  async startCombinedTier(
    userId: string,
    dto: {
      bvn: string;
      nin: string;
      phoneNumber: string;
      emailAddress: string;
      residentialAddress: Record<string, string | undefined>;
      liveImageOfFace: string;
      correlationId: string;
    },
  ) {
    const user = await this.databaseService.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException("We couldn't find your account. Please create an account to proceed.");

    let customer = await this.databaseService.customer.findUnique({ where: { userId } });
    const phone = dto.phoneNumber?.trim() ?? '';
    const email = dto.emailAddress?.trim().toLowerCase() ?? '';
    const nin = dto.nin?.trim() ?? '';
    const liveImageOfFace = dto.liveImageOfFace?.trim() ?? '';
    const correlationId = dto.correlationId?.trim() ?? '';
    const residentialAddress = { ...dto.residentialAddress };
    const bvn = this.bvnCrypto.normalizeBvn(dto.bvn ?? '');
    const encryptedBvn = this.bvnCrypto.encrypt(bvn);
    const bvnHash = this.bvnCrypto.hash(bvn);

    if (!phone || !email || !nin || !liveImageOfFace || !correlationId) {
      throw new BadRequestException('Phone, email, NIN, live face image, and correlation ID are required.');
    }

    if (!customer) {
      await this.createCustomer(userId, {
        userId,
        firstName: user.firstName ?? undefined,
        lastName: user.lastName ?? undefined,
        emailAddress: email || user.email,
        mobileNumber: phone,
      });
      customer = await this.databaseService.customer.findUnique({ where: { userId } });
      if (!customer) {
        throw new BadRequestException("We couldn't complete your account verification right now. Please try again.");
      }
    }

    if (customer.tier !== KycTier.Tier_0) {
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 3, reason: 'not_eligible' });
      throw new BadRequestException(
        'Combined KYC is only available for new accounts that have not started verification yet.',
      );
    }

    const excludeCurrent = { id: { not: customer.id } };
    const existingByPhone = await this.databaseService.customer.findFirst({
      where: { mobileNumber: phone, ...excludeCurrent },
    });
    if (existingByPhone) {
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 3, reason: 'duplicate_identity' });
      this.notifyComplianceOfKycFailure({
        userId,
        customerId: customer.id,
        currentTier: customer.tier,
        tier: 3,
        reason: 'duplicate_identity',
        correlationId,
        extra: { duplicateOn: 'phone' },
      });
      throw new ConflictException(
        'This phone number is already linked to another account. Please use a different number or log in to the existing account.',
      );
    }
    const existingByEmail = await this.databaseService.customer.findFirst({
      where: { emailAddress: { equals: email, mode: 'insensitive' }, ...excludeCurrent },
    });
    if (existingByEmail) {
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 3, reason: 'duplicate_identity' });
      this.notifyComplianceOfKycFailure({
        userId,
        customerId: customer.id,
        currentTier: customer.tier,
        tier: 3,
        reason: 'duplicate_identity',
        correlationId,
        extra: { duplicateOn: 'email' },
      });
      throw new ConflictException(
        'This email address is already linked to another account. Please use a different email or log in to the existing account.',
      );
    }
    const existingByBvn = await this.databaseService.customer.findFirst({
      where: {
        OR: [{ tier1BvnHash: bvnHash }, { tier1PendingBvn: bvn }],
        ...excludeCurrent,
      },
    });
    if (existingByBvn) {
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 3, reason: 'duplicate_identity' });
      this.notifyComplianceOfKycFailure({
        userId,
        customerId: customer.id,
        currentTier: customer.tier,
        tier: 3,
        reason: 'duplicate_identity',
        correlationId,
        extra: { duplicateOn: 'bvn' },
      });
      throw new ConflictException(
        'This BVN is already linked to another Galafy account. Please check your details or contact support if you believe this is a mistake.',
      );
    }

    await this.databaseService.customer.update({
      where: { id: customer.id },
      data: {
        tier1PendingBvn: encryptedBvn,
        tier1BvnHash: bvnHash,
        mobileNumber: phone,
        emailAddress: email,
        tier1FaceStatus: Tier1FaceStatus.PENDING,
        tier1CompletedAt: null,
        tier1AccountStatus: 'PENDING',
        tier1AccountCompletedAt: null,
        tier1Nuban: null,
        tier1NubanName: null,
      },
    });

    try {
      const res = await this.providerService.tier2PartnershipAccountWithoutOtpV2({
        bvn,
        nin,
        phoneNumber: phone,
        emailAddress: email,
        residentialAddress,
        liveImageOfFace,
        correlationId,
      });

      const trackingId = res.data?.trackingId ?? null;
      const accountGenerationStatus = res.data?.accountGenerationStatus ?? null;
      const addressVerificationStatus = res.data?.addressVerificationStatus ?? 'PENDING';

      await this.databaseService.customer.update({
        where: { id: customer.id },
        data: {
          tier: KycTier.Tier_3,
          providerTierCode: 3,
          tier3UpgradeStatus: Tier3UpgradeStatus.PENDING,
          tier2UpgradeStatus: Tier2UpgradeStatus.COMPLETED,
          tier2AddressVerificationStatus: addressVerificationStatus,
          tier1CorrelationId: correlationId,
          tier1TrackingId: trackingId,
          tier1FaceStatus: Tier1FaceStatus.PENDING,
          tier1AccountStatus: 'PENDING',
          tier1AccountCompletedAt: null,
          tier1CompletedAt: null,
          tier1PendingBvn: encryptedBvn,
          tier1BvnHash: bvnHash,
          mobileNumber: phone,
          emailAddress: email,
        },
      });

      await this.databaseService.bvnVerification.upsert({
        where: { customerId: customer.id },
        create: { customerId: customer.id },
        update: {},
      });

      await this.databaseService.ninVerification.upsert({
        where: { customerId: customer.id },
        create: { customerId: customer.id },
        update: {},
      });

      await this.databaseService.addressVerification.upsert({
        where: { customerId: customer.id },
        create: {
          customerId: customer.id,
          verified: false,
          residentialAddressJson: residentialAddress as object,
          providerStatus: addressVerificationStatus,
        },
        update: {
          verified: false,
          residentialAddressJson: residentialAddress as object,
          providerStatus: addressVerificationStatus,
        },
      });

      this.logger.log(
        `Combined KYC started customerId=${customer.id} correlationId=${correlationId} trackingId=${trackingId} tier=Tier_3 pending`,
      );

      this.mixpanel.track(userId, MixpanelEvent.KycStarted, { tier: 3 });
      this.mixpanel.track(userId, MixpanelEvent.KycTierUpgraded, { from_tier: 0, to_tier: 3 });
      this.mixpanel.identify(userId, { kyc_tier: 3 });

      await this.bustKycViewCache(userId);

      void this.adminNotificationService.notifyTierUpgrade({
        customerId: customer.id,
        userId,
        tier: 'Tier 3',
        status: 'PENDING',
        email: user.email ?? email,
      });

      return {
        success: true as const,
        correlationId,
        trackingId,
        accountGenerationStatus,
        addressVerificationStatus,
        tier: KycTier.Tier_3,
        tier3UpgradeStatus: Tier3UpgradeStatus.PENDING,
      };
    } catch (err) {
      this.logger.warn(`Combined KYC provider call failed for customer ${customer.id}: ${err}`);
      await this.databaseService.customer.update({
        where: { id: customer.id },
        data: {
          tier: KycTier.Tier_0,
          providerTierCode: 0,
          tier1FaceStatus: Tier1FaceStatus.FAILED,
          tier1PendingBvn: null,
          tier1BvnHash: null,
          tier1CompletedAt: null,
          tier1AccountStatus: 'FAILED',
          tier1AccountCompletedAt: null,
          tier1Nuban: null,
          tier1NubanName: null,
          tier1CorrelationId: null,
          tier1TrackingId: null,
          tier2UpgradeStatus: null,
          tier3UpgradeStatus: null,
          tier2AddressVerificationStatus: null,
        },
      });
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 3, reason: 'provider_error' });
      this.notifyComplianceOfKycFailure({
        userId,
        customerId: customer.id,
        currentTier: KycTier.Tier_0,
        tier: 3,
        reason: 'provider_error',
        error: err,
        correlationId,
        addressFields: residentialAddress,
      });
      await this.bustKycViewCache(userId);
      throw err;
    }
  }

  async startTier2(userId: string, dto: { nin: string; bvn?: string; liveImageOfFace: string }) {
    const customer = await this.databaseService.customer.findUnique({
      where: { userId },
      include: {
        user: true,
        wallets: { select: { virtualAccountNumber: true, isDefault: true } },
      },
    });
    if (!customer) throw new NotFoundException("We couldn't find your account. Please complete Tier 1 first.");
    if (customer.tier !== KycTier.Tier_1) {
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 2, reason: 'not_eligible' });
      throw new BadRequestException('Complete Tier 1 verification before upgrading to Tier 2.');
    }

    if (customer.tier1AccountStatus !== 'COMPLETED') {
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 2, reason: 'not_eligible' });
      throw new BadRequestException(
        'Your Tier 1 verification is still being completed. Please wait until your wallet is activated before upgrading to Tier 2.',
      );
    }

    let hasBvn = await this.databaseService.bvnVerification.findUnique({ where: { customerId: customer.id } });
    if (!hasBvn) {
      await this.databaseService.bvnVerification.upsert({
        where: { customerId: customer.id },
        create: { customerId: customer.id },
        update: {},
      });
      hasBvn = await this.databaseService.bvnVerification.findUnique({ where: { customerId: customer.id } });
    }
    if (!hasBvn) {
      throw new BadRequestException('Complete your BVN verification before upgrading to Tier 2.');
    }

    const accountNumber = resolvePartnershipAccountNumber(customer);
    const maskedAcct = this.maskAccountNumber(accountNumber);

    let bvn: string | undefined;
    if (dto.bvn?.trim()) {
      bvn = this.bvnCrypto.normalizeBvn(dto.bvn);
    } else if (customer.tier1PendingBvn) {
      const decrypted = this.bvnCrypto.decrypt(customer.tier1PendingBvn);
      if (decrypted) bvn = decrypted;
    }

    this.logger.log(
      `Tier 2 upgrade start customerId=${customer.id} accountNumber=${maskedAcct} nin=present bvnIncluded=${!!bvn}`,
    );

    await this.databaseService.customer.update({
      where: { id: customer.id },
      data: { tier2UpgradeStatus: Tier2UpgradeStatus.PENDING },
    });

    try {
      await this.providerService.partnerAccountUpgradeTier2({
        accountNumber,
        nin: dto.nin,
        liveImageOfFace: dto.liveImageOfFace,
        ...(bvn ? { bvn } : {}),
      });
    } catch (err) {
      // Only clear if this request still owns the in-flight upgrade. A concurrent
      // success may already have set Tier_2 + COMPLETED; do not wipe that.
      await this.databaseService.customer.updateMany({
        where: {
          id: customer.id,
          tier: KycTier.Tier_1,
          tier2UpgradeStatus: Tier2UpgradeStatus.PENDING,
        },
        data: { tier2UpgradeStatus: null },
      });
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 2, reason: 'provider_error' });
      this.notifyComplianceOfKycFailure({
        userId,
        customerId: customer.id,
        currentTier: customer.tier,
        maskedNuban: maskedAcct,
        tier: 2,
        reason: 'provider_error',
        error: err,
      });
      throw err;
    }

    const tier2CustomerUpdate: {
      tier: KycTier;
      providerTierCode: number;
      tier2UpgradeStatus: Tier2UpgradeStatus;
      tier1PendingBvn?: string;
      tier1BvnHash?: string;
    } = {
      tier: KycTier.Tier_2,
      providerTierCode: 2,
      tier2UpgradeStatus: Tier2UpgradeStatus.COMPLETED,
    };
    if (bvn && customer.tier1PendingBvn && this.bvnCrypto.isLegacyPlaintext(customer.tier1PendingBvn)) {
      tier2CustomerUpdate.tier1PendingBvn = this.bvnCrypto.encrypt(bvn);
      tier2CustomerUpdate.tier1BvnHash = this.bvnCrypto.hash(bvn);
    }

    await this.databaseService.customer.update({
      where: { id: customer.id },
      data: tier2CustomerUpdate,
    });
    this.triggerReferralQualification(userId);

    await this.databaseService.ninVerification.upsert({
      where: { customerId: customer.id },
      create: { customerId: customer.id },
      update: {},
    });

    let addressVerificationStatus: string | undefined;
    try {
      const kycStatus = await this.providerService.getPartnerAccountKycStatus(accountNumber);
      addressVerificationStatus = kycStatus.data?.addressVerificationStatus;
      if (addressVerificationStatus) {
        await this.databaseService.customer.update({
          where: { id: customer.id },
          data: { tier2AddressVerificationStatus: addressVerificationStatus },
        });
      }
    } catch (err) {
      this.logger.warn(
        `Tier 2 upgrade: could not fetch partner KYC status for ${maskedAcct}: ${(err as Error).message}`,
      );
    }

    this.logger.log(`Tier 2 upgrade authorized customerId=${customer.id} accountNumber=${maskedAcct}`);

    this.mixpanel.track(userId, MixpanelEvent.KycStarted, { tier: 2 });
    this.mixpanel.track(userId, MixpanelEvent.KycTierUpgraded, { from_tier: 1, to_tier: 2 });
    this.mixpanel.identify(userId, { kyc_tier: 2 });

    await this.bustKycViewCache(userId, accountNumber);

    return {
      tier: KycTier.Tier_2,
      tier2UpgradeStatus: Tier2UpgradeStatus.COMPLETED,
      message: 'Tier 2 upgrade completed successfully.',
      addressVerificationStatus,
    };
  }

  /**
   * Submit Tier 3 account upgrade (address). Sets tier Tier_3 + tier3UpgradeStatus PENDING until admin approves.
   */
  async startTier3(
    userId: string,
    dto: { residentialAddress: Record<string, string | undefined> },
  ) {
    const customer = await this.databaseService.customer.findUnique({
      where: { userId },
      include: { wallets: { select: { virtualAccountNumber: true, isDefault: true } } },
    });
    if (!customer) throw new NotFoundException("We couldn't find your account. Please try again.");

    if (customer.tier !== KycTier.Tier_2) {
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 3, reason: 'not_eligible' });
      throw new BadRequestException('Complete Tier 2 verification before applying for Tier 3.');
    }
    if (customer.tier3UpgradeStatus === Tier3UpgradeStatus.PENDING) {
      throw new ConflictException(
        "Your Tier 3 verification is already in progress. We'll notify you once your address verification is complete.",
      );
    }
    if (customer.tier3UpgradeStatus === Tier3UpgradeStatus.COMPLETED) {
      throw new ConflictException('Your account is already verified for Tier 3.');
    }
    if (customer.tier1AccountStatus !== 'COMPLETED') {
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 3, reason: 'not_eligible' });
      throw new BadRequestException('Complete Tier 1 verification before upgrading to Tier 3.');
    }

    const accountNumber = resolvePartnershipAccountNumber(customer);
    const maskedAcct = this.maskAccountNumber(accountNumber);
    const residentialAddress = { ...dto.residentialAddress };

    try {
      await this.providerService.partnerAccountUpgradeTier3({
        accountNumber,
        residentialAddress,
      });
    } catch (err) {
      this.mixpanel.track(userId, MixpanelEvent.KycFailed, { tier: 3, reason: 'provider_error' });
      this.notifyComplianceOfKycFailure({
        userId,
        customerId: customer.id,
        currentTier: customer.tier,
        maskedNuban: maskedAcct,
        tier: 3,
        reason: 'provider_error',
        error: err,
        addressFields: residentialAddress,
      });
      throw err;
    }

    let providerAddressStatus: string | undefined;
    try {
      const kycStatus = await this.providerService.getPartnerAccountKycStatus(accountNumber);
      providerAddressStatus = kycStatus.data?.addressVerificationStatus;
    } catch (err) {
      this.logger.warn(
        `Tier 3 upgrade: could not fetch partner KYC status for ${maskedAcct}: ${(err as Error).message}`,
      );
    }

    await this.databaseService.customer.update({
      where: { id: customer.id },
      data: {
        tier: KycTier.Tier_3,
        providerTierCode: 3,
        tier3UpgradeStatus: Tier3UpgradeStatus.PENDING,
        tier2AddressVerificationStatus: providerAddressStatus ?? 'PENDING',
      },
    });

    await this.databaseService.addressVerification.upsert({
      where: { customerId: customer.id },
      create: {
        customerId: customer.id,
        verified: false,
        residentialAddressJson: residentialAddress as object,
        providerStatus: providerAddressStatus ?? 'PENDING',
      },
      update: {
        verified: false,
        residentialAddressJson: residentialAddress as object,
        providerStatus: providerAddressStatus ?? 'PENDING',
      },
    });

    this.logger.log(
      `Tier 3 upgrade submitted userId=${userId} accountNumber=${maskedAcct} tier3UpgradeStatus=PENDING`,
    );

    this.mixpanel.track(userId, MixpanelEvent.KycStarted, { tier: 3 });
    this.mixpanel.track(userId, MixpanelEvent.KycTierUpgraded, { from_tier: 2, to_tier: 3 });
    this.mixpanel.identify(userId, { kyc_tier: 3 });

    await this.bustKycViewCache(userId, accountNumber);

    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    void this.adminNotificationService.notifyTierUpgrade({
      customerId: customer.id,
      userId,
      tier: 'Tier 3',
      status: 'PENDING',
      email: user?.email,
    });

    return {
      tier: KycTier.Tier_3,
      tier3UpgradeStatus: Tier3UpgradeStatus.PENDING,
      message: 'Tier 3 upgrade submitted. Address verification is pending.',
    };
  }

  /**
   * Fetch partner account KYC status from ALAT account-upgrade API (masked logging).
   */
  async fetchPartnerAccountKycStatus(customerId: string): Promise<AlatPartnerAccountKycStatusData | null> {
    const customer = await this.databaseService.customer.findUnique({
      where: { id: customerId },
      include: { wallets: { select: { virtualAccountNumber: true, isDefault: true } } },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    let accountNumber: string;
    try {
      accountNumber = resolvePartnershipAccountNumber(customer);
    } catch {
      return null;
    }

    const res = await this.providerService.getPartnerAccountKycStatus(accountNumber);
    return res.data ?? null;
  }

  /**
   * Get dropdown reference data (countries, states, LGAs, cities, etc.) for Tier 2 address.
   */
  async getDropdownReference() {
    return this.providerService.getDropDownList();
  }

  /** Get countries from KYC dropdown (cached). */
  async getReferenceCountries() {
    return this.providerService.getKycCountries();
  }

  /** Get states from KYC dropdown, mostly Nigeria (cached). */
  async getReferenceStates() {
    return this.providerService.getKycStates();
  }

  /** Get LGAs by state (stateId from stateList). */
  async getReferenceLgaByState(stateId: number) {
    return this.providerService.getKycLgaByState(stateId);
  }

  /** Get cities by state (stateId from stateList). */
  async getReferenceCityByState(stateId: number) {
    return this.providerService.getKycCityByState(stateId);
  }

  /**
   * Get partnership account details (optional phoneNumber; defaults to current user's phone).
   */
  async getAccountDetails(userId: string): Promise<{
    accountNumber: string | null;
    accountName: string | null;
    accountTier: string | null;
    accountStatus: string | null;
    restrictionStatus: string | null;
  } | null> {
    const customerId = await this.getCustomerIdByUserId(userId);
    const data = await this.fetchPartnerAccountKycStatus(customerId);
    if (!data) {
      return null;
    }
    return {
      accountNumber: data.accountNumber?.trim() || null,
      accountName: data.accountName?.trim() || null,
      accountTier: data.accountTier?.trim() || null,
      accountStatus: data.accountStatus?.trim() || null,
      restrictionStatus: data.restrictionStatus?.trim() || null,
    };
  }

  /**
   * Create a new customer (Tier 0) - both in our DB and with provider
   */
  async createCustomer(userId: string, createCustomerDto: CreateCustomerDto) {
    // Verify user exists
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Check if customer already exists for this user
    const existingCustomer = await this.databaseService.customer.findUnique({
      where: { userId },
    });

    if (existingCustomer) {
      throw new ConflictException('Customer already exists for this user');
    }

    // Create customer in our DB only (Tier 0). ALAT Tier 1 stores session id in tier1TrackingId; providerCustomerId stays null.
    const customer = await this.databaseService.customer.create({
      data: {
        userId,
        providerCustomerId: null,
        firstName: createCustomerDto.firstName ?? null,
        lastName: createCustomerDto.lastName ?? null,
        middleName: createCustomerDto.middleName,
        dob: createCustomerDto.dob ? new Date(createCustomerDto.dob) : null,
        city: createCustomerDto.city,
        address: createCustomerDto.address,
        mobileNumber: createCustomerDto.mobileNumber || user.phone,
        emailAddress: createCustomerDto.emailAddress || user.email,
        tier: createCustomerDto.tier || KycTier.Tier_0,
        providerTierCode: 0,
      },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
      },
    });

    return customer;
  }

  /**
   * Get customer by ID
   */
  async getCustomerById(customerId: string) {
    const customer = await this.databaseService.customer.findUnique({
      where: { id: customerId },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
        ninVerification: true,
        bvnVerification: true,
        addressVerification: true,
        wallets: true,
      },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    return customer;
  }

  /**
   * Get customer by user ID
   */
  async getCustomerByUserId(userId: string) {
    const customer = await this.databaseService.customer.findUnique({
      where: { userId },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
        ninVerification: true,
        bvnVerification: true,
        addressVerification: true,
        wallets: true,
      },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found for this user');
    }

    return customer;
  }

  /**
   * Helper method to get customer by userId and return customerId
   * Throws NotFoundException if customer doesn't exist
   */
  private async getCustomerIdByUserId(userId: string): Promise<string> {
    const customer = await this.databaseService.customer.findUnique({
      where: { userId },
      select: { id: true },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found for this user. Please create a customer profile first.');
    }

    return customer.id;
  }

  /**
   * Get all customers with optional filters
   */
  async getAllCustomers(query: GetAllCustomersQueryDto) {
    const where: any = {};
    if (query.tier) {
      where.tier = query.tier;
    }

    const customers = await this.databaseService.customer.findMany({
      where,
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
        ninVerification: true,
        bvnVerification: true,
        addressVerification: true,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    return customers;
  }

  /**
   * Update customer name by userId
   */
  async updateCustomerNameByUserId(userId: string, updateDto: UpdateCustomerNameDto) {
    const customerId = await this.getCustomerIdByUserId(userId);
    return this.updateCustomerName(customerId, updateDto);
  }

  /**
   * Update customer name
   */
  async updateCustomerName(customerId: string, updateDto: UpdateCustomerNameDto) {
    const customer = await this.databaseService.customer.findUnique({
      where: { id: customerId },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    const updateData: any = {};
    if (updateDto.firstName !== undefined) {
      updateData.firstName = updateDto.firstName;
    }
    if (updateDto.lastName !== undefined) {
      updateData.lastName = updateDto.lastName;
    }
    if (updateDto.middleName !== undefined) {
      updateData.middleName = updateDto.middleName;
    }
    if (updateDto.dob !== undefined) {
      updateData.dob = updateDto.dob ? new Date(updateDto.dob) : null;
    }

    const updatedCustomer = await this.databaseService.customer.update({
      where: { id: customerId },
      data: updateData,
    });

    return updatedCustomer;
  }

  /**
   * Update customer contacts
   */
  async updateCustomerContacts(customerId: string, updateDto: UpdateCustomerContactsDto) {
    const customer = await this.databaseService.customer.findUnique({
      where: { id: customerId },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    const updatedCustomer = await this.databaseService.customer.update({
      where: { id: customerId },
      data: {
        mobileNumber: updateDto.mobileNumber,
        emailAddress: updateDto.emailAddress,
      },
    });

    return updatedCustomer;
  }

  /**
   * Get customer KYC status by userId
   */
  async getCustomerKycStatusByUserId(
    userId: string,
    options?: { includePartnerAccountStatus?: boolean },
  ) {
    const customerId = await this.getCustomerIdByUserId(userId);
    return this.getCustomerKycStatus(customerId, options);
  }

  /**
   * Get customer KYC status (local DB; optional partner account KYC from account-upgrade API).
   */
  async getCustomerKycStatus(
    customerId: string,
    options?: { includePartnerAccountStatus?: boolean },
  ) {
    const customer = await this.databaseService.customer.findUnique({
      where: { id: customerId },
      include: {
        ninVerification: true,
        bvnVerification: true,
        addressVerification: true,
        user: { select: { phone: true } },
        wallets: { select: { virtualAccountNumber: true, isDefault: true } },
      },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    const base = {
      customerId: customer.id,
      tier: customer.tier,
      providerTierCode: customer.providerTierCode,
      tier1FaceStatus: customer.tier1FaceStatus,
      tier1AccountStatus: customer.tier1AccountStatus,
      tier1Nuban: customer.tier1Nuban,
      tier1NubanName: customer.tier1NubanName,
      tier2TrackingId: customer.tier2TrackingId,
      tier2AddressVerificationStatus: customer.tier2AddressVerificationStatus,
      tier2UpgradeStatus: customer.tier2UpgradeStatus,
      tier3UpgradeStatus: customer.tier3UpgradeStatus,
      hasTier3Benefits: hasTier3Benefits(customer),
      hasNin: !!customer.ninVerification,
      hasBvn: !!customer.bvnVerification,
      hasAddressVerification: !!customer.addressVerification,
    };

    if (!options?.includePartnerAccountStatus) {
      return base;
    }

    try {
      const accountNumber = resolvePartnershipAccountNumber(customer);
      const snapshot = await this.providerAccountStatusService.fetchPartnerAccountStatus(accountNumber);
      return {
        ...base,
        partnerAccount: {
          accountNumber: snapshot.accountNumber,
          accountName: snapshot.accountName,
          accountTier: snapshot.accountTier,
          accountStatus: snapshot.accountStatus,
          restrictionStatus: snapshot.restrictionStatus,
        },
      };
    } catch (error) {
      this.logger.warn(`Could not fetch partner account KYC status: ${(error as Error).message}`);
      try {
        const accountNumber = resolvePartnershipAccountNumber(customer);
        return {
          ...base,
          partnerAccount: {
            accountNumber,
            accountName: customer.tier1NubanName?.trim() || null,
            accountTier: null,
            accountStatus: null,
            restrictionStatus: null,
          },
        };
      } catch {
        return base;
      }
    }
  }

  /**
   * Complete Tier 3 after provider address-verification success webhook.
   * Idempotent: already COMPLETED skips email and returns current state.
   */
  async completeTier3FromProviderWebhook(
    customerId: string,
    meta?: { webhookEventId?: string; nuban?: string | null },
  ) {
    const existing = await this.databaseService.customer.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        userId: true,
        tier: true,
        tier3UpgradeStatus: true,
        user: {
          select: {
            email: true,
            firstName: true,
            lastName: true,
            username: true,
          },
        },
      },
    });

    if (!existing) {
      throw new NotFoundException('Customer not found');
    }

    if (existing.tier3UpgradeStatus === Tier3UpgradeStatus.COMPLETED && existing.tier === KycTier.Tier_3) {
      this.logger.log(
        `Tier 3 already COMPLETED customerId=${customerId} webhookEventId=${meta?.webhookEventId ?? 'n/a'} nuban=${meta?.nuban ?? 'n/a'}`,
      );
      return {
        customerId,
        tier: existing.tier,
        tier3UpgradeStatus: existing.tier3UpgradeStatus,
        alreadyCompleted: true,
        hasTier3Benefits: true,
      };
    }

    const now = new Date();
    const updated = await this.databaseService.customer.update({
      where: { id: customerId },
      data: {
        tier: KycTier.Tier_3,
        providerTierCode: 3,
        tier3UpgradeStatus: Tier3UpgradeStatus.COMPLETED,
        tier2AddressVerificationStatus: 'COMPLETED',
        isBalanceRestricted: false,
        balanceRestrictionReason: null,
        balanceRestrictedAt: null,
      },
    });

    if (existing.userId) {
      this.triggerReferralQualification(existing.userId);
    }

    await this.databaseService.addressVerification.upsert({
      where: { customerId },
      create: {
        customerId,
        verified: true,
        verifiedAt: now,
        providerStatus: 'COMPLETED',
      },
      update: {
        verified: true,
        verifiedAt: now,
        providerStatus: 'COMPLETED',
      },
    });

    await this.bustKycViewCache(existing.userId, meta?.nuban);

    if (existing.user?.email) {
      const consumerBase =
        process.env.CONSUMER_APP_URL || process.env.PUBLIC_URL || process.env.FRONTEND_URL;
      const appUrl = consumerBase ? consumerBase.replace(/\/$/, '') : null;
      if (!appUrl) {
        this.logger.warn(
          'CONSUMER_APP_URL is not configured; sending Tier 3 approved email without a CTA link',
        );
      }

      try {
        await this.emailService.sendTier3ApprovedEmail(existing.user.email, {
          firstName: existing.user.firstName,
          lastName: existing.user.lastName,
          username: existing.user.username,
          appUrl,
        });
      } catch (err) {
        this.logger.error(
          `Tier 3 approved email failed for customerId=${customerId}: ${(err as Error).message}`,
        );
      }
    }

    this.mixpanel.identify(existing.userId, { kyc_tier: 3 });
    this.logger.log(
      `Tier 3 COMPLETED via provider webhook customerId=${customerId} webhookEventId=${meta?.webhookEventId ?? 'n/a'} nuban=${meta?.nuban ?? 'n/a'}`,
    );

    return {
      customerId,
      tier: updated.tier,
      tier3UpgradeStatus: updated.tier3UpgradeStatus,
      alreadyCompleted: false,
      hasTier3Benefits: hasTier3Benefits(updated),
    };
  }

  /**
   * Mark address verification failed after provider failure webhook.
   * Does not unlock Tier 3 benefits and does not downgrade an already COMPLETED Tier 3.
   */
  async markTier3AddressVerificationFailedFromProviderWebhook(
    customerId: string,
    meta?: { webhookEventId?: string; nuban?: string | null },
  ) {
    const existing = await this.databaseService.customer.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        userId: true,
        tier: true,
        tier3UpgradeStatus: true,
      },
    });

    if (!existing) {
      throw new NotFoundException('Customer not found');
    }

    if (existing.tier3UpgradeStatus === Tier3UpgradeStatus.COMPLETED) {
      this.logger.warn(
        `Ignoring address-verification failure webhook for already COMPLETED Tier 3 customerId=${customerId} webhookEventId=${meta?.webhookEventId ?? 'n/a'}`,
      );
      return {
        customerId,
        ignored: true,
        reason: 'already_completed',
        tier3UpgradeStatus: existing.tier3UpgradeStatus,
      };
    }

    await this.databaseService.customer.update({
      where: { id: customerId },
      data: {
        tier2AddressVerificationStatus: 'FAILED',
      },
    });

    await this.databaseService.addressVerification.upsert({
      where: { customerId },
      create: {
        customerId,
        verified: false,
        providerStatus: 'FAILED',
      },
      update: {
        verified: false,
        providerStatus: 'FAILED',
      },
    });

    await this.bustKycViewCache(existing.userId, meta?.nuban);

    this.logger.log(
      `Tier 3 address verification FAILED via provider webhook customerId=${customerId} webhookEventId=${meta?.webhookEventId ?? 'n/a'} nuban=${meta?.nuban ?? 'n/a'}`,
    );

    return {
      customerId,
      ignored: false,
      tier3UpgradeStatus: existing.tier3UpgradeStatus,
      providerStatus: 'FAILED',
    };
  }
}
