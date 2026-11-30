import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  GoneException,
  Logger,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { ConfigService } from '../config/config.service.js';
import { CacheService } from '../cache/cache.service.js';
import { GetConfigDto, UpdateConfigDto, CreateConfigDto } from './dto/config.dto.js';
import {
  GetUsersDto,
  RestrictUserDto,
  ManualBalanceAdjustmentDto,
  ManualBalanceAdjustmentDirection,
} from './dto/user-management.dto.js';
import { GetKycRequestsDto, ApproveKycDto, RejectKycDto } from './dto/kyc-management.dto.js';
import { TransactionAnalyticsDto } from './dto/analytics.dto.js';
import { GetAlertsDto, UpdateAlertStatusDto } from './dto/alert.dto.js';
import { GetActionLogsDto } from './dto/action-log.dto.js';
import {
  InviteAdminDto,
  AcceptInviteDto,
  GetAdminsDto,
  UpdateAdminDto,
  AssignRoleDto,
} from './dto/admin-management.dto.js';
import {
  AdminRole,
  KycRequestStatus,
  UtilityBillStatus,
  TransactionType,
  TransactionDirection,
  TransactionStatus,
  AlertStatus,
  EventStatus,
  PayoutStatus,
  KycTier,
  Tier3UpgradeStatus,
  SprayStatus,
  KycReminderCampaignStatus,
} from '../../generated/prisma/enums.js';
import { CustomerKycService } from '../customer-kyc/customer-kyc.service.js';
import { hasTier3Benefits } from '../common/utils/kyc-tier.util.js';
import {
  buildCompletedKycCustomerWhere,
  buildPendingKycCustomerWhere,
  buildPendingKycUserWhere,
  canReceiveKycReminder,
  deriveExportKycStatus,
  getKycReminderScenario,
  isCustomerKycPending,
} from '../common/utils/admin-kyc.util.js';
import { buildTier0InclusiveUserWhere } from '../common/utils/tier0-user-filter.util.js';
import {
  getKycReminderCatalogEntry,
  getKycReminderTemplate,
  KYC_REMINDER_CATALOG,
} from '../common/utils/kyc-reminder-copy.util.js';
import {
  GetKycReminderHistoryDto,
  SendBulkKycReminderDto,
} from './dto/kyc-reminder-messages.dto.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import {
  buildEffectivePayoutStatusWhere,
  deriveEffectivePayoutStatus,
} from '../common/utils/admin-payout-status.util.js';
import { GetEventsDto, GetSprayActivityDto, GetTopSprayersDto } from './dto/events-management.dto.js';
import { GetTransactionsDto } from './dto/transactions-management.dto.js';
import { GetWithdrawalsDto, RejectWithdrawalDto } from './dto/withdrawals-management.dto.js';
import { GetNotificationsDto } from './dto/notifications-management.dto.js';
import { Decimal } from '@prisma/client/runtime/library';
import * as csv from 'fast-csv';
import * as crypto from 'crypto';
import { randomUUID } from 'crypto';
import * as bcrypt from 'bcrypt';
import { EmailService } from '../users/email.service.js';
import { AccountRestrictionNotifyService } from '../common/account-restriction/account-restriction-notify.service.js';
import { calculatePayoutFee } from '../common/utils/fee.util.js';
import { normalizeToKobo } from '../common/utils/money.util.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { InternalLedgerTransferService } from '../common/internal-ledger/internal-ledger-transfer.service.js';
import { OrganizationWalletService } from '../common/services/organization-wallet.service.js';
import { WalletReconciliationService } from '../common/wallet-reconciliation/wallet-reconciliation.service.js';
import { ProviderService } from '../provider/provider.service.js';
import { ProviderTransactionHistoryQueryDto } from '../provider/dto/provider-account-maintenance.dto.js';
import { formatWATDate } from '../common/utils/timezone.util.js';

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);
  private readonly CACHE_KEY = 'admin:analytics:transaction-summary';
  private readonly CACHE_TTL = 300; // 5 minutes in seconds

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly configService: ConfigService,
    private readonly cacheService: CacheService,
    private readonly emailService: EmailService,
    private readonly accountRestrictionNotify: AccountRestrictionNotifyService,
    private readonly internalLedgerTransfer: InternalLedgerTransferService,
    private readonly organizationWalletService: OrganizationWalletService,
    private readonly customerKycService: CustomerKycService,
    private readonly walletReconciliationService: WalletReconciliationService,
    private readonly providerService: ProviderService,
    private readonly notificationsService: NotificationsService,
  ) {}

  /**
   * Generate secure random token for admin invite
   */
  private generateInviteToken(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Check if admin has write permissions
   * Note: Permission checking is now handled by PermissionsGuard, but keeping this for backward compatibility
   */
  private async checkAdminPermissions(adminId: string): Promise<void> {
    const admin = await this.databaseService.admin.findUnique({
      where: {
        id: adminId,
      },
      select: {
        role: true,
        isActive: true,
      },
    });

    if (!admin || !admin.isActive) {
      throw new ForbiddenException('You do not have admin permissions');
    }

    // Only SUPER_ADMIN, OPERATIONS, and COMPLIANCE can modify configs
    // Note: This is now redundant with PermissionsGuard, but kept for service-level validation
    if (
      admin.role !== AdminRole.SUPER_ADMIN &&
      admin.role !== AdminRole.OPERATIONS &&
      admin.role !== AdminRole.COMPLIANCE
    ) {
      throw new ForbiddenException('You do not have permission to modify configurations');
    }
  }

  /**
   * Get all configurations with optional filtering
   */
  async getConfigs(filters?: GetConfigDto) {
    const configs = await this.configService.getAllConfigs({
      category: filters?.category,
      isActive: filters?.isActive,
    });

    return {
      configs,
      total: configs.length,
    };
  }

  /**
   * Get configuration by key
   */
  async getConfigByKey(key: string) {
    try {
      const config = await this.configService.getConfig(key);
      // Get full config record for response
      const configRecord = await this.databaseService.systemConfig.findUnique({
        where: { key },
      });

      if (!configRecord) {
        throw new NotFoundException(`Configuration key "${key}" not found`);
      }

      return configRecord;
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      throw new NotFoundException(`Configuration key "${key}" not found`);
    }
  }

  /**
   * Get configurations by category
   */
  async getConfigsByCategory(category: string) {
    return this.configService.getConfigByCategory(category);
  }

  /**
   * Update configuration
   */
  async updateConfig(key: string, data: UpdateConfigDto, adminId: string) {
    await this.checkAdminPermissions(adminId);
    const existing = await this.databaseService.systemConfig.findUnique({
      where: { key },
      select: { key: true, category: true, value: true, description: true },
    });
    const updated = await this.configService.updateConfig(key, data.value, adminId, data.description);
    await this.logAdminAction(adminId, 'CONFIG_UPDATED', 'SYSTEM_CONFIG', key, {
      key,
      category: updated.category,
      oldValue: existing?.value ?? null,
      newValue: updated.value,
      oldDescription: existing?.description ?? null,
      newDescription: updated.description ?? null,
    });
    return updated;
  }

  /**
   * Create new configuration
   */
  async createConfig(data: CreateConfigDto, adminId: string) {
    await this.checkAdminPermissions(adminId);
    const created = await this.configService.createConfig(data, adminId);
    await this.logAdminAction(adminId, 'CONFIG_CREATED', 'SYSTEM_CONFIG', created.key, {
      key: created.key,
      category: created.category,
      value: created.value,
      type: created.type,
      description: created.description ?? null,
    });
    return created;
  }

  /**
   * Delete/deactivate configuration
   */
  async deleteConfig(key: string, adminId: string) {
    await this.checkAdminPermissions(adminId);
    const existing = await this.databaseService.systemConfig.findUnique({
      where: { key },
      select: { key: true, category: true, value: true, description: true },
    });
    const deleted = await this.configService.deleteConfig(key);
    await this.logAdminAction(adminId, 'CONFIG_DEACTIVATED', 'SYSTEM_CONFIG', key, {
      key,
      category: existing?.category ?? deleted.category,
      previousValue: existing?.value ?? deleted.value,
      description: existing?.description ?? deleted.description ?? null,
      isActive: false,
    });
    return deleted;
  }

  /**
   * Log admin action
   */
  private async logAdminAction(
    adminId: string,
    actionType: string,
    targetType: string,
    targetId: string,
    details?: any,
    reason?: string,
  ) {
    await this.databaseService.adminActionLog.create({
      data: {
        adminId,
        actionType,
        targetType,
        targetId,
        details: details ? JSON.parse(JSON.stringify(details)) : null,
        reason,
      },
    });
    this.logger.log(`Admin action logged: ${actionType} on ${targetType} ${targetId} by admin ${adminId}`);
  }

  private async resolveReconciliationStatus(user: {
    customer?: {
      wallets?: Array<{
        id: string;
        availableBalance: Decimal;
        ledgerBalance: Decimal;
        virtualAccountNumber: string | null;
      }>;
    } | null;
  }): Promise<'in_sync' | 'mismatch' | 'unavailable' | 'na'> {
    const wallet = user.customer?.wallets?.find((w) => w.virtualAccountNumber) ?? user.customer?.wallets?.[0];
    if (!wallet?.virtualAccountNumber) return 'na';

    const snapshot = await this.walletReconciliationService.buildProviderBalanceSnapshot({
      id: wallet.id,
      availableBalance: wallet.availableBalance,
      ledgerBalance: wallet.ledgerBalance,
      virtualAccountNumber: wallet.virtualAccountNumber,
    });

    if (!snapshot || snapshot.inSync === null) return 'unavailable';
    return snapshot.inSync ? 'in_sync' : 'mismatch';
  }

  private async filterUsersByReconciliationStatus<
    T extends {
      customer?: {
        wallets?: Array<{
          id: string;
          availableBalance: Decimal;
          ledgerBalance: Decimal;
          virtualAccountNumber: string | null;
        }>;
      } | null;
    },
  >(users: T[], status: 'in_sync' | 'mismatch' | 'unavailable'): Promise<T[]> {
    const results = await Promise.all(
      users.map(async (user) => ({
        user,
        reconciliationStatus: await this.resolveReconciliationStatus(user),
      })),
    );

    return results
      .filter(({ reconciliationStatus }) => reconciliationStatus === status)
      .map(({ user }) => user);
  }

  private resolveReconciliationFilter(
    filters: GetUsersDto,
  ): 'in_sync' | 'mismatch' | 'unavailable' | undefined {
    if (filters.reconciliationStatus) {
      return filters.reconciliationStatus;
    }
    if (filters.hasMismatch === true) return 'mismatch';
    if (filters.hasMismatch === false) return 'in_sync';
    return undefined;
  }

  private buildUsersListWhere(filters: GetUsersDto): Record<string, unknown> {
    const where: any = {};
    /** When Tier_0 is selected without AML filter, include Customer.tier=Tier_0 and users with no customer. */
    let tier0Inclusive = false;

    if (filters.tier === 'NoTier') {
      where.customer = null;
    } else if (filters.tier === 'Tier_0') {
      const tier0Where = buildTier0InclusiveUserWhere({
        isAmlRestricted: filters.isAmlRestricted,
      });
      if (tier0Where.OR) {
        tier0Inclusive = true;
        where.OR = tier0Where.OR;
      } else {
        Object.assign(where, tier0Where);
      }
    } else if (filters.tier) {
      where.customer = {
        tier: filters.tier,
        ...(filters.isAmlRestricted !== undefined && { isAmlRestricted: filters.isAmlRestricted }),
      };
    } else if (filters.isAmlRestricted !== undefined) {
      where.customer = { isAmlRestricted: filters.isAmlRestricted };
    }

    if (filters.kycStatus === 'pending') {
      if (filters.tier === 'NoTier' || filters.tier === 'Tier_0') {
        // Tier_0 / no-customer are never "pending" KYC for this filter
        delete where.OR;
        where.customer = { id: 'impossible-no-match' };
      } else if (where.customer && typeof where.customer === 'object') {
        where.customer = { ...where.customer, ...buildPendingKycCustomerWhere() };
      } else {
        where.customer = buildPendingKycCustomerWhere();
      }
    } else if (filters.kycStatus === 'completed') {
      if (filters.tier === 'NoTier' || filters.tier === 'Tier_0') {
        delete where.OR;
        where.customer = { id: 'impossible-no-match' };
      } else if (where.customer && typeof where.customer === 'object') {
        where.customer = { ...where.customer, ...buildCompletedKycCustomerWhere() };
      } else {
        where.customer = buildCompletedKycCustomerWhere();
      }
    }

    if (filters.search) {
      const searchOr = [
        { email: { contains: filters.search, mode: 'insensitive' } },
        { firstName: { contains: filters.search, mode: 'insensitive' } },
        { lastName: { contains: filters.search, mode: 'insensitive' } },
        { username: { contains: filters.search, mode: 'insensitive' } },
        { phone: { contains: filters.search, mode: 'insensitive' } },
        {
          customer: {
            OR: [
              { firstName: { contains: filters.search, mode: 'insensitive' } },
              { lastName: { contains: filters.search, mode: 'insensitive' } },
              { emailAddress: { contains: filters.search, mode: 'insensitive' } },
            ],
          },
        },
      ];
      if (where.OR) {
        where.AND = [{ OR: where.OR }, { OR: searchOr }];
        delete where.OR;
      } else {
        where.OR = searchOr;
      }
    }

    const accountNumber = filters.accountNumber?.trim();
    if (accountNumber) {
      const walletFilter = {
        wallets: {
          some: {
            virtualAccountNumber: accountNumber,
          },
        },
      };
      if (where.customer === null) {
        // NoTier + account number cannot match
        where.customer = { id: 'impossible-no-match' };
      } else if (tier0Inclusive) {
        // NUBAN requires a wallet — only Tier_0 customers; drop no-customer branch
        delete where.OR;
        const tier0WithWallet = { customer: { tier: 'Tier_0', ...walletFilter } };
        if (Array.isArray(where.AND)) {
          where.AND = [
            tier0WithWallet,
            ...where.AND.filter(
              (clause: any) =>
                !(
                  Array.isArray(clause?.OR) &&
                  clause.OR.some((c: any) => c.customer === null || c.customer?.tier === 'Tier_0')
                ),
            ),
          ];
        } else {
          where.customer = { tier: 'Tier_0', ...walletFilter };
        }
      } else if (where.customer && typeof where.customer === 'object') {
        where.customer = { ...where.customer, ...walletFilter };
      } else {
        where.customer = walletFilter;
      }
    }

    if (filters.startDate || filters.endDate) {
      where.createdAt = {};
      if (filters.startDate) {
        where.createdAt.gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        const end = new Date(filters.endDate);
        end.setHours(23, 59, 59, 999);
        where.createdAt.lte = end;
      }
    }

    return where;
  }

  /**
   * Get users with pagination and filtering
   */
  async getUsers(filters: GetUsersDto) {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    const where = this.buildUsersListWhere(filters);

    const userInclude = {
      customer: {
        include: {
          wallets: {
            select: {
              id: true,
              availableBalance: true,
              ledgerBalance: true,
              currencyId: true,
              virtualAccountNumber: true,
            },
          },
          withdrawalLimit: true,
        },
      },
    } as const;

    let users: Array<{
      id: string;
      email: string;
      username: string | null;
      firstName: string | null;
      lastName: string | null;
      profilePicture: string | null;
      createdAt: Date;
      customer: {
        id: string;
        tier: KycTier;
        isAmlRestricted: boolean;
        amlRestrictedAt: Date | null;
        amlRestrictionReason: string | null;
        tier1FaceStatus: string | null;
        tier1AccountStatus: string | null;
        tier2UpgradeStatus: string | null;
        tier3UpgradeStatus: string | null;
        wallets: Array<{
          id: string;
          availableBalance: Decimal;
          ledgerBalance: Decimal;
          currencyId: string;
          virtualAccountNumber: string | null;
        }>;
        withdrawalLimit: unknown;
      } | null;
    }> = [];
    let total = 0;

    if (filters.hasMismatch === undefined && filters.reconciliationStatus === undefined) {
      const [pageUsers, pageTotal] = await Promise.all([
        this.databaseService.user.findMany({
          where,
          skip,
          take: limit,
          include: userInclude,
          orderBy: { createdAt: 'desc' },
        }),
        this.databaseService.user.count({ where }),
      ]);
      users = pageUsers;
      total = pageTotal;
    } else {
      const reconciliationFilter = this.resolveReconciliationFilter(filters)!;
      const matched: typeof users = [];
      const batchSize = 50;
      const maxScan = 2000;
      let scanSkip = 0;

      while (matched.length < page * limit && scanSkip < maxScan) {
        const batch = await this.databaseService.user.findMany({
          where,
          skip: scanSkip,
          take: batchSize,
          include: userInclude,
          orderBy: { createdAt: 'desc' },
        });
        if (!batch.length) break;

        const filtered = await this.filterUsersByReconciliationStatus(batch, reconciliationFilter);
        matched.push(...filtered);
        scanSkip += batchSize;
      }

      total = matched.length;
      users = matched.slice(skip, skip + limit);
    }

    const mappedUsers = await Promise.all(
      users.map(async (user) => ({
        id: user.id,
        email: user.email,
        username: user.username,
        firstName: user.firstName,
        lastName: user.lastName,
        profilePicture: user.profilePicture,
        reconciliationStatus: await this.resolveReconciliationStatus(user),
        customer: user.customer
          ? {
              id: user.customer.id,
              tier: user.customer.tier,
              isAmlRestricted: user.customer.isAmlRestricted,
              amlRestrictedAt: user.customer.amlRestrictedAt,
              amlRestrictionReason: user.customer.amlRestrictionReason,
              tier1FaceStatus: user.customer.tier1FaceStatus,
              tier1AccountStatus: user.customer.tier1AccountStatus,
              tier2UpgradeStatus: user.customer.tier2UpgradeStatus,
              tier3UpgradeStatus: user.customer.tier3UpgradeStatus,
              wallets: user.customer.wallets,
              withdrawalLimit: user.customer.withdrawalLimit,
            }
          : null,
        createdAt: user.createdAt,
      })),
    );

    return {
      users: mappedUsers,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Aggregate stats for the Users Management page cards.
   * Active users use a refresh-token proxy: tokens expire 7d after login, so
   * refreshTokenExpiresAt >= now - 23d ≈ logged in within the last 30 days.
   */
  async getUserStats() {
    const now = new Date();
    const thirtyDaysAgo = new Date(now);
    thirtyDaysAgo.setDate(now.getDate() - 30);
    thirtyDaysAgo.setHours(0, 0, 0, 0);

    // refreshTokenExpiresAt = loginAt + 7d → loginAt >= now-30d ⇒ expiresAt >= now-23d
    const activeProxyCutoff = new Date(now);
    activeProxyCutoff.setDate(now.getDate() - 23);

    const pendingKycWhere = buildPendingKycUserWhere();

    const [
      totalUsers,
      totalUsersLast30Days,
      unverifiedUsers,
      unverifiedUsersLast30Days,
      walletActivated,
      walletActivatedLast30Days,
      activeUsersLast30Days,
    ] = await Promise.all([
      this.databaseService.user.count(),
      this.databaseService.user.count({
        where: { createdAt: { gte: thirtyDaysAgo } },
      }),
      this.databaseService.user.count({ where: pendingKycWhere }),
      this.databaseService.user.count({
        where: {
          ...pendingKycWhere,
          createdAt: { gte: thirtyDaysAgo },
        },
      }),
      this.databaseService.user.count({
        where: { customer: { wallets: { some: {} } } },
      }),
      this.databaseService.user.count({
        where: {
          customer: {
            wallets: {
              some: { createdAt: { gte: thirtyDaysAgo } },
            },
          },
        },
      }),
      this.databaseService.user.count({
        where: {
          refreshTokenExpiresAt: { gte: activeProxyCutoff },
        },
      }),
    ]);

    return {
      totalUsers,
      totalUsersLast30Days,
      unverifiedUsers,
      unverifiedUsersLast30Days,
      walletActivated,
      walletActivatedLast30Days,
      activeUsersLast30Days,
    };
  }

  /**
   * Export users as CSV with filters applied
   * Uses the same filter logic as getUsers() but exports all matching records
   */
  async exportUsersCSV(
    filters: GetUsersDto,
    adminId?: string,
    adminRole?: AdminRole,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const where = this.buildUsersListWhere(filters);
    const includeNubanName = adminRole === AdminRole.SUPER_ADMIN;

    // Use streaming to avoid loading all users into memory
    // Limit to 100,000 records max to prevent memory issues
    const MAX_EXPORT_RECORDS = 100000;

    return new Promise(async (resolve, reject) => {
      const chunks: Buffer[] = [];
      const rows: any[] = [];

      // Add header row
      rows.push([
        'Provider Customer ID',
        'Email',
        'Username',
        'Phone',
        'KYC Tier',
        'KYC Status',
        'Provider KYC Tier',
        'Provider KYC Status',
        'AML Restricted',
        'AML Restricted At',
        'AML Restriction Reason',
        'Internal Wallet Balance',
        'Provider Wallet Balance',
        'Difference',
        'Created Date',
        ...(includeNubanName ? ['Nuban Name'] : []),
      ]);

      try {
        let skip = 0;
        const batchSize = 1000; // Process in batches
        let totalProcessed = 0;

        while (totalProcessed < MAX_EXPORT_RECORDS) {
          const users = await this.databaseService.user.findMany({
            where,
            skip,
            take: batchSize,
            orderBy: { createdAt: 'desc' },
            include: {
              customer: {
                include: {
                  wallets: {
                    select: {
                      id: true,
                      availableBalance: true,
                      ledgerBalance: true,
                      virtualAccountNumber: true,
                    },
                  },
                },
              },
            },
          });

          if (users.length === 0) break;

          const reconciliationFilter = this.resolveReconciliationFilter(filters);
          const exportUsers =
            reconciliationFilter === undefined
              ? users
              : await this.filterUsersByReconciliationStatus(users, reconciliationFilter);

          const balanceRows: Array<Array<string | number>> = [];
          const SNAPSHOT_CONCURRENCY = 25;

          for (let i = 0; i < exportUsers.length; i += SNAPSHOT_CONCURRENCY) {
            const chunk = exportUsers.slice(i, i + SNAPSHOT_CONCURRENCY);
            const chunkRows = await Promise.all(
              chunk.map(async (user) => {
                const kycStatus = deriveExportKycStatus(user.customer);
                const wallet =
                  user.customer?.wallets?.find((w) => w.virtualAccountNumber) ??
                  user.customer?.wallets?.[0];

                const internalWalletBalance = wallet
                  ? new Decimal(wallet.availableBalance)
                  : new Decimal(0);

                let providerWalletBalance = '';
                let difference = '0';
                let providerKycTier = '';
                let providerKycStatus = '';

                if (user.customer?.id) {
                  try {
                    const partnerKyc = await this.customerKycService.fetchPartnerAccountKycStatus(
                      user.customer.id,
                    );
                    providerKycTier = partnerKyc?.accountTier?.trim() || '';
                    providerKycStatus = partnerKyc?.accountStatus?.trim() || '';
                  } catch {
                    providerKycTier = '';
                    providerKycStatus = '';
                  }
                }

                if (wallet?.virtualAccountNumber) {
                  const snapshot = await this.walletReconciliationService.buildProviderBalanceSnapshot({
                    id: wallet.id,
                    availableBalance: wallet.availableBalance,
                    ledgerBalance: wallet.ledgerBalance,
                    virtualAccountNumber: wallet.virtualAccountNumber,
                  });

                  if (snapshot) {
                    providerWalletBalance = snapshot.availableBalance ?? '';
                    if (snapshot.inSync === true) {
                      difference = '0';
                    } else if (snapshot.inSync === false) {
                      difference = snapshot.discrepancy ?? '0';
                    } else {
                      difference = '';
                    }
                  }
                }

                const createdDate = user.createdAt ? user.createdAt.toISOString().split('T')[0] : '';
                const amlRestrictedAt = user.customer?.amlRestrictedAt
                  ? user.customer.amlRestrictedAt.toISOString().split('T')[0]
                  : '';

                return [
                  user.customer?.providerCustomerId || '',
                  user.email || '',
                  user.username || '',
                  user.phone || '',
                  user.customer?.tier || '',
                  kycStatus,
                  providerKycTier,
                  providerKycStatus,
                  user.customer?.isAmlRestricted ? 'Yes' : 'No',
                  amlRestrictedAt,
                  user.customer?.amlRestrictionReason || '',
                  internalWalletBalance.toString(),
                  providerWalletBalance,
                  difference,
                  createdDate,
                  ...(includeNubanName ? [user.customer?.tier1NubanName || ''] : []),
                ];
              }),
            );
            balanceRows.push(...chunkRows);
          }

          rows.push(...balanceRows);

          totalProcessed += users.length;
          skip += batchSize;

          // If we got fewer records than batch size, we're done
          if (users.length < batchSize) break;
        }

        // Convert to CSV using fast-csv
        const stream = csv.write(rows, { headers: false });

        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', async () => {
          const buffer = Buffer.concat(chunks);
          const today = new Date().toISOString().split('T')[0];
          const filename = `users-export-${today}.csv`;
          const recordCount = Math.max(0, rows.length - 1);
          if (adminId) {
            try {
              await this.logAdminAction(adminId, 'ADMIN_EXPORT', 'EXPORT', 'users', {
                filename,
                filters,
                recordCount,
              });
            } catch (logError) {
              this.logger.warn(`Failed to log ADMIN_EXPORT for users: ${logError}`);
            }
          }
          resolve({ buffer, filename });
        });
        stream.on('error', (error) => {
          reject(error);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Search users by email, phone, or username
   * Auto-detects search type: email (contains @), phone (digits/+/spaces), or username (partial match)
   */
  async searchUsers(query: string) {
    const trimmedQuery = query.trim();

    if (!trimmedQuery) {
      return { users: [] };
    }

    let users: any[] = [];

    // Detect search type
    if (trimmedQuery.includes('@')) {
      // Email search - exact match
      const user = await this.databaseService.user.findUnique({
        where: { email: trimmedQuery },
        include: {
          customer: {
            include: {
              wallets: {
                select: {
                  id: true,
                  availableBalance: true,
                  ledgerBalance: true,
                  currencyId: true,
                },
              },
              withdrawalLimit: true,
            },
          },
        },
      });
      users = user ? [user] : [];
    } else if (/^[\d+\s\-()]+$/.test(trimmedQuery)) {
      // Phone search - exact match (contains only digits, +, spaces, hyphens, parentheses)
      // Try exact match first, then try normalized (without spaces)
      const normalizedPhone = trimmedQuery.replace(/\s+/g, ''); // Remove spaces for matching
      let user = await this.databaseService.user.findUnique({
        where: { phone: trimmedQuery },
        include: {
          customer: {
            include: {
              wallets: {
                select: {
                  id: true,
                  availableBalance: true,
                  ledgerBalance: true,
                  currencyId: true,
                },
              },
              withdrawalLimit: true,
            },
          },
        },
      });

      // If not found with original format, try normalized format
      if (!user && normalizedPhone !== trimmedQuery) {
        user = await this.databaseService.user.findUnique({
          where: { phone: normalizedPhone },
          include: {
            customer: {
              include: {
                wallets: {
                  select: {
                    id: true,
                    availableBalance: true,
                    ledgerBalance: true,
                    currencyId: true,
                  },
                },
                withdrawalLimit: true,
              },
            },
          },
        });
      }
      users = user ? [user] : [];
    } else {
      // Username search - partial match (case-insensitive)
      users = await this.databaseService.user.findMany({
        where: {
          username: {
            contains: trimmedQuery,
            mode: 'insensitive',
          },
        },
        include: {
          customer: {
            include: {
              wallets: {
                select: {
                  id: true,
                  availableBalance: true,
                  ledgerBalance: true,
                  currencyId: true,
                },
              },
              withdrawalLimit: true,
            },
          },
        },
        take: 50, // Limit username results to prevent too many results
        orderBy: { createdAt: 'desc' },
      });
    }

    // Format response
    return {
      users: users.map((user) => {
        const walletCount = user.customer?.wallets?.length || 0;
        const totalBalance =
          user.customer?.wallets?.reduce(
            (sum: Decimal, wallet: any) => sum.plus(wallet.availableBalance || 0),
            new Decimal(0),
          ) || new Decimal(0);

        return {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          username: user.username,
          phone: user.phone,
          profilePicture: user.profilePicture,
          isVerified: user.isVerified,
          customer: user.customer
            ? {
                id: user.customer.id,
                tier: user.customer.tier,
                isAmlRestricted: user.customer.isAmlRestricted,
                amlRestrictedAt: user.customer.amlRestrictedAt,
                amlRestrictionReason: user.customer.amlRestrictionReason,
                wallets: user.customer.wallets,
                withdrawalLimit: user.customer.withdrawalLimit,
                walletCount,
                totalBalance: totalBalance.toString(),
              }
            : null,
          createdAt: user.createdAt,
        };
      }),
    };
  }

  /**
   * Get user details
   */
  async getUserDetails(userId: string) {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      include: {
        customer: {
          include: {
            wallets: true,
            withdrawalLimit: true,
            kycRequests: {
              orderBy: { createdAt: 'desc' },
              take: 10,
            },
            utilityBillSubmissions: {
              orderBy: { createdAt: 'desc' },
              take: 10,
            },
            ninVerification: true,
            bvnVerification: true,
            addressVerification: true,
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Get transaction summary (last 10 transactions)
    const transactions = await this.databaseService.transaction.findMany({
      where: {
        wallet: {
          customerId: user.customer?.id,
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
      include: {
        wallet: {
          select: {
            currencyId: true,
          },
        },
      },
    });

    let walletsWithSnapshots = user.customer?.wallets ?? [];
    if (user.customer?.wallets?.length) {
      walletsWithSnapshots = await Promise.all(
        user.customer.wallets.map(async (wallet) => ({
          ...wallet,
          providerBalanceSnapshot: await this.walletReconciliationService.buildProviderBalanceSnapshot({
            id: wallet.id,
            availableBalance: wallet.availableBalance,
            ledgerBalance: wallet.ledgerBalance,
            virtualAccountNumber: wallet.virtualAccountNumber,
          }),
        })),
      );
    }

    return {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      username: user.username,
      phone: user.phone,
      profilePicture: user.profilePicture,
      isActive: user.isVerified,
      createdAt: user.createdAt,
      customer: user.customer
        ? {
            ...user.customer,
            wallets: walletsWithSnapshots,
            transactions: transactions,
          }
        : null,
    };
  }

  /**
   * Admin wallet lookup by virtual account number with provider balance snapshot.
   */
  async getWalletByAccountNumber(accountNumber: string) {
    const wallet = await this.databaseService.wallet.findFirst({
      where: { virtualAccountNumber: accountNumber },
      include: {
        customer: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
              },
            },
          },
        },
      },
    });

    if (!wallet) {
      throw new NotFoundException('Wallet not found');
    }

    const providerBalanceSnapshot = await this.walletReconciliationService.buildProviderBalanceSnapshot({
      id: wallet.id,
      availableBalance: wallet.availableBalance,
      ledgerBalance: wallet.ledgerBalance,
      virtualAccountNumber: wallet.virtualAccountNumber,
    });

    return {
      ...wallet,
      providerBalanceSnapshot,
    };
  }

  /**
   * Provider wallet account details with reconciliation snapshot (admin).
   */
  async getProviderWalletAccount(accountNumber: string) {
    const wallet = await this.databaseService.wallet.findFirst({
      where: { virtualAccountNumber: accountNumber },
      select: {
        id: true,
        availableBalance: true,
        ledgerBalance: true,
        virtualAccountNumber: true,
      },
    });

    if (!wallet) {
      throw new NotFoundException('Wallet not found');
    }

    const providerAccount = await this.walletReconciliationService.fetchProviderAccountDetailsFresh(accountNumber);
    const providerBalanceSnapshot = await this.walletReconciliationService.buildProviderBalanceSnapshot({
      id: wallet.id,
      availableBalance: wallet.availableBalance,
      ledgerBalance: wallet.ledgerBalance,
      virtualAccountNumber: wallet.virtualAccountNumber,
    });

    return {
      providerAccount,
      providerBalanceSnapshot,
    };
  }

  /**
   * Provider wallet transaction history (admin proxy).
   */
  async getProviderWalletHistory(accountNumber: string, query: ProviderTransactionHistoryQueryDto) {
    const wallet = await this.databaseService.wallet.findFirst({
      where: { virtualAccountNumber: accountNumber },
      select: { id: true },
    });

    if (!wallet) {
      throw new NotFoundException('Wallet not found');
    }

    const transactions = await this.providerService.getProviderTransactionHistory({
      accountNumber,
      from: query.from,
      to: query.to,
      keyWord: query.keyWord,
    });

    return {
      accountNumber,
      from: query.from,
      to: query.to,
      keyWord: query.keyWord ?? '',
      transactions,
      count: transactions.length,
    };
  }

  async adjustWalletInternalBalances(walletId: string, adminId: string, dto: ManualBalanceAdjustmentDto) {
    let amount: Decimal;
    try {
      amount = new Decimal(dto.amount);
    } catch {
      throw new BadRequestException('Amount must be a valid decimal value');
    }

    if (!amount.isFinite() || amount.lte(0)) {
      throw new BadRequestException('Amount must be greater than zero');
    }

    const normalizedAmount = new Decimal(amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
    const normalizedReference = dto.reference.trim();
    const normalizedReason = dto.reason.trim();

    if (!normalizedReference) {
      throw new BadRequestException('Reference is required');
    }
    if (!normalizedReason) {
      throw new BadRequestException('Reason is required');
    }

    const wallet = await this.databaseService.wallet.findUnique({
      where: { id: walletId },
      select: {
        id: true,
        customerId: true,
        currencyId: true,
        availableBalance: true,
        ledgerBalance: true,
        customer: { select: { userId: true } },
      },
    });

    if (!wallet) {
      throw new NotFoundException('Wallet not found');
    }

    try {
      const result = await this.databaseService.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM "Wallet" WHERE id = ${walletId} FOR UPDATE
        `;

        const lockedWallet = await tx.wallet.findUnique({
          where: { id: walletId },
          select: {
            id: true,
            customerId: true,
            currencyId: true,
            availableBalance: true,
            ledgerBalance: true,
          },
        });

        if (!lockedWallet) throw new NotFoundException('Wallet not found');

        const isDebit = dto.direction === ManualBalanceAdjustmentDirection.DEBIT;
        if (isDebit && lockedWallet.availableBalance.lt(normalizedAmount)) {
          throw new BadRequestException('Insufficient available balance for debit adjustment');
        }

        const signedDelta = isDebit ? normalizedAmount.negated() : normalizedAmount;
        const updatedWallet = await tx.wallet.update({
          where: { id: lockedWallet.id },
          data: {
            availableBalance: lockedWallet.availableBalance.plus(signedDelta),
            ledgerBalance: lockedWallet.ledgerBalance.plus(signedDelta),
          },
          select: {
            id: true,
            availableBalance: true,
            ledgerBalance: true,
            currencyId: true,
          },
        });

        const transaction = await tx.transaction.create({
          data: {
            walletId: lockedWallet.id,
            type: TransactionType.ADJUSTMENT,
            direction: isDebit ? TransactionDirection.DEBIT : TransactionDirection.CREDIT,
            status: TransactionStatus.SUCCESS,
            amount: normalizedAmount,
            currencyId: lockedWallet.currencyId,
            reference: normalizedReference,
            narration: `Manual internal ${isDebit ? 'debit' : 'credit'} adjustment`,
            metadata: {
              manualInternalAdjustment: true,
              reason: normalizedReason,
              adminId,
              before: {
                availableBalance: lockedWallet.availableBalance.toString(),
                ledgerBalance: lockedWallet.ledgerBalance.toString(),
              },
              after: {
                availableBalance: updatedWallet.availableBalance.toString(),
                ledgerBalance: updatedWallet.ledgerBalance.toString(),
              },
            },
          },
        });

        return { updatedWallet, transaction, beforeWallet: lockedWallet };
      });

      await this.logAdminAction(adminId, 'WALLET_INTERNAL_BALANCE_ADJUSTED', 'WALLET', wallet.id, {
        walletId: wallet.id,
        customerId: wallet.customerId,
        direction: dto.direction,
        amount: normalizedAmount.toString(),
        reference: normalizedReference,
        reason: normalizedReason,
        before: {
          availableBalance: result.beforeWallet.availableBalance.toString(),
          ledgerBalance: result.beforeWallet.ledgerBalance.toString(),
        },
        after: {
          availableBalance: result.updatedWallet.availableBalance.toString(),
          ledgerBalance: result.updatedWallet.ledgerBalance.toString(),
        },
        transactionId: result.transaction.id,
      });

      if (wallet.customer?.userId) {
        await this.cacheService.invalidateUserCache(wallet.customer.userId);
      }

      return {
        success: true,
        message: 'Internal wallet balance adjusted successfully',
        walletId: result.updatedWallet.id,
        transactionId: result.transaction.id,
        reference: result.transaction.reference,
        availableBalance: result.updatedWallet.availableBalance.toString(),
        ledgerBalance: result.updatedWallet.ledgerBalance.toString(),
      };
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code?: string }).code === 'P2002'
      ) {
        throw new ConflictException('Reference already exists. Use a unique reference.');
      }
      throw error;
    }
  }

  /**
   * Send KYC reminder email to user
   */
  async sendKycReminder(userId: string, adminId: string) {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        username: true,
        isVerified: true,
        customer: {
          select: {
            tier: true,
            tier1FaceStatus: true,
            tier1AccountStatus: true,
            tier2UpgradeStatus: true,
            tier3UpgradeStatus: true,
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!user.isVerified) {
      throw new BadRequestException('Cannot send KYC reminder to unverified email address');
    }

    if (!canReceiveKycReminder(user.customer)) {
      throw new BadRequestException('KYC reminder is not applicable for users who have completed Tier 3 verification');
    }

    const scenario = getKycReminderScenario(user.customer);

    const consumerBase =
      process.env.CONSUMER_APP_URL || process.env.PUBLIC_URL || process.env.FRONTEND_URL;
    const kycUrl = consumerBase ? consumerBase.replace(/\/$/, '') : null;

    if (!kycUrl) {
      throw new BadRequestException(
        'CONSUMER_APP_URL is not configured; cannot send KYC reminder with a valid verification link',
      );
    }

    try {
      await this.emailService.sendKycReminderEmail(user.email, {
        firstName: user.firstName,
        lastName: user.lastName,
        username: user.username,
        kycUrl,
        scenario,
      });

      await this.logAdminAction(adminId, 'KYC_REMINDER_SENT', 'USER', user.id, {
        userId: user.id,
        email: user.email,
        scenario,
      });

      return {
        success: true,
        message: 'KYC reminder email sent successfully',
        userId: user.id,
        email: user.email,
      };
    } catch (error: any) {
      this.logger.error(`Failed to send KYC reminder email to user ${userId}:`, error.message);
      throw new BadRequestException(`Failed to send KYC reminder email: ${error.message}`);
    }
  }

  /**
   * Catalog of fixed KYC/tier reminder rows with live recipient counts (Tier 0–2).
   * Tier_0 includes Customer.tier=Tier_0 plus users with no customer record.
   */
  async getKycReminderCatalog() {
    const tiers = KYC_REMINDER_CATALOG.map((entry) => entry.targetTier);
    const [grouped, noCustomerCount] = await Promise.all([
      this.databaseService.customer.groupBy({
        by: ['tier'],
        where: { tier: { in: [...tiers] } },
        _count: { _all: true },
      }),
      this.databaseService.user.count({ where: { customer: null } }),
    ]);
    const countByTier = new Map(grouped.map((row) => [row.tier, row._count._all]));

    return {
      reminders: KYC_REMINDER_CATALOG.map((entry) => {
        let recipients = countByTier.get(entry.targetTier) ?? 0;
        if (entry.targetTier === KycTier.Tier_0) {
          recipients += noCustomerCount;
        }
        return {
          messageKey: entry.messageKey,
          title: entry.title,
          snippet: entry.snippet,
          targetTier: entry.targetTier,
          recipients,
        };
      }),
    };
  }

  /** Recipient count for a bulk KYC reminder target tier (Tier_0 includes no-customer users). */
  private async countKycReminderRecipients(targetTier: KycTier): Promise<number> {
    const customerCount = await this.databaseService.customer.count({
      where: { tier: targetTier },
    });
    if (targetTier !== KycTier.Tier_0) {
      return customerCount;
    }
    const noCustomerCount = await this.databaseService.user.count({
      where: { customer: null },
    });
    return customerCount + noCustomerCount;
  }

  /**
   * Start an async bulk KYC reminder campaign for one target tier.
   */
  async startBulkKycReminder(adminId: string, dto: SendBulkKycReminderDto) {
    const { targetTier, channels } = dto;
    if (!channels.email && !channels.inApp) {
      throw new BadRequestException('Select at least one channel (Email or In-App)');
    }

    const catalogEntry = getKycReminderCatalogEntry(targetTier);
    if (!catalogEntry) {
      throw new BadRequestException('Invalid target tier for bulk KYC reminders');
    }

    if (channels.email) {
      const consumerBase =
        process.env.CONSUMER_APP_URL || process.env.PUBLIC_URL || process.env.FRONTEND_URL;
      if (!consumerBase) {
        throw new BadRequestException(
          'CONSUMER_APP_URL is not configured; cannot send KYC reminder emails with a valid verification link',
        );
      }
    }

    const recipientCount = await this.countKycReminderRecipients(targetTier);

    const campaign = await this.databaseService.kycReminderCampaign.create({
      data: {
        adminId,
        targetTier,
        messageKey: catalogEntry.messageKey,
        messageTitle: catalogEntry.title,
        messageSnippet: catalogEntry.snippet,
        channelEmail: channels.email,
        channelInApp: channels.inApp,
        status: KycReminderCampaignStatus.PROCESSING,
        recipientCount,
        startedAt: new Date(),
      },
    });

    await this.logAdminAction(adminId, 'KYC_REMINDER_CAMPAIGN_STARTED', 'KYC_REMINDER_CAMPAIGN', campaign.id, {
      campaignId: campaign.id,
      targetTier,
      channelEmail: channels.email,
      channelInApp: channels.inApp,
      recipientCount,
      messageKey: catalogEntry.messageKey,
    });

    void this.processBulkKycReminderCampaign(campaign.id).catch((err: Error) => {
      this.logger.error(`Bulk KYC reminder campaign ${campaign.id} crashed: ${err.message}`);
    });

    return {
      success: true,
      message: 'KYC reminder campaign started',
      campaignId: campaign.id,
      status: campaign.status,
      recipientCount,
    };
  }

  private async processBulkKycReminderCampaign(campaignId: string) {
    const campaign = await this.databaseService.kycReminderCampaign.findUnique({
      where: { id: campaignId },
    });
    if (!campaign || campaign.status !== KycReminderCampaignStatus.PROCESSING) {
      return;
    }

    const consumerBase =
      process.env.CONSUMER_APP_URL || process.env.PUBLIC_URL || process.env.FRONTEND_URL;
    const kycUrl = consumerBase ? consumerBase.replace(/\/$/, '') : null;
    const batchSize = 75;
    let cursor: string | undefined;
    let emailSentCount = 0;
    let inAppSentCount = 0;
    let failedCount = 0;

    const deliverReminder = async (params: {
      user: {
        id: string;
        email: string | null;
        firstName: string | null;
        lastName: string | null;
        username: string | null;
        isVerified: boolean;
      };
      scenario: ReturnType<typeof getKycReminderScenario>;
    }) => {
      const template = getKycReminderTemplate(params.scenario);
      let recipientFailed = false;

      if (campaign.channelEmail) {
        if (!params.user.isVerified || !params.user.email || !kycUrl) {
          recipientFailed = true;
        } else {
          try {
            await this.emailService.sendKycReminderEmail(params.user.email, {
              firstName: params.user.firstName,
              lastName: params.user.lastName,
              username: params.user.username,
              kycUrl,
              scenario: params.scenario,
            });
            emailSentCount += 1;
          } catch (err: any) {
            recipientFailed = true;
            this.logger.warn(
              `Bulk KYC email failed campaign=${campaignId} user=${params.user.id}: ${err?.message}`,
            );
          }
        }
      }

      if (campaign.channelInApp) {
        try {
          await this.notificationsService.sendNotificationIfEnabled(params.user.id, {
            data: {
              type: 'KYC_REMINDER',
              scenario: params.scenario,
              ...(kycUrl ? { kycUrl } : {}),
            },
            notification: {
              title: template.headline,
              body: template.message,
            },
          });
          inAppSentCount += 1;
        } catch (err: any) {
          recipientFailed = true;
          this.logger.warn(
            `Bulk KYC in-app failed campaign=${campaignId} user=${params.user.id}: ${err?.message}`,
          );
        }
      }

      if (recipientFailed) {
        failedCount += 1;
      }
    };

    try {
      for (;;) {
        const customers = await this.databaseService.customer.findMany({
          where: { tier: campaign.targetTier },
          take: batchSize,
          ...(cursor
            ? {
                skip: 1,
                cursor: { id: cursor },
              }
            : {}),
          orderBy: { id: 'asc' },
          select: {
            id: true,
            tier: true,
            tier1FaceStatus: true,
            tier1AccountStatus: true,
            tier2UpgradeStatus: true,
            tier3UpgradeStatus: true,
            user: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
                username: true,
                isVerified: true,
              },
            },
          },
        });

        if (customers.length === 0) break;
        cursor = customers[customers.length - 1]?.id;

        for (const customer of customers) {
          const user = customer.user;
          if (!user || !canReceiveKycReminder(customer)) {
            continue;
          }
          await deliverReminder({
            user,
            scenario: getKycReminderScenario(customer),
          });
        }

        await this.databaseService.kycReminderCampaign.update({
          where: { id: campaignId },
          data: { emailSentCount, inAppSentCount, failedCount },
        });

        await new Promise((resolve) => setTimeout(resolve, 150));
      }

      // Tier_0 campaigns also include users who never started KYC (no customer row)
      if (campaign.targetTier === KycTier.Tier_0) {
        let userCursor: string | undefined;
        for (;;) {
          const users = await this.databaseService.user.findMany({
            where: { customer: null },
            take: batchSize,
            ...(userCursor
              ? {
                  skip: 1,
                  cursor: { id: userCursor },
                }
              : {}),
            orderBy: { id: 'asc' },
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              username: true,
              isVerified: true,
            },
          });

          if (users.length === 0) break;
          userCursor = users[users.length - 1]?.id;

          for (const user of users) {
            await deliverReminder({
              user,
              scenario: getKycReminderScenario(null),
            });
          }

          await this.databaseService.kycReminderCampaign.update({
            where: { id: campaignId },
            data: { emailSentCount, inAppSentCount, failedCount },
          });

          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      }

      await this.databaseService.kycReminderCampaign.update({
        where: { id: campaignId },
        data: {
          status: KycReminderCampaignStatus.COMPLETED,
          emailSentCount,
          inAppSentCount,
          failedCount,
          completedAt: new Date(),
        },
      });
      this.logger.log(
        `Bulk KYC reminder campaign completed id=${campaignId} email=${emailSentCount} inApp=${inAppSentCount} failed=${failedCount}`,
      );
    } catch (error: any) {
      await this.databaseService.kycReminderCampaign.update({
        where: { id: campaignId },
        data: {
          status: KycReminderCampaignStatus.FAILED,
          emailSentCount,
          inAppSentCount,
          failedCount,
          errorMessage: error?.message || 'Campaign processing failed',
          completedAt: new Date(),
        },
      });
      this.logger.error(`Bulk KYC reminder campaign failed id=${campaignId}: ${error?.message}`);
    }
  }

  /**
   * Paginated history of bulk KYC reminder campaigns.
   */
  async getKycReminderHistory(dto: GetKycReminderHistoryDto) {
    const page = dto.page ?? 1;
    const limit = dto.limit ?? 10;
    const skip = (page - 1) * limit;

    const where: Prisma.KycReminderCampaignWhereInput = {};

    if (dto.search?.trim()) {
      const q = dto.search.trim();
      where.OR = [
        { messageTitle: { contains: q, mode: 'insensitive' } },
        { messageSnippet: { contains: q, mode: 'insensitive' } },
      ];
    }
    if (dto.targetTier) {
      where.targetTier = dto.targetTier;
    }
    if (dto.status) {
      where.status = dto.status;
    }
    if (dto.channel === 'email') {
      where.channelEmail = true;
      where.channelInApp = false;
    } else if (dto.channel === 'inApp') {
      where.channelEmail = false;
      where.channelInApp = true;
    } else if (dto.channel === 'both') {
      where.channelEmail = true;
      where.channelInApp = true;
    }
    if (dto.startDate || dto.endDate) {
      where.createdAt = {};
      if (dto.startDate) where.createdAt.gte = new Date(dto.startDate);
      if (dto.endDate) where.createdAt.lte = new Date(dto.endDate);
    }

    const [total, campaigns] = await Promise.all([
      this.databaseService.kycReminderCampaign.count({ where }),
      this.databaseService.kycReminderCampaign.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          messageTitle: true,
          messageSnippet: true,
          targetTier: true,
          channelEmail: true,
          channelInApp: true,
          recipientCount: true,
          emailSentCount: true,
          inAppSentCount: true,
          failedCount: true,
          status: true,
          errorMessage: true,
          createdAt: true,
          completedAt: true,
        },
      }),
    ]);

    return {
      campaigns: campaigns.map((c) => ({
        id: c.id,
        messageTitle: c.messageTitle,
        messageSnippet: c.messageSnippet,
        targetTier: c.targetTier,
        channels: {
          email: c.channelEmail,
          inApp: c.channelInApp,
        },
        recipients: c.recipientCount,
        emailSentCount: c.emailSentCount,
        inAppSentCount: c.inAppSentCount,
        failedCount: c.failedCount,
        status: c.status,
        errorMessage: c.errorMessage,
        dateSent: c.createdAt.toISOString(),
        completedAt: c.completedAt?.toISOString() ?? null,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  /**
   * Restrict user (AML flagging)
   */
  async restrictUser(userId: string, adminId: string, dto: RestrictUserDto) {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      include: { customer: true },
    });

    if (!user || !user.customer) {
      throw new NotFoundException('User or customer not found');
    }

    const customer = await this.databaseService.customer.update({
      where: { id: user.customer.id },
      data: {
        isAmlRestricted: true,
        amlRestrictedAt: new Date(),
        amlRestrictionReason: dto.reason,
      },
    });

    await this.logAdminAction(
      adminId,
      'USER_RESTRICTED',
      'CUSTOMER',
      customer.id,
      { userId, reason: dto.reason },
      dto.reason,
    );

    await this.cacheService.invalidateUserCache(userId);

    await this.accountRestrictionNotify.notifyUserById(userId, 'aml', dto.reason);

    return customer;
  }

  /**
   * Unrestrict user
   */
  async unrestrictUser(userId: string, adminId: string) {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      include: {
        customer: {
          include: {
            wallets: {
              select: { id: true, riskStatus: true },
            },
          },
        },
      },
    });

    if (!user || !user.customer) {
      throw new NotFoundException('User or customer not found');
    }

    const frozenWallets = (user.customer.wallets || []).filter(
      (wallet) => wallet.riskStatus === 'SOFT_FREEZE' || wallet.riskStatus === 'HARD_FREEZE',
    );

    const previousRestrictionState = {
      isAmlRestricted: user.customer.isAmlRestricted,
      amlRestrictedAt: user.customer.amlRestrictedAt,
      amlRestrictionReason: user.customer.amlRestrictionReason,
      isBalanceRestricted: user.customer.isBalanceRestricted,
      balanceRestrictedAt: user.customer.balanceRestrictedAt,
      balanceRestrictionReason: user.customer.balanceRestrictionReason,
      providerRestrictionStatus: user.customer.providerRestrictionStatus,
      walletRiskStatuses: (user.customer.wallets || []).map((wallet) => ({
        walletId: wallet.id,
        riskStatus: wallet.riskStatus,
      })),
    };

    const [customer] = await this.databaseService.$transaction([
      this.databaseService.customer.update({
        where: { id: user.customer.id },
        data: {
          isAmlRestricted: false,
          amlRestrictedAt: null,
          amlRestrictionReason: null,
          isBalanceRestricted: false,
          balanceRestrictedAt: null,
          balanceRestrictionReason: null,
          providerRestrictionStatus: null,
        },
      }),
      this.databaseService.wallet.updateMany({
        where: { customerId: user.customer.id },
        data: { riskStatus: 'NORMAL' },
      }),
    ]);

    await this.logAdminAction(adminId, 'USER_UNRESTRICTED', 'CUSTOMER', customer.id, {
      userId,
      previousRestrictionState,
      cleared: {
        isAmlRestricted: true,
        isBalanceRestricted: true,
        providerRestrictionStatus: true,
        walletFreezes: true,
        frozenWalletIds: frozenWallets.map((wallet) => wallet.id),
      },
    });

    await this.cacheService.invalidateUserCache(userId);

    return customer;
  }

  /**
   * Get pending KYC requests
   */
  async getPendingKycRequests(filters: GetKycRequestsDto) {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {
      status: KycRequestStatus.PENDING,
      ...(filters.tier && {
        customer: {
          tier: filters.tier,
        },
      }),
    };

    const [requests, total] = await Promise.all([
      this.databaseService.kycRequest.findMany({
        where,
        skip,
        take: limit,
        include: {
          customer: {
            include: {
              user: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.databaseService.kycRequest.count({ where }),
    ]);

    return {
      requests,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Approve KYC request
   */
  async approveKycRequest(requestId: string, adminId: string, dto: ApproveKycDto) {
    const request = await this.databaseService.kycRequest.findUnique({
      where: { id: requestId },
      include: { customer: true },
    });

    if (!request) {
      throw new NotFoundException('KYC request not found');
    }

    if (request.status !== KycRequestStatus.PENDING) {
      throw new BadRequestException('KYC request is not pending');
    }

    // Update request status
    const updatedRequest = await this.databaseService.kycRequest.update({
      where: { id: requestId },
      data: {
        status: KycRequestStatus.APPROVED,
        adminId,
        decidedAt: new Date(),
        reason: dto.notes,
      },
    });

    // Update customer tier if needed (based on request tier)
    if (request.requestedTier && request.requestedTier !== request.customer.tier) {
      await this.databaseService.customer.update({
        where: { id: request.customer.id },
        data: {
          tier: request.requestedTier,
        },
      });
    }

    await this.logAdminAction(
      adminId,
      'KYC_APPROVED',
      'KYC_REQUEST',
      requestId,
      { customerId: request.customer.id, tier: request.requestedTier, notes: dto.notes },
      dto.notes,
    );

    return updatedRequest;
  }

  /**
   * Reject KYC request
   */
  async rejectKycRequest(requestId: string, adminId: string, dto: RejectKycDto) {
    const request = await this.databaseService.kycRequest.findUnique({
      where: { id: requestId },
    });

    if (!request) {
      throw new NotFoundException('KYC request not found');
    }

    if (request.status !== KycRequestStatus.PENDING) {
      throw new BadRequestException('KYC request is not pending');
    }

    const updatedRequest = await this.databaseService.kycRequest.update({
      where: { id: requestId },
      data: {
        status: KycRequestStatus.REJECTED,
        adminId,
        decidedAt: new Date(),
        reason: dto.reason,
      },
    });

    await this.logAdminAction(adminId, 'KYC_REJECTED', 'KYC_REQUEST', requestId, { reason: dto.reason }, dto.reason);

    return updatedRequest;
  }

  /**
   * Approve Tier 3 after manual address verification. Customer must be Tier_3 with tier3UpgradeStatus PENDING.
   */
  async promoteCustomerToTier3(customerId: string, adminId: string, dto?: ApproveKycDto) {
    const customer = await this.databaseService.customer.findUnique({
      where: { id: customerId },
      select: { id: true, userId: true, tier: true, tier3UpgradeStatus: true },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    if (customer.tier !== KycTier.Tier_3) {
      throw new BadRequestException('Customer must have submitted Tier 3 upgrade before approval');
    }

    if (customer.tier3UpgradeStatus === Tier3UpgradeStatus.COMPLETED) {
      return this.finalizeCustomerTier3(customerId, adminId, {
        action: 'CUSTOMER_TIER3_APPROVED',
        notes: dto?.notes,
        partnerKycAudit: null,
        skipPartnerFetch: true,
      });
    }

    if (customer.tier3UpgradeStatus !== Tier3UpgradeStatus.PENDING) {
      throw new BadRequestException('Customer does not have a pending Tier 3 upgrade to approve');
    }

    let partnerKycAudit: unknown = null;
    try {
      partnerKycAudit = await this.customerKycService.fetchPartnerAccountKycStatus(customerId);
    } catch (err) {
      this.logger.warn(
        `approve-tier-3: partner KYC status fetch failed for ${customerId}: ${(err as Error).message}`,
      );
    }

    return this.finalizeCustomerTier3(customerId, adminId, {
      action: 'CUSTOMER_TIER3_APPROVED',
      notes: dto?.notes,
      partnerKycAudit,
    });
  }

  /**
   * Reverse Tier 3 approval — return customer to Tier 3 PENDING (DB-only) so admin can re-approve.
   */
  async reverseCustomerTier3(customerId: string, adminId: string, dto?: ApproveKycDto) {
    const customer = await this.databaseService.customer.findUnique({
      where: { id: customerId },
      select: { id: true, userId: true, tier: true, tier3UpgradeStatus: true },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    if (customer.tier !== KycTier.Tier_3 || customer.tier3UpgradeStatus !== Tier3UpgradeStatus.COMPLETED) {
      throw new BadRequestException('Customer does not have a completed Tier 3 upgrade to reverse');
    }

    const updated = await this.databaseService.customer.update({
      where: { id: customerId },
      data: {
        tier: KycTier.Tier_3,
        tier3UpgradeStatus: Tier3UpgradeStatus.PENDING,
        providerTierCode: 3,
      },
    });

    await this.databaseService.addressVerification.updateMany({
      where: { customerId },
      data: {
        verified: false,
        providerStatus: 'PENDING',
      },
    });

    if (customer.userId) {
      await this.cacheService.invalidateUserCache(customer.userId);
    }

    await this.logAdminAction(
      adminId,
      'CUSTOMER_TIER3_REVERSED',
      'CUSTOMER',
      customerId,
      {
        tier: updated.tier,
        tier3UpgradeStatus: updated.tier3UpgradeStatus,
        providerTierCode: updated.providerTierCode,
        notes: dto?.notes,
      },
      dto?.notes,
    );

    this.logger.log(
      `CUSTOMER_TIER3_REVERSED adminId=${adminId} customerId=${customerId} tier=${updated.tier} tier3=${updated.tier3UpgradeStatus}`,
    );

    return {
      ...updated,
      hasTier3Benefits: hasTier3Benefits(updated),
    };
  }

  /**
   * Force-complete Tier 3 after provider-side upgrade (e.g. address verification email).
   * Sets tier/provider fields, clears balance-cap blocks, and unlocks Tier 3 benefits.
   */
  async completeCustomerTier3(customerId: string, adminId: string, dto?: ApproveKycDto) {
    const customer = await this.databaseService.customer.findUnique({
      where: { id: customerId },
      select: { id: true, userId: true, tier: true, tier3UpgradeStatus: true },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    if (customer.tier3UpgradeStatus === Tier3UpgradeStatus.COMPLETED && customer.tier === KycTier.Tier_3) {
      return this.finalizeCustomerTier3(customerId, adminId, {
        action: 'CUSTOMER_TIER3_COMPLETED',
        notes: dto?.notes,
        partnerKycAudit: null,
        skipPartnerFetch: true,
        idempotent: true,
      });
    }

    let partnerKycAudit: unknown = null;
    try {
      partnerKycAudit = await this.customerKycService.fetchPartnerAccountKycStatus(customerId);
    } catch (err) {
      this.logger.warn(
        `complete-tier-3: partner KYC status fetch failed for ${customerId}: ${(err as Error).message}`,
      );
    }

    return this.finalizeCustomerTier3(customerId, adminId, {
      action: 'CUSTOMER_TIER3_COMPLETED',
      notes: dto?.notes,
      partnerKycAudit,
      forceTierFields: true,
    });
  }

  private async finalizeCustomerTier3(
    customerId: string,
    adminId: string,
    options: {
      action: string;
      notes?: string;
      partnerKycAudit: unknown;
      skipPartnerFetch?: boolean;
      forceTierFields?: boolean;
      idempotent?: boolean;
    },
  ) {
    const existing = await this.databaseService.customer.findUnique({
      where: { id: customerId },
      select: {
        userId: true,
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

    const now = new Date();
    const tierFields = options.forceTierFields
      ? {
          tier: KycTier.Tier_3,
          providerTierCode: 3,
          tier3UpgradeStatus: Tier3UpgradeStatus.COMPLETED,
          tier2AddressVerificationStatus: 'COMPLETED',
        }
      : {
          tier3UpgradeStatus: Tier3UpgradeStatus.COMPLETED,
          tier2AddressVerificationStatus: 'COMPLETED',
        };

    const updated = await this.databaseService.customer.update({
      where: { id: customerId },
      data: {
        ...tierFields,
        isBalanceRestricted: false,
        balanceRestrictionReason: null,
        balanceRestrictedAt: null,
      },
    });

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

    if (existing?.userId) {
      await this.cacheService.invalidateUserCache(existing.userId);
    }

    if (!options.idempotent) {
      await this.logAdminAction(
        adminId,
        options.action,
        'CUSTOMER',
        customerId,
        {
          tier: updated.tier,
          tier3UpgradeStatus: updated.tier3UpgradeStatus,
          providerTierCode: updated.providerTierCode,
          balanceRestrictionCleared: true,
          partnerKyc: options.partnerKycAudit,
          notes: options.notes,
        },
        options.notes,
      );
    }

    this.logger.log(
      `${options.action} adminId=${adminId} customerId=${customerId} tier=${updated.tier} tier3=${updated.tier3UpgradeStatus}`,
    );

    const shouldSendTier3Email =
      !options.idempotent &&
      existing?.tier3UpgradeStatus !== Tier3UpgradeStatus.COMPLETED &&
      Boolean(existing?.user?.email);

    if (shouldSendTier3Email && existing?.user) {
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

    return {
      ...updated,
      hasTier3Benefits: hasTier3Benefits(updated),
    };
  }

  async getPartnerKycStatusForCustomer(customerId: string) {
    const data = await this.customerKycService.fetchPartnerAccountKycStatus(customerId);
    if (!data) {
      throw new BadRequestException('Wallet account not found; cannot fetch partner KYC status.');
    }
    return { partnerKyc: data };
  }

  /**
   * Get transaction analytics summary
   * Returns aggregated metrics: total wallet balance, total withdrawn, and total received
   * Results are cached for 5 minutes to reduce database load (only for all-time queries)
   *
   * @param filters Optional date range filters (startDate, endDate)
   */
  async getTransactionAnalyticsSummary(filters?: TransactionAnalyticsDto) {
    // Build date range filter for transactions
    const dateFilter: any = {};
    if (filters?.startDate || filters?.endDate) {
      dateFilter.createdAt = {};
      if (filters.startDate) {
        dateFilter.createdAt.gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        // Set end date to end of day (23:59:59.999)
        const endDate = new Date(filters.endDate);
        endDate.setHours(23, 59, 59, 999);
        dateFilter.createdAt.lte = endDate;
      }
    }

    // Build cache key (include date range if provided, or use default for all-time)
    const cacheKey =
      filters?.startDate || filters?.endDate
        ? `${this.CACHE_KEY}:${filters.startDate || 'all'}:${filters.endDate || 'all'}`
        : this.CACHE_KEY;

    // Only use cache for all-time queries (no date filters)
    if (!filters?.startDate && !filters?.endDate) {
      const cached = await this.cacheService.get<any>(cacheKey);
      if (cached) {
        this.logger.log('Transaction analytics summary retrieved from cache');
        return {
          ...cached,
          cached: true,
        };
      }
    }

    // Build transaction where clauses with date filters
    const withdrawnWhere = {
      type: TransactionType.PAYOUT,
      direction: TransactionDirection.DEBIT,
      status: TransactionStatus.SUCCESS,
      ...dateFilter,
    };

    const receivedWhere = {
      type: TransactionType.INFLOW,
      direction: TransactionDirection.CREDIT,
      status: TransactionStatus.SUCCESS,
      ...dateFilter,
    };

    const sevenDaysAgoDate = new Date();
    sevenDaysAgoDate.setDate(sevenDaysAgoDate.getDate() - 7);
    sevenDaysAgoDate.setHours(0, 0, 0, 0);

    const [
      walletBalanceResult,
      withdrawnResult,
      receivedResult,
      _walletBalance7DaysAgo,
      withdrawn7DaysAgo,
      received7DaysAgo,
    ] = await Promise.all([
      this.databaseService.wallet.aggregate({
        _sum: { availableBalance: true },
      }),
      this.databaseService.transaction.aggregate({
        where: withdrawnWhere,
        _sum: { amount: true },
      }),
      this.databaseService.transaction.aggregate({
        where: receivedWhere,
        _sum: { amount: true },
      }),
      // Wallet balance 7 days ago approximation: sum of wallet snapshots isn't tracked;
      // compare current balance vs balance from transactions net change (use same value for stable metric)
      this.databaseService.wallet.aggregate({
        _sum: { availableBalance: true },
      }),
      this.databaseService.transaction.aggregate({
        where: {
          ...withdrawnWhere,
          createdAt: { lt: sevenDaysAgoDate },
        },
        _sum: { amount: true },
      }),
      this.databaseService.transaction.aggregate({
        where: {
          ...receivedWhere,
          createdAt: { lt: sevenDaysAgoDate },
        },
        _sum: { amount: true },
      }),
    ]);

    const calculateGrowth = (current: number, previous: number): number => {
      if (previous === 0) return current > 0 ? 100 : 0;
      return Number((((current - previous) / previous) * 100).toFixed(1));
    };

    const totalWalletBalance = walletBalanceResult._sum.availableBalance || new Decimal(0);
    const totalWithdrawn = withdrawnResult._sum.amount || new Decimal(0);
    const totalReceived = receivedResult._sum.amount || new Decimal(0);

    const withdrawnPrev = withdrawn7DaysAgo._sum.amount || new Decimal(0);
    const receivedPrev = received7DaysAgo._sum.amount || new Decimal(0);

    const withdrawnCurrent = Number(totalWithdrawn.toString());
    const withdrawnPrevious = Number(withdrawnPrev.toString());
    const receivedCurrent = Number(totalReceived.toString());
    const receivedPrevious = Number(receivedPrev.toString());

    const totalWithdrawnGrowth = calculateGrowth(withdrawnCurrent, withdrawnPrevious);
    const totalReceivedGrowth = calculateGrowth(receivedCurrent, receivedPrevious);
    // Wallet balance growth: compare all-time received growth as proxy since historical wallet snapshots unavailable
    const totalWalletBalanceGrowth = totalReceivedGrowth;

    // Generate chart data - default to last 7 days if no date filters provided
    let chartData: Array<{ date: string; amount: string; count: number }> = [];

    // Determine date range for chart data
    const chartStartDate = filters?.startDate
      ? new Date(filters.startDate)
      : (() => {
          const date = new Date();
          date.setDate(date.getDate() - 7);
          date.setHours(0, 0, 0, 0);
          return date;
        })();

    const chartEndDate = filters?.endDate
      ? (() => {
          const date = new Date(filters.endDate);
          date.setHours(23, 59, 59, 999);
          return date;
        })()
      : new Date();

    // Fetch all successful transactions for chart data
    const chartTransactions = await this.databaseService.transaction.findMany({
      where: {
        status: TransactionStatus.SUCCESS,
        createdAt: {
          gte: chartStartDate,
          lte: chartEndDate,
        },
      },
      select: {
        amount: true,
        createdAt: true,
      },
    });

    // Group transactions by date
    const transactionsByDate = new Map<string, { amount: Decimal; count: number }>();

    chartTransactions.forEach((tx) => {
      const dateKey = tx.createdAt.toISOString().split('T')[0]; // YYYY-MM-DD format
      const existing = transactionsByDate.get(dateKey);

      if (existing) {
        existing.amount = existing.amount.plus(tx.amount);
        existing.count += 1;
      } else {
        transactionsByDate.set(dateKey, {
          amount: tx.amount,
          count: 1,
        });
      }
    });

    // Convert to array and sort by date
    chartData = Array.from(transactionsByDate.entries())
      .map(([date, data]) => ({
        date,
        amount: data.amount.toString(),
        count: data.count,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const result = {
      totalWalletBalance: totalWalletBalance.toString(),
      totalWithdrawn: totalWithdrawn.toString(),
      totalReceived: totalReceived.toString(),
      totalWalletBalanceGrowth,
      totalWithdrawnGrowth,
      totalReceivedGrowth,
      chartData,
      cached: false,
      timestamp: new Date().toISOString(),
      ...(filters?.startDate && { startDate: filters.startDate }),
      ...(filters?.endDate && { endDate: filters.endDate }),
    };

    if (!filters?.startDate && !filters?.endDate) {
      await this.cacheService.set(
        cacheKey,
        {
          totalWalletBalance: result.totalWalletBalance,
          totalWithdrawn: result.totalWithdrawn,
          totalReceived: result.totalReceived,
          totalWalletBalanceGrowth: result.totalWalletBalanceGrowth,
          totalWithdrawnGrowth: result.totalWithdrawnGrowth,
          totalReceivedGrowth: result.totalReceivedGrowth,
          timestamp: result.timestamp,
        },
        this.CACHE_TTL,
      );
      this.logger.log('Transaction analytics summary calculated and cached');
    } else {
      this.logger.log(
        `Transaction analytics summary calculated for date range: ${filters.startDate || 'all'} to ${filters.endDate || 'all'}`,
      );
    }

    return result;
  }

  /**
   * Get dashboard overview metrics
   * Returns: Total Users, Verified Users, Total Events, Active Events, Revenue, pending KYC requests count
   * Includes growth percentages comparing last 7 days vs previous 7 days
   */
  async getDashboardMetrics() {
    // Calculate date ranges for growth calculations
    const now = new Date();
    const sevenDaysAgo = new Date(now);
    sevenDaysAgo.setDate(now.getDate() - 7);
    sevenDaysAgo.setHours(0, 0, 0, 0);

    // Execute parallel queries for optimal performance
    const [
      totalUsers,
      verifiedUsers,
      totalEvents,
      activeEvents,
      pendingKycRequests,
      // All-time revenue from AdminFee
      allTimeRevenueResult,
      // Growth period data - total counts 7 days ago
      totalUsers7DaysAgo,
      totalEvents7DaysAgo,
      totalRevenue7DaysAgo,
    ] = await Promise.all([
      // Total Users - count ALL users (current)
      this.databaseService.user.count(),
      // Verified Users - count only verified users
      this.databaseService.user.count({
        where: {
          isVerified: true,
        },
      }),
      // Total Events (current)
      this.databaseService.event.count(),
      // Active Events (LIVE status)
      this.databaseService.event.count({
        where: {
          status: 'LIVE',
        },
      }),
      // Pending KYC: Tier 1/2/3 users with incomplete KYC at their current tier
      this.databaseService.user.count({
        where: buildPendingKycUserWhere(),
      }),
      // All-time Revenue from AdminFee (status = COLLECTED)
      this.databaseService.adminFee.aggregate({
        where: {
          status: 'COLLECTED',
        },
        _sum: {
          amount: true,
        },
      }),
      // Total Users 7 days ago (users created before 7 days ago)
      this.databaseService.user.count({
        where: {
          createdAt: {
            lt: sevenDaysAgo,
          },
        },
      }),
      // Total Events 7 days ago (events created before 7 days ago)
      this.databaseService.event.count({
        where: {
          createdAt: {
            lt: sevenDaysAgo,
          },
        },
      }),
      // Total Revenue 7 days ago (AdminFee collected before 7 days ago)
      this.databaseService.adminFee.aggregate({
        where: {
          status: 'COLLECTED',
          createdAt: {
            lt: sevenDaysAgo,
          },
        },
        _sum: {
          amount: true,
        },
      }),
    ]);

    // Calculate growth percentages
    // Growth compares current total vs total 7 days ago
    const calculateGrowth = (current: number, previous: number): number => {
      if (previous === 0) {
        return current > 0 ? 100 : 0;
      }
      return Number((((current - previous) / previous) * 100).toFixed(1));
    };

    // Total Users Growth: current total vs total 7 days ago
    const totalUsersGrowth = calculateGrowth(totalUsers, totalUsers7DaysAgo);

    // Total Events Growth: current total vs total 7 days ago
    const totalEventsGrowth = calculateGrowth(totalEvents, totalEvents7DaysAgo);

    // Revenue Growth: current total revenue vs total revenue 7 days ago
    // Current: Sum of all AdminFee with status='COLLECTED' (all time)
    // 7 days ago: Sum of all AdminFee with status='COLLECTED' that were created before 7 days ago
    const totalRevenue7DaysAgoAmount = totalRevenue7DaysAgo._sum.amount || new Decimal(0);
    const currentTotalRevenue = allTimeRevenueResult._sum.amount || new Decimal(0);

    // Convert to numbers for comparison (handle Decimal type properly)
    const currentAmount =
      currentTotalRevenue instanceof Decimal
        ? Number(currentTotalRevenue.toString())
        : Number(currentTotalRevenue) || 0;
    const previousAmount =
      totalRevenue7DaysAgoAmount instanceof Decimal
        ? Number(totalRevenue7DaysAgoAmount.toString())
        : Number(totalRevenue7DaysAgoAmount) || 0;

    // Calculate growth: if same, should be 0%; negative only if fees were reversed/refunded
    // Current = sum of all COLLECTED fees (all time)
    // Previous = sum of COLLECTED fees created before 7 days ago
    // If they're equal, growth = 0%
    const revenueGrowth = calculateGrowth(currentAmount, previousAmount);

    const allTimeRevenue = allTimeRevenueResult._sum.amount || new Decimal(0);

    return {
      totalUsers,
      totalUsersGrowth,
      verifiedUsers,
      totalEvents,
      totalEventsGrowth,
      activeEvents,
      pendingKyc: pendingKycRequests,
      revenue: allTimeRevenue.toString(), // All-time AdminFee total in Naira
      revenueGrowth,
      totalSprayers: 0, // TODO: Calculate from sprays if needed
      totalAttendees: 0, // TODO: Calculate from event participants if needed
    };
  }

  /**
   * Get AML alerts with filtering and pagination
   */
  async getAlerts(filters: GetAlertsDto) {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {};

    if (filters.severity) {
      where.severity = filters.severity;
    }

    if (filters.status) {
      where.status = filters.status;
    }

    if (filters.eventType) {
      where.eventType = filters.eventType;
    }

    if (filters.walletId) {
      where.walletId = filters.walletId;
    }

    if (filters.customerId) {
      where.customerId = filters.customerId;
    }

    if (filters.startDate || filters.endDate) {
      where.createdAt = {};
      if (filters.startDate) {
        where.createdAt.gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        const endDate = new Date(filters.endDate);
        endDate.setHours(23, 59, 59, 999);
        where.createdAt.lte = endDate;
      }
    }

    const [alerts, total] = await Promise.all([
      this.databaseService.amlAlert.findMany({
        where,
        skip,
        take: limit,
        include: {
          wallet: {
            select: {
              id: true,
              virtualAccountNumber: true,
              customer: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  emailAddress: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.databaseService.amlAlert.count({ where }),
    ]);

    return {
      alerts: alerts.map((alert) => ({
        id: alert.id,
        eventType: alert.eventType,
        severity: alert.severity,
        status: alert.status,
        walletId: alert.walletId,
        transactionId: alert.transactionId,
        sprayId: alert.sprayId,
        customerId: alert.customerId,
        userId: alert.userId,
        eventId: alert.eventId,
        details: alert.details,
        context: alert.context,
        reviewedBy: alert.reviewedBy,
        reviewedAt: alert.reviewedAt,
        resolutionNotes: alert.resolutionNotes,
        createdAt: alert.createdAt,
        updatedAt: alert.updatedAt,
        wallet: alert.wallet,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get alert by ID
   */
  async getAlertById(alertId: string) {
    const alert = await this.databaseService.amlAlert.findUnique({
      where: { id: alertId },
      include: {
        wallet: {
          include: {
            customer: {
              include: {
                user: {
                  select: {
                    id: true,
                    email: true,
                    firstName: true,
                    lastName: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!alert) {
      throw new NotFoundException('Alert not found');
    }

    return alert;
  }

  /**
   * Update alert status
   */
  async updateAlertStatus(alertId: string, adminId: string, dto: UpdateAlertStatusDto) {
    const alert = await this.databaseService.amlAlert.findUnique({
      where: { id: alertId },
    });

    if (!alert) {
      throw new NotFoundException('Alert not found');
    }

    const updatedAlert = await this.databaseService.amlAlert.update({
      where: { id: alertId },
      data: {
        status: dto.status as AlertStatus,
        reviewedBy: adminId,
        reviewedAt: new Date(),
        resolutionNotes: dto.resolutionNotes,
      },
    });

    this.logger.log(`Alert ${alertId} status updated to ${dto.status} by admin ${adminId}`);
    return updatedAlert;
  }

  /**
   * Get alert statistics
   */
  async getAlertStats() {
    const [total, pending, reviewed, resolved, dismissed] = await Promise.all([
      this.databaseService.amlAlert.count(),
      this.databaseService.amlAlert.count({ where: { status: AlertStatus.PENDING } }),
      this.databaseService.amlAlert.count({ where: { status: AlertStatus.REVIEWED } }),
      this.databaseService.amlAlert.count({ where: { status: AlertStatus.RESOLVED } }),
      this.databaseService.amlAlert.count({ where: { status: AlertStatus.DISMISSED } }),
    ]);

    // Get counts by severity
    const [critical, high, medium, low] = await Promise.all([
      this.databaseService.amlAlert.count({ where: { severity: 'CRITICAL' } }),
      this.databaseService.amlAlert.count({ where: { severity: 'HIGH' } }),
      this.databaseService.amlAlert.count({ where: { severity: 'MEDIUM' } }),
      this.databaseService.amlAlert.count({ where: { severity: 'LOW' } }),
    ]);

    // Get pending counts by severity
    const [pendingCritical, pendingHigh, pendingMedium, pendingLow] = await Promise.all([
      this.databaseService.amlAlert.count({
        where: { status: AlertStatus.PENDING, severity: 'CRITICAL' },
      }),
      this.databaseService.amlAlert.count({
        where: { status: AlertStatus.PENDING, severity: 'HIGH' },
      }),
      this.databaseService.amlAlert.count({
        where: { status: AlertStatus.PENDING, severity: 'MEDIUM' },
      }),
      this.databaseService.amlAlert.count({
        where: { status: AlertStatus.PENDING, severity: 'LOW' },
      }),
    ]);

    return {
      total,
      pending,
      reviewed,
      resolved,
      dismissed,
      bySeverity: {
        CRITICAL: critical,
        HIGH: high,
        MEDIUM: medium,
        LOW: low,
      },
      pendingBySeverity: {
        CRITICAL: pendingCritical,
        HIGH: pendingHigh,
        MEDIUM: pendingMedium,
        LOW: pendingLow,
      },
    };
  }

  // =====================
  // AUDIT LOGS
  // =====================

  /**
   * Get admin action logs with filtering and pagination
   */
  async getActionLogs(filters: GetActionLogsDto) {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {};
    if (filters.adminId) where.adminId = filters.adminId;
    if (filters.actionType) {
      where.actionType = { equals: filters.actionType, mode: 'insensitive' };
    }
    if (filters.targetType) {
      where.targetType = { equals: filters.targetType, mode: 'insensitive' };
    }
    if (filters.targetId) where.targetId = filters.targetId;

    if (filters.startDate || filters.endDate) {
      where.createdAt = {};
      if (filters.startDate) where.createdAt.gte = new Date(filters.startDate);
      if (filters.endDate) {
        const endDate = new Date(filters.endDate);
        endDate.setHours(23, 59, 59, 999);
        where.createdAt.lte = endDate;
      }
    }

    const [logs, total] = await Promise.all([
      this.databaseService.adminActionLog.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          admin: {
            select: {
              id: true,
              email: true,
              role: true,
            },
          },
        },
      }),
      this.databaseService.adminActionLog.count({ where }),
    ]);

    return {
      logs,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Export admin action logs as CSV
   */
  async exportActionLogsCSV(
    filters: GetActionLogsDto,
    adminId?: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const where: any = {};
    if (filters.adminId) where.adminId = filters.adminId;
    if (filters.actionType) {
      where.actionType = { equals: filters.actionType, mode: 'insensitive' };
    }
    if (filters.targetType) {
      where.targetType = { equals: filters.targetType, mode: 'insensitive' };
    }
    if (filters.targetId) where.targetId = filters.targetId;

    if (filters.startDate || filters.endDate) {
      where.createdAt = {};
      if (filters.startDate) where.createdAt.gte = new Date(filters.startDate);
      if (filters.endDate) {
        const endDate = new Date(filters.endDate);
        endDate.setHours(23, 59, 59, 999);
        where.createdAt.lte = endDate;
      }
    }

    // Use streaming to avoid loading all logs into memory
    // Limit to 100,000 records max to prevent memory issues
    const MAX_EXPORT_RECORDS = 100000;

    return new Promise(async (resolve, reject) => {
      const chunks: Buffer[] = [];
      const rows: any[] = [];

      // Add header row
      rows.push([
        'Date',
        'Time',
        'Admin Email',
        'Admin Role',
        'Action Type',
        'Target Type',
        'Target ID',
        'Reason',
        'Details',
      ]);

      try {
        let skip = 0;
        const batchSize = 1000; // Process in batches
        let totalProcessed = 0;

        while (totalProcessed < MAX_EXPORT_RECORDS) {
          const logs = await this.databaseService.adminActionLog.findMany({
            where,
            skip,
            take: batchSize,
            orderBy: { createdAt: 'desc' },
            select: {
              createdAt: true,
              actionType: true,
              targetType: true,
              targetId: true,
              reason: true,
              details: true,
              admin: {
                select: {
                  email: true,
                  role: true,
                },
              },
            },
          });

          if (logs.length === 0) break;

          // Add batch rows
          for (const log of logs) {
            const date = new Date(log.createdAt);
            const dateStr = date.toISOString().split('T')[0];
            const timeStr = date.toTimeString().split(' ')[0];

            rows.push([
              dateStr,
              timeStr,
              log.admin.email || '',
              log.admin.role || '',
              log.actionType || '',
              log.targetType || '',
              log.targetId || '',
              log.reason || '',
              log.details ? JSON.stringify(log.details) : '',
            ]);
          }

          totalProcessed += logs.length;
          skip += batchSize;

          // If we got fewer records than batch size, we're done
          if (logs.length < batchSize) break;
        }

        // Convert to CSV using fast-csv (now with limited rows)
        const stream = csv.write(rows, { headers: false });

        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', async () => {
          const buffer = Buffer.concat(chunks);
          const filename =
            filters.startDate && filters.endDate
              ? `admin-action-logs-${filters.startDate.split('T')[0]}-to-${filters.endDate.split('T')[0]}.csv`
              : 'admin-action-logs-all.csv';
          const recordCount = Math.max(0, rows.length - 1);
          if (adminId) {
            try {
              await this.logAdminAction(adminId, 'ADMIN_EXPORT', 'EXPORT', 'action_logs', {
                filename,
                filters,
                recordCount,
              });
            } catch (logError) {
              this.logger.warn(`Failed to log ADMIN_EXPORT for action_logs: ${logError}`);
            }
          }
          resolve({ buffer, filename });
        });
        stream.on('error', (error) => {
          reject(error);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  // =====================
  // ADMIN MANAGEMENT
  // =====================

  /**
   * Invite a new admin user
   */
  async inviteAdmin(dto: InviteAdminDto, inviterId: string) {
    // Check if an active admin with this email already exists
    const existingAdmin = await this.databaseService.admin.findUnique({
      where: { email: dto.email },
    });

    if (existingAdmin?.isActive) {
      throw new ConflictException('An admin with this email already exists');
    }

    // Check if there's a pending invite for this email
    const existingInvite = await this.databaseService.adminInvite.findUnique({
      where: { email: dto.email },
    });

    if (existingInvite && !existingInvite.accepted && new Date() < existingInvite.expiresAt) {
      throw new ConflictException('An active invite already exists for this email');
    }

    // Get inviter details for email
    const inviter = await this.databaseService.admin.findUnique({
      where: { id: inviterId },
      select: { email: true },
    });

    // Generate invite token
    const token = this.generateInviteToken();
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7); // 7 days expiry

    // Reuse expired/accepted invite row for the same email (email is unique), or create new
    const invite = existingInvite
      ? await this.databaseService.adminInvite.update({
          where: { id: existingInvite.id },
          data: {
            token,
            role: dto.role,
            invitedBy: inviterId,
            expiresAt,
            accepted: false,
            usedAt: null,
          },
        })
      : await this.databaseService.adminInvite.create({
          data: {
            email: dto.email,
            token,
            role: dto.role,
            invitedBy: inviterId,
            expiresAt,
          },
        });

    // Log admin action
    await this.logAdminAction(inviterId, 'ADMIN_INVITED', 'ADMIN_INVITE', invite.id, {
      email: dto.email,
      role: dto.role,
      reactivatingInactiveAdmin: !!existingAdmin && !existingAdmin.isActive,
    });

    // Generate invite link
    const adminPortalUrl = process.env.ADMIN_PORTAL_URL || process.env.FRONTEND_URL || 'http://localhost:3000';
    const inviteLink = `${adminPortalUrl}/accept-invite?token=${token}`;

    // Send invite email
    try {
      await this.emailService.sendAdminInviteEmail(dto.email, {
        inviteLink,
        role: dto.role,
        expiresAt: invite.expiresAt,
        inviterEmail: inviter?.email,
      });
      this.logger.log(`Admin invite email sent to ${dto.email}`);
    } catch (error: any) {
      this.logger.error(`Failed to send admin invite email to ${dto.email}:`, error.message);
      // Continue even if email fails - invite is still created
      // In production, you might want to handle this differently
    }

    return {
      id: invite.id,
      email: invite.email,
      role: invite.role,
      expiresAt: invite.expiresAt,
      // Only return token in development mode for testing
      token: process.env.NODE_ENV === 'development' ? token : undefined,
      message: 'Invite created successfully. Invitation email sent.',
    };
  }

  /**
   * Accept admin invite and create admin account
   */
  async acceptInvite(dto: AcceptInviteDto) {
    // Find invite by token
    const invite = await this.databaseService.adminInvite.findUnique({
      where: { token: dto.token },
      include: { inviter: { select: { email: true, role: true } } },
    });

    if (!invite) {
      throw new NotFoundException('Invalid invite token');
    }

    // Check if invite is already used
    if (invite.accepted || invite.usedAt) {
      throw new BadRequestException('This invite has already been used');
    }

    // Check if invite is expired
    if (new Date() > invite.expiresAt) {
      throw new BadRequestException('This invite has expired');
    }

    const existingAdmin = await this.databaseService.admin.findUnique({
      where: { email: invite.email },
    });

    if (existingAdmin?.isActive) {
      throw new ConflictException('An admin with this email already exists');
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(dto.password, 10);

    // Reactivate inactive admin, or create a new admin row
    const admin = existingAdmin
      ? await this.databaseService.admin.update({
          where: { id: existingAdmin.id },
          data: {
            password: hashedPassword,
            role: invite.role,
            isActive: true,
            failedLoginAttempts: 0,
            lockedUntil: null,
            passwordResetToken: null,
            passwordResetTokenExpiresAt: null,
            twoFactorEnabled: false,
            twoFactorSecret: null,
            twoFactorEnabledAt: null,
          },
        })
      : await this.databaseService.admin.create({
          data: {
            email: invite.email,
            password: hashedPassword,
            role: invite.role,
            isActive: true,
          },
        });

    // Mark invite as used
    await this.databaseService.adminInvite.update({
      where: { id: invite.id },
      data: {
        accepted: true,
        usedAt: new Date(),
      },
    });

    // Log admin action
    await this.logAdminAction(admin.id, 'ADMIN_CREATED', 'ADMIN', admin.id, {
      email: admin.email,
      role: admin.role,
      viaInvite: true,
      reactivated: !!existingAdmin,
    });

    this.logger.log(
      existingAdmin
        ? `Admin account reactivated via invite: ${admin.email}`
        : `Admin account created via invite: ${admin.email}`,
    );

    return {
      id: admin.id,
      email: admin.email,
      role: admin.role,
      message: 'Admin account created successfully. You can now log in.',
    };
  }

  /**
   * Cancel a pending admin invite
   */
  async cancelAdminInvite(inviteId: string, adminId: string) {
    const invite = await this.databaseService.adminInvite.findUnique({
      where: { id: inviteId },
    });

    if (!invite) {
      throw new NotFoundException('Invite not found');
    }

    if (invite.accepted) {
      throw new BadRequestException('Cannot cancel an invite that has already been accepted');
    }

    await this.databaseService.adminInvite.delete({
      where: { id: inviteId },
    });

    await this.logAdminAction(adminId, 'ADMIN_INVITE_CANCELLED', 'ADMIN_INVITE', inviteId, {
      email: invite.email,
      role: invite.role,
    });

    return { message: 'Invite cancelled successfully' };
  }

  /**
   * Get all admins with filtering and pagination
   */
  async getAdmins(filters: GetAdminsDto) {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {};

    if (filters.search) {
      where.email = {
        contains: filters.search,
        mode: 'insensitive',
      };
    }

    if (filters.role) {
      where.role = filters.role;
    }

    if (filters.isActive !== undefined) {
      where.isActive = filters.isActive;
    }

    const [admins, total] = await Promise.all([
      this.databaseService.admin.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          email: true,
          role: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      this.databaseService.admin.count({ where }),
    ]);

    return {
      admins,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get admin by ID
   */
  async getAdminById(adminId: string) {
    const admin = await this.databaseService.admin.findUnique({
      where: { id: adminId },
      select: {
        id: true,
        email: true,
        role: true,
        isActive: true,
        lastLoginAt: true,
        failedLoginAttempts: true,
        lockedUntil: true,
        createdAt: true,
        updatedAt: true,
        sentInvites: {
          select: {
            id: true,
            email: true,
            role: true,
            accepted: true,
            expiresAt: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: 10,
        },
      },
    });

    if (!admin) {
      throw new NotFoundException('Admin not found');
    }

    return admin;
  }

  /**
   * Update admin
   */
  async updateAdmin(adminId: string, dto: UpdateAdminDto, updaterId: string) {
    const admin = await this.databaseService.admin.findUnique({
      where: { id: adminId },
    });

    if (!admin) {
      throw new NotFoundException('Admin not found');
    }

    // Prevent self-deactivation
    if (adminId === updaterId && dto.isActive === false) {
      throw new BadRequestException('You cannot deactivate your own account');
    }

    const updatedAdmin = await this.databaseService.admin.update({
      where: { id: adminId },
      data: {
        ...(dto.role && { role: dto.role }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
      },
    });

    // Log admin action
    await this.logAdminAction(updaterId, 'ADMIN_UPDATED', 'ADMIN', adminId, {
      changes: dto,
    });

    const { password, ...adminWithoutPassword } = updatedAdmin;
    return adminWithoutPassword;
  }

  /**
   * Deactivate admin (soft delete)
   */
  async deactivateAdmin(adminId: string, deactivatorId: string) {
    const admin = await this.databaseService.admin.findUnique({
      where: { id: adminId },
    });

    if (!admin) {
      throw new NotFoundException('Admin not found');
    }

    // Prevent self-deactivation
    if (adminId === deactivatorId) {
      throw new BadRequestException('You cannot deactivate your own account');
    }

    const updatedAdmin = await this.databaseService.admin.update({
      where: { id: adminId },
      data: { isActive: false },
    });

    // Log admin action
    await this.logAdminAction(deactivatorId, 'ADMIN_DEACTIVATED', 'ADMIN', adminId, {
      email: admin.email,
    });

    const { password, ...adminWithoutPassword } = updatedAdmin;
    return adminWithoutPassword;
  }

  /**
   * Get all roles with user counts
   */
  async getRoles() {
    const roles = Object.values(AdminRole);
    const roleStats = await Promise.all(
      roles.map(async (role) => {
        const count = await this.databaseService.admin.count({
          where: { role, isActive: true },
        });
        return { role, userCount: count };
      }),
    );

    return {
      roles: roleStats,
    };
  }

  /**
   * Get role details with assigned admins
   */
  async getRoleDetails(roleName: AdminRole, filters?: { page?: number; limit?: number }) {
    const page = filters?.page || 1;
    const limit = filters?.limit || 20;
    const skip = (page - 1) * limit;

    const [admins, total, pendingInvites] = await Promise.all([
      this.databaseService.admin.findMany({
        where: { role: roleName, isActive: true },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          email: true,
          role: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
        },
      }),
      this.databaseService.admin.count({
        where: { role: roleName, isActive: true },
      }),
      this.databaseService.adminInvite.findMany({
        where: {
          role: roleName,
          accepted: false,
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          email: true,
          role: true,
          expiresAt: true,
          createdAt: true,
        },
      }),
    ]);

    return {
      role: roleName,
      admins,
      pendingInvites,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Assign role to admin
   */
  async assignRoleToAdmin(adminId: string, role: AdminRole, assignerId: string) {
    const admin = await this.databaseService.admin.findUnique({
      where: { id: adminId },
    });

    if (!admin) {
      throw new NotFoundException('Admin not found');
    }

    const updatedAdmin = await this.databaseService.admin.update({
      where: { id: adminId },
      data: { role },
    });

    // Log admin action
    await this.logAdminAction(assignerId, 'ADMIN_ROLE_ASSIGNED', 'ADMIN', adminId, {
      email: admin.email,
      previousRole: admin.role,
      newRole: role,
    });

    const { password, ...adminWithoutPassword } = updatedAdmin;
    return adminWithoutPassword;
  }

  // =====================
  // EVENTS MANAGEMENT
  // =====================

  /**
   * Get all events with pagination and filters
   */
  async getEvents(filters: GetEventsDto) {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {};

    if (filters.includeDeleted === true) {
      where.status = EventStatus.DELETED;
    } else if (filters.includeDeleted === false) {
      where.deletedAt = null;
    }

    if (filters.status) {
      where.status = filters.status;
    }

    if (filters.categories && filters.categories.length > 0) {
      where.category = { in: filters.categories };
    }

    if (filters.hostUserId) {
      where.hostUserId = filters.hostUserId;
    }

    if (filters.startDate || filters.endDate) {
      where.startsAt = {};
      if (filters.startDate) {
        where.startsAt.gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        const endDate = new Date(filters.endDate);
        endDate.setHours(23, 59, 59, 999);
        where.startsAt.lte = endDate;
      }
    }

    if (filters.search) {
      const search = filters.search.trim();
      where.OR = [
        { title: { contains: search, mode: 'insensitive' } },
        { code: { contains: search, mode: 'insensitive' } },
        { hostUserId: search },
        { hostUser: { id: search } },
        { hostUser: { firstName: { contains: search, mode: 'insensitive' } } },
        { hostUser: { lastName: { contains: search, mode: 'insensitive' } } },
        { hostUser: { email: { contains: search, mode: 'insensitive' } } },
        { hostUser: { username: { contains: search, mode: 'insensitive' } } },
      ];
    }

    const [events, total] = await Promise.all([
      this.databaseService.event.findMany({
        where,
        skip,
        take: limit,
        orderBy: { startsAt: 'desc' },
        include: {
          hostUser: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              username: true,
              phone: true,
              profilePicture: true,
            },
          },
          participants: {
            select: {
              id: true,
              role: true,
            },
          },
          sprays: {
            select: {
              id: true,
              totalAmount: true,
              sprayerWallet: {
                select: {
                  customer: {
                    select: {
                      userId: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),
      this.databaseService.event.count({ where }),
    ]);

    // Calculate stats for each event
    const eventsWithStats = events.map((event) => {
      const participantCount = event.participants.length;
      const sprayCount = event.sprays.length;
      const totalSprayed = event.sprays.reduce((sum, spray) => sum.plus(spray.totalAmount), new Decimal(0));
      const uniqueSprayers = new Set(
        event.sprays
          .map((s) => s.sprayerWallet?.customer?.userId)
          .filter((userId): userId is string => !!userId),
      ).size;

      return {
        ...event,
        startDate: event.startsAt, // Include starDate field
        participantCount,
        sprayCount,
        totalSprayed: totalSprayed.toString(),
        uniqueSprayerCount: uniqueSprayers,
        participants: undefined, // Remove detailed participants
        sprays: undefined, // Remove detailed sprays
      };
    });

    return {
      events: eventsWithStats,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Export events as CSV with filters applied
   * Uses the same filter logic as getEvents() but exports all matching records
   */
  async exportEventsCSV(
    filters: GetEventsDto,
    adminId?: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    // Build where clause (same logic as getEvents)
    const where: any = {};

    if (filters.includeDeleted === true) {
      where.status = EventStatus.DELETED;
    } else if (filters.includeDeleted === false) {
      where.deletedAt = null;
    }

    if (filters.status) {
      where.status = filters.status;
    }

    if (filters.categories && filters.categories.length > 0) {
      where.category = { in: filters.categories };
    }

    if (filters.hostUserId) {
      where.hostUserId = filters.hostUserId;
    }

    if (filters.startDate || filters.endDate) {
      where.startsAt = {};
      if (filters.startDate) {
        where.startsAt.gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        const endDate = new Date(filters.endDate);
        endDate.setHours(23, 59, 59, 999);
        where.startsAt.lte = endDate;
      }
    }

    if (filters.search) {
      const search = filters.search.trim();
      where.OR = [
        { title: { contains: search, mode: 'insensitive' } },
        { code: { contains: search, mode: 'insensitive' } },
        { hostUserId: search },
        { hostUser: { id: search } },
        { hostUser: { firstName: { contains: search, mode: 'insensitive' } } },
        { hostUser: { lastName: { contains: search, mode: 'insensitive' } } },
        { hostUser: { email: { contains: search, mode: 'insensitive' } } },
        { hostUser: { username: { contains: search, mode: 'insensitive' } } },
      ];
    }

    // Use streaming to avoid loading all events into memory
    // Limit to 100,000 records max to prevent memory issues
    const MAX_EXPORT_RECORDS = 100000;

    return new Promise(async (resolve, reject) => {
      const chunks: Buffer[] = [];
      const rows: any[] = [];

      // Add header row
      rows.push([
        'Event Name',
        'Event Code',
        'Date',
        'Revenue',
        'Attendees',
        'Status',
        'Location',
        'Category',
        'Host User',
        'Created Date',
      ]);

      try {
        let skip = 0;
        const batchSize = 1000; // Process in batches
        let totalProcessed = 0;

        while (totalProcessed < MAX_EXPORT_RECORDS) {
          const events = await this.databaseService.event.findMany({
            where,
            skip,
            take: batchSize,
            orderBy: { startsAt: 'desc' },
            include: {
              hostUser: {
                select: {
                  email: true,
                  firstName: true,
                  lastName: true,
                },
              },
              sprays: {
                select: {
                  id: true,
                  totalAmount: true,
                  sprayerWallet: {
                    select: {
                      customer: {
                        select: {
                          userId: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          });

          if (events.length === 0) break;

          // Add batch rows
          for (const event of events) {
            // Calculate stats (same logic as getEvents)
            const totalSprayed = event.sprays.reduce((sum, spray) => sum.plus(spray.totalAmount), new Decimal(0));
            const uniqueSprayers = new Set(
              event.sprays
                .map((s) => s.sprayerWallet?.customer?.userId)
                .filter((userId) => userId !== null && userId !== undefined),
            );

            // Format dates
            const eventDate = event.startsAt ? event.startsAt.toISOString().split('T')[0] : '';
            const createdDate = event.createdAt ? event.createdAt.toISOString().split('T')[0] : '';

            // Format host user name
            let hostUserName = '';
            if (event.hostUser) {
              if (event.hostUser.firstName || event.hostUser.lastName) {
                hostUserName = `${event.hostUser.firstName || ''} ${event.hostUser.lastName || ''}`.trim();
              }
              if (!hostUserName && event.hostUser.email) {
                hostUserName = event.hostUser.email;
              }
            }

            rows.push([
              event.title || '',
              event.code || '',
              eventDate,
              totalSprayed.toString(),
              uniqueSprayers.size.toString(),
              event.status || '',
              event.location || '',
              event.category || '',
              hostUserName,
              createdDate,
            ]);
          }

          totalProcessed += events.length;
          skip += batchSize;

          // If we got fewer records than batch size, we're done
          if (events.length < batchSize) break;
        }

        // Convert to CSV using fast-csv
        const stream = csv.write(rows, { headers: false });

        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', async () => {
          const buffer = Buffer.concat(chunks);
          const today = new Date().toISOString().split('T')[0];
          const filename = `events-export-${today}.csv`;
          const recordCount = Math.max(0, rows.length - 1);
          if (adminId) {
            try {
              await this.logAdminAction(adminId, 'ADMIN_EXPORT', 'EXPORT', 'events', {
                filename,
                filters,
                recordCount,
              });
            } catch (logError) {
              this.logger.warn(`Failed to log ADMIN_EXPORT for events: ${logError}`);
            }
          }
          resolve({ buffer, filename });
        });
        stream.on('error', (error) => {
          reject(error);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Get event metrics with growth percentages
   * Returns aggregated metrics for all events with 7-day growth comparisons
   */
  async getEventMetrics() {
    const now = new Date();
    const sevenDaysAgo = new Date(now);
    sevenDaysAgo.setDate(now.getDate() - 7);
    sevenDaysAgo.setHours(0, 0, 0, 0);

    // Calculate growth helper function
    const calculateGrowth = (current: number, previous: number): number => {
      if (previous === 0) {
        return current > 0 ? 100 : 0;
      }
      return Number((((current - previous) / previous) * 100).toFixed(1));
    };

    // Current metrics - ALL events
    const [
      totalEvents,
      activeEvents,
      allSprays,
      allSprays7DaysAgo,
      totalAttendees,
      totalAttendees7DaysAgo,
      totalEvents7DaysAgo,
      activeEvents7DaysAgo,
    ] =
      await Promise.all([
        // Total Events (current)
        this.databaseService.event.count({ where: { deletedAt: null } }),
        // Active Events (LIVE status)
        this.databaseService.event.count({
          where: {
            status: 'LIVE',
            deletedAt: null,
          },
        }),
        // All sprays (for total sprayed)
        this.databaseService.spray.findMany({
          select: {
            totalAmount: true,
          },
        }),
        // All sprays created before 7 days ago
        this.databaseService.spray.findMany({
          where: {
            createdAt: {
              lt: sevenDaysAgo,
            },
          },
          select: {
            totalAmount: true,
          },
        }),
        // Attendees for all non-deleted events
        this.databaseService.eventParticipant.count({
          where: {
            event: {
              deletedAt: null,
            },
          },
        }),
        // Attendees before 7 days ago (for growth comparison)
        this.databaseService.eventParticipant.count({
          where: {
            createdAt: {
              lt: sevenDaysAgo,
            },
            event: {
              deletedAt: null,
            },
          },
        }),
        // Total Events 7 days ago
        this.databaseService.event.count({
          where: {
            createdAt: {
              lt: sevenDaysAgo,
            },
            deletedAt: null,
          },
        }),
        // Active Events 7 days ago (LIVE status AND created before 7 days ago)
        this.databaseService.event.count({
          where: {
            status: 'LIVE',
            createdAt: {
              lt: sevenDaysAgo,
            },
            deletedAt: null,
          },
        }),
      ]);

    // Calculate current metrics
    // Total sprayed: sum of all spray amounts
    const totalSprayed = allSprays.reduce((sum, spray) => sum.plus(spray.totalAmount), new Decimal(0));

    // Calculate 7 days ago metrics
    const totalSprayed7DaysAgo = allSprays7DaysAgo.reduce((sum, spray) => sum.plus(spray.totalAmount), new Decimal(0));

    // Calculate growth percentages
    const totalEventsGrowth = calculateGrowth(totalEvents, totalEvents7DaysAgo);
    const activeEventsGrowth = calculateGrowth(activeEvents, activeEvents7DaysAgo);
    const totalAttendeesGrowth = calculateGrowth(totalAttendees, totalAttendees7DaysAgo);

    // Convert Decimal to number for growth calculation
    const currentSprayedAmount = Number(totalSprayed.toString());
    const previousSprayedAmount = Number(totalSprayed7DaysAgo.toString());
    const totalSprayedGrowth = calculateGrowth(currentSprayedAmount, previousSprayedAmount);

    return {
      totalEvents,
      totalEventsGrowth,
      activeEvents,
      activeEventsGrowth,
      totalAttendees,
      totalAttendeesGrowth,
      totalSprayed: totalSprayed.toString(),
      totalSprayedGrowth,
    };
  }

  /**
   * Get top 5 events by number of sprayers
   * Ranks events by unique sprayer count, with tie-breaking based on earliest start date
   */
  async getTopEventsBySprayers() {
    // Get all events with their sprays
    const events = await this.databaseService.event.findMany({
      include: {
        sprays: {
          select: {
            sprayerWalletId: true,
            sprayerWallet: {
              select: {
                customer: {
                  select: {
                    userId: true,
                  },
                },
              },
            },
          },
        },
        hostUser: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            username: true,
            phone: true,
            profilePicture: true,
          },
        },
      },
      orderBy: {
        startsAt: 'asc', // Pre-sort by start date for tie-breaking
      },
    });

    // Calculate unique sprayer count for each event and prepare data
    const eventsWithSprayerCount = events.map((event) => {
      // Count unique sprayers by userId
      const uniqueSprayers = new Set(
        event.sprays
          .map((spray) => spray.sprayerWallet?.customer?.userId)
          .filter((userId) => userId !== null && userId !== undefined),
      );
      const sprayerCount = uniqueSprayers.size;

      return {
        id: event.id,
        title: event.title,
        code: event.code,
        status: event.status,
        startsAt: event.startsAt,
        startDate: event.startsAt,
        location: event.location,
        category: event.category,
        imageUrl: event.imageUrl,
        hostUser: event.hostUser,
        sprayerCount,
        createdAt: event.createdAt,
      };
    });

    // Sort by sprayer count (descending), then by start date (ascending for tie-breaking)
    eventsWithSprayerCount.sort((a, b) => {
      // First sort by sprayer count (descending)
      if (b.sprayerCount !== a.sprayerCount) {
        return b.sprayerCount - a.sprayerCount;
      }
      // If sprayer count is the same (or both 0), sort by start date (ascending - earlier events rank higher)
      return a.startsAt.getTime() - b.startsAt.getTime();
    });

    // Get top 5 and assign ranks
    const top5Events = eventsWithSprayerCount.slice(0, 5).map((event, index) => ({
      rank: index + 1,
      ...event,
    }));

    return {
      events: top5Events,
    };
  }

  /**
   * Get event details by ID
   */
  async getEventDetails(eventId: string) {
    const event = await this.databaseService.event.findUnique({
      where: { id: eventId },
      include: {
        hostUser: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            username: true,
            phone: true,
            profilePicture: true,
          },
        },
        participants: {
          take: 1000, // Limit participants to prevent memory issues
          include: {
            user: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true,
                username: true,
                profilePicture: true,
              },
            },
            wallet: {
              select: {
                id: true,
                virtualAccountNumber: true,
                availableBalance: true,
              },
            },
          },
        },
        sprays: {
          take: 1000, // Limit sprays to prevent memory issues
          include: {
            sprayerWallet: {
              include: {
                customer: {
                  include: {
                    user: {
                      select: {
                        id: true,
                        email: true,
                        firstName: true,
                        lastName: true,
                        username: true,
                        profilePicture: true,
                      },
                    },
                  },
                },
              },
            },
            receiverWallet: {
              include: {
                customer: {
                  include: {
                    user: {
                      select: {
                        id: true,
                        email: true,
                        firstName: true,
                        lastName: true,
                        username: true,
                        profilePicture: true,
                      },
                    },
                  },
                },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    // Calculate stats
    const participantCount = event.participants.length;
    const sprayCount = event.sprays.length;
    const totalSprayed = event.sprays.reduce((sum, spray) => sum.plus(spray.totalAmount), new Decimal(0));
    const uniqueSprayers = new Set(event.sprays.map((s) => s.sprayerWallet.customer.userId)).size;

    return {
      ...event,
      participantCount,
      sprayCount,
      totalSprayed: totalSprayed.toString(),
      uniqueSprayerCount: uniqueSprayers,
    };
  }

  /**
   * Get spray activity feed for an event
   */
  async getEventSprayActivity(eventId: string, filters: GetSprayActivityDto) {
    // Verify event exists
    const event = await this.databaseService.event.findUnique({
      where: { id: eventId },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {
      eventId,
      status: SprayStatus.CONFIRMED,
    };

    if (filters.startDate || filters.endDate) {
      where.createdAt = {};
      if (filters.startDate) {
        where.createdAt.gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        const endDate = new Date(filters.endDate);
        endDate.setHours(23, 59, 59, 999);
        where.createdAt.lte = endDate;
      }
    }

    if (filters.minAmount) {
      where.totalAmount = { gte: new Decimal(filters.minAmount) };
    }

    if (filters.maxAmount) {
      where.totalAmount = {
        ...where.totalAmount,
        lte: new Decimal(filters.maxAmount),
      };
    }

    if (filters.search) {
      where.OR = [
        {
          sprayerWallet: {
            customer: {
              user: {
                OR: [
                  { firstName: { contains: filters.search, mode: 'insensitive' } },
                  { lastName: { contains: filters.search, mode: 'insensitive' } },
                  { email: { contains: filters.search, mode: 'insensitive' } },
                  { username: { contains: filters.search, mode: 'insensitive' } },
                ],
              },
            },
          },
        },
        {
          note: { contains: filters.search, mode: 'insensitive' },
        },
      ];
    }

    const [sprays, total] = await Promise.all([
      this.databaseService.spray.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          sprayerWallet: {
            include: {
              customer: {
                include: {
                  user: {
                    select: {
                      id: true,
                      email: true,
                      firstName: true,
                      lastName: true,
                      username: true,
                      profilePicture: true,
                    },
                  },
                },
              },
            },
          },
          receiverWallet: {
            include: {
              customer: {
                include: {
                  user: {
                    select: {
                      id: true,
                      email: true,
                      firstName: true,
                      lastName: true,
                      username: true,
                      profilePicture: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),
      this.databaseService.spray.count({ where }),
    ]);

    return {
      sprays: sprays.map((spray) => ({
        id: spray.id,
        totalAmount: spray.totalAmount.toString(),
        note: spray.note,
        createdAt: spray.createdAt,
        sprayer: spray.sprayerWallet.customer.user,
        receiver: spray.receiverWallet.customer.user,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get top sprayers leaderboard for an event
   */
  async getEventTopSprayers(eventId: string, filters: GetTopSprayersDto) {
    // Verify event exists
    const event = await this.databaseService.event.findUnique({
      where: { id: eventId },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    const limit = filters.limit || 10;
    const revealAnonymous = filters.includeAnonymous === true;

    // Get all confirmed sprays for the event
    const sprays = await this.databaseService.spray.findMany({
      where: {
        eventId,
        status: SprayStatus.CONFIRMED,
      },
      include: {
        sprayerWallet: {
          include: {
            customer: {
              include: {
                user: {
                  select: {
                    id: true,
                    email: true,
                    firstName: true,
                    lastName: true,
                    username: true,
                    profilePicture: true,
                    settings: {
                      select: {
                        visibleAtEvents: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    // Aggregate by sprayer (always include; anonymity only affects identity display)
    const sprayerMap = new Map<
      string,
      { user: any; totalAmount: Decimal; sprayCount: number; firstSprayAt: Date; lastSprayAt: Date }
    >();

    for (const spray of sprays) {
      const userId = spray.sprayerWallet.customer.userId;
      if (!userId) continue;

      if (!sprayerMap.has(userId)) {
        sprayerMap.set(userId, {
          user: spray.sprayerWallet.customer.user,
          totalAmount: new Decimal(0),
          sprayCount: 0,
          firstSprayAt: spray.createdAt,
          lastSprayAt: spray.createdAt,
        });
      }

      const entry = sprayerMap.get(userId)!;
      entry.totalAmount = entry.totalAmount.plus(spray.totalAmount);
      entry.sprayCount += 1;
      if (spray.createdAt < entry.firstSprayAt) {
        entry.firstSprayAt = spray.createdAt;
      }
      if (spray.createdAt > entry.lastSprayAt) {
        entry.lastSprayAt = spray.createdAt;
      }
    }

    // Sort by total amount; equal totals → who reached the score first keeps higher rank
    const leaderboard = Array.from(sprayerMap.values())
      .sort((a, b) => {
        const amountCmp = b.totalAmount.comparedTo(a.totalAmount);
        if (amountCmp !== 0) return amountCmp;

        const reachedA = a.lastSprayAt.getTime();
        const reachedB = b.lastSprayAt.getTime();
        if (reachedA !== reachedB) return reachedA - reachedB;

        const firstA = a.firstSprayAt.getTime();
        const firstB = b.firstSprayAt.getTime();
        if (firstA !== firstB) return firstA - firstB;

        return (a.user?.id || '').localeCompare(b.user?.id || '');
      })
      .slice(0, limit)
      .map((entry, index) => {
        const isAnonymous = !(entry.user?.settings?.visibleAtEvents ?? true);
        const redactIdentity = isAnonymous && !revealAnonymous;

        return {
          rank: index + 1,
          userId: entry.user?.id,
          user:
            entry.user && !redactIdentity
              ? {
                  id: entry.user.id,
                  username: entry.user.username,
                  email: entry.user.email,
                  firstName: entry.user.firstName,
                  lastName: entry.user.lastName,
                  profilePicture: entry.user.profilePicture,
                }
              : undefined,
          isAnonymous,
          totalAmount: entry.totalAmount.toString(),
          sprayCount: entry.sprayCount,
          firstSprayAt: entry.firstSprayAt.toISOString(),
          lastSprayAt: entry.lastSprayAt.toISOString(),
        };
      });

    return {
      eventId,
      eventTitle: event.title,
      leaderboard,
    };
  }

  /**
   * Suspend event (change status to CANCELLED)
   */
  async suspendEvent(eventId: string, adminId: string) {
    const event = await this.databaseService.event.findUnique({
      where: { id: eventId },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (event.status === EventStatus.CANCELLED) {
      throw new BadRequestException('Event is already cancelled');
    }

    const updatedEvent = await this.databaseService.event.update({
      where: { id: eventId },
      data: {
        status: EventStatus.CANCELLED,
      },
    });

    // Log admin action
    await this.logAdminAction(adminId, 'EVENT_SUSPENDED', 'EVENT', eventId, {
      eventTitle: event.title,
      previousStatus: event.status,
      newStatus: EventStatus.CANCELLED,
    });

    return updatedEvent;
  }

  /**
   * Generate event report (CSV format for now)
   */
  async generateEventReport(eventId: string) {
    const event = await this.getEventDetails(eventId);

    // Generate CSV content
    const csvRows: string[] = [];

    // Header
    csvRows.push('Event Report');
    csvRows.push(`Event: ${event.title}`);
    csvRows.push(`Status: ${event.status}`);
    csvRows.push(`Created: ${event.createdAt}`);
    csvRows.push('');

    // Summary
    csvRows.push('Summary');
    csvRows.push(`Total Participants: ${event.participantCount}`);
    csvRows.push(`Total Sprays: ${event.sprayCount}`);
    csvRows.push(`Total Amount Sprayed: ${event.totalSprayed}`);
    csvRows.push(`Unique Sprayers: ${event.uniqueSprayerCount}`);
    csvRows.push('');

    // Participants
    csvRows.push('Participants');
    csvRows.push('User ID,Email,First Name,Last Name,Role');
    for (const participant of event.participants) {
      csvRows.push(
        `${participant.user.id},${participant.user.email},${participant.user.firstName || ''},${participant.user.lastName || ''},${participant.role}`,
      );
    }
    csvRows.push('');

    // Sprays
    csvRows.push('Sprays');
    csvRows.push('Spray ID,Sprayer,Receiver,Amount,Note,Created At');
    for (const spray of event.sprays) {
      const sprayerName = spray.sprayerWallet.customer.user
        ? `${spray.sprayerWallet.customer.user.firstName || ''} ${spray.sprayerWallet.customer.user.lastName || ''}`.trim() ||
          spray.sprayerWallet.customer.user.email
        : 'Anonymous';
      const receiverName = spray.receiverWallet.customer.user
        ? `${spray.receiverWallet.customer.user.firstName || ''} ${spray.receiverWallet.customer.user.lastName || ''}`.trim() ||
          spray.receiverWallet.customer.user.email
        : 'Unknown';
      csvRows.push(
        `${spray.id},${sprayerName},${receiverName},${spray.totalAmount.toString()},${spray.note || ''},${spray.createdAt.toISOString()}`,
      );
    }

    const csvContent = csvRows.join('\n');
    const buffer = Buffer.from(csvContent, 'utf-8');
    const filename = `event-report-${event.code}-${new Date().toISOString().split('T')[0]}.csv`;

    return { buffer, filename };
  }

  // =====================
  // TRANSACTIONS MANAGEMENT
  // =====================

  /**
   * Get all transactions with pagination and filters
   */
  async getTransactions(filters: GetTransactionsDto) {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {};

    if (filters.status) {
      where.status = filters.status;
    }

    if (filters.type) {
      where.type = filters.type;
    }

    if (filters.direction) {
      where.direction = filters.direction;
    }

    if (filters.userId) {
      where.wallet = {
        customer: {
          userId: filters.userId,
        },
      };
    }

    if (filters.walletId) {
      where.walletId = filters.walletId;
    }

    if (filters.startDate || filters.endDate) {
      where.createdAt = {};
      if (filters.startDate) {
        where.createdAt.gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        const endDate = new Date(filters.endDate);
        endDate.setHours(23, 59, 59, 999);
        where.createdAt.lte = endDate;
      }
    }

    if (filters.search) {
      where.OR = [
        { reference: { contains: filters.search, mode: 'insensitive' } },
        { narration: { contains: filters.search, mode: 'insensitive' } },
        { externalReference: { contains: filters.search, mode: 'insensitive' } },
        {
          wallet: {
            customer: {
              user: {
                OR: [
                  { email: { contains: filters.search, mode: 'insensitive' } },
                  { firstName: { contains: filters.search, mode: 'insensitive' } },
                  { lastName: { contains: filters.search, mode: 'insensitive' } },
                  { username: { contains: filters.search, mode: 'insensitive' } },
                ],
              },
            },
          },
        },
      ];
    }

    const [transactions, total] = await Promise.all([
      this.databaseService.transaction.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          wallet: {
            include: {
              customer: {
                include: {
                  user: {
                    select: {
                      id: true,
                      email: true,
                      firstName: true,
                      lastName: true,
                      username: true,
                      profilePicture: true,
                    },
                  },
                },
              },
            },
          },
          spray: {
            include: {
              event: {
                select: {
                  id: true,
                  title: true,
                  code: true,
                },
              },
            },
          },
        },
      }),
      this.databaseService.transaction.count({ where }),
    ]);

    return {
      transactions: transactions.map((tx) => ({
        ...tx,
        amount: tx.amount.toString(),
        user: tx.wallet?.customer?.user,
        event: tx.spray?.event,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get transaction details by ID
   */
  async getTransactionDetails(transactionId: string) {
    const transaction = await this.databaseService.transaction.findUnique({
      where: { id: transactionId },
      include: {
        wallet: {
          include: {
            customer: {
              include: {
                user: {
                  select: {
                    id: true,
                    email: true,
                    firstName: true,
                    lastName: true,
                    username: true,
                    phone: true,
                    profilePicture: true,
                  },
                },
              },
            },
          },
        },
        spray: {
          include: {
            event: {
              select: {
                id: true,
                title: true,
                code: true,
                status: true,
              },
            },
            sprayerWallet: {
              include: {
                customer: {
                  include: {
                    user: {
                      select: {
                        id: true,
                        email: true,
                        firstName: true,
                        lastName: true,
                        username: true,
                      },
                    },
                  },
                },
              },
            },
            receiverWallet: {
              include: {
                customer: {
                  include: {
                    user: {
                      select: {
                        id: true,
                        email: true,
                        firstName: true,
                        lastName: true,
                        username: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
        fundingTransaction: true,
        payoutTransaction: true,
      },
    });

    if (!transaction) {
      throw new NotFoundException('Transaction not found');
    }

    return {
      ...transaction,
      amount: transaction.amount.toString(),
      user: transaction.wallet?.customer?.user,
      event: transaction.spray?.event,
    };
  }

  /**
   * Generate transaction receipt (CSV format for now)
   */
  async generateTransactionReceipt(transactionId: string) {
    const transaction = await this.getTransactionDetails(transactionId);

    // Generate CSV content
    const csvRows: string[] = [];

    // Header
    csvRows.push('Transaction Receipt');
    csvRows.push(`Transaction ID: ${transaction.id}`);
    csvRows.push(`Reference: ${transaction.reference}`);
    csvRows.push(`Date: ${formatWATDate(new Date(transaction.createdAt))} WAT`);
    csvRows.push('');

    // Transaction Details
    csvRows.push('Transaction Details');
    csvRows.push(`Type: ${transaction.type}`);
    csvRows.push(`Direction: ${transaction.direction}`);
    csvRows.push(`Status: ${transaction.status}`);
    csvRows.push(`Amount: ${transaction.amount}`);
    csvRows.push(`Currency: ${transaction.currencyId || 'NGN'}`);
    csvRows.push(`Narration: ${transaction.narration || ''}`);
    csvRows.push(`External Reference: ${transaction.externalReference || ''}`);
    csvRows.push('');

    // User Details
    if (transaction.wallet?.customer?.user) {
      csvRows.push('User Details');
      csvRows.push(`User ID: ${transaction.wallet.customer.user.id}`);
      csvRows.push(`Email: ${transaction.wallet.customer.user.email}`);
      csvRows.push(
        `Name: ${transaction.wallet.customer.user.firstName || ''} ${transaction.wallet.customer.user.lastName || ''}`.trim(),
      );
      csvRows.push('');
    }

    // Event Details (if spray transaction)
    if (transaction.spray?.event) {
      csvRows.push('Event Details');
      csvRows.push(`Event: ${transaction.spray.event.title}`);
      csvRows.push(`Event Code: ${transaction.spray.event.code}`);
      csvRows.push('');
    }

    const csvContent = csvRows.join('\n');
    const buffer = Buffer.from(csvContent, 'utf-8');
    const filename = `transaction-receipt-${transaction.reference}-${new Date().toISOString().split('T')[0]}.csv`;

    return { buffer, filename };
  }

  // =====================
  // WITHDRAWALS MANAGEMENT
  // =====================

  /**
   * Get all withdrawals (payout transactions) with pagination and filters
   */
  async getWithdrawals(filters: GetWithdrawalsDto) {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {};

    if (filters.status) {
      Object.assign(where, buildEffectivePayoutStatusWhere(filters.status as PayoutStatus));
    }

    if (filters.userId) {
      where.wallet = {
        customer: {
          userId: filters.userId,
        },
      };
    }

    if (filters.startDate || filters.endDate) {
      where.createdAt = {};
      if (filters.startDate) {
        where.createdAt.gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        const endDate = new Date(filters.endDate);
        endDate.setHours(23, 59, 59, 999);
        where.createdAt.lte = endDate;
      }
    }

    const [withdrawals, total] = await Promise.all([
      this.databaseService.payoutTransaction.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          wallet: {
            include: {
              customer: {
                include: {
                  user: {
                    select: {
                      id: true,
                      email: true,
                      firstName: true,
                      lastName: true,
                      username: true,
                      profilePicture: true,
                    },
                  },
                },
              },
            },
          },
          bankAccount: {
            select: {
              id: true,
              accountName: true,
              accountNumber: true,
              bankCode: true,
            },
          },
          transaction: {
            select: {
              id: true,
              reference: true,
              status: true,
              createdAt: true,
            },
          },
        },
      }),
      this.databaseService.payoutTransaction.count({ where }),
    ]);

    return {
      withdrawals: withdrawals.map((withdrawal) => {
        const effectiveStatus = deriveEffectivePayoutStatus(
          withdrawal.status,
          withdrawal.transaction?.status,
        );

        return {
          ...withdrawal,
          status: effectiveStatus,
          amount: withdrawal.amount.toString(),
          fee: withdrawal.fee.toString(),
          user: withdrawal.wallet?.customer?.user,
          requiresApproval: withdrawal.requiresApproval,
          approvalReason: withdrawal.approvalReason,
          approvedBy: withdrawal.approvedBy,
          approvedAt: withdrawal.approvedAt,
          rejectedBy: withdrawal.rejectedBy,
          rejectedAt: withdrawal.rejectedAt,
          rejectionReason: withdrawal.rejectionReason,
        };
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Admin approval for over-limit withdrawals has been removed; payouts must stay within daily limits.
   */
  async approveWithdrawal(_payoutTransactionId: string, _adminId: string) {
    throw new GoneException(
      'Admin withdrawal approval is disabled. Users must withdraw within their daily limit or use a smaller amount.',
    );
  }

  /**
   * Reject withdrawal
   */
  async rejectWithdrawal(payoutTransactionId: string, adminId: string, dto: RejectWithdrawalDto) {
    const payoutTransaction = await this.databaseService.payoutTransaction.findUnique({
      where: { id: payoutTransactionId },
      include: {
        transaction: true,
        wallet: {
          include: {
            customer: {
              include: {
                user: true,
              },
            },
          },
        },
      },
    });

    if (!payoutTransaction) {
      throw new NotFoundException('Withdrawal not found');
    }

    if (payoutTransaction.status === PayoutStatus.REJECTED) {
      throw new BadRequestException('Withdrawal is already rejected');
    }

    if (payoutTransaction.status === PayoutStatus.SUCCESS) {
      throw new BadRequestException('Cannot reject a successful withdrawal');
    }

    // If this withdrawal requires approval (pending approval), handle differently
    if (payoutTransaction.requiresApproval && payoutTransaction.status === PayoutStatus.PENDING) {
      // No wallet was debited, no transaction was created (only placeholder)
      // Just update the PayoutTransaction and delete placeholder transaction
      const updatedPayout = await this.databaseService.$transaction(async (tx: Prisma.TransactionClient) => {
        // Delete placeholder transaction
        await tx.transaction.delete({
          where: { id: payoutTransaction.transactionId },
        });

        // Update PayoutTransaction
        return await tx.payoutTransaction.update({
          where: { id: payoutTransactionId },
          data: {
            status: PayoutStatus.REJECTED,
            requiresApproval: false,
            rejectedBy: adminId,
            rejectedAt: new Date(),
            rejectionReason: dto.reason || 'Withdrawal rejected by admin' || null,
          },
        });
      });

      // Log admin action
      await this.logAdminAction(adminId, 'WITHDRAWAL_REJECTED', 'PAYOUT_TRANSACTION', payoutTransactionId, {
        amount: payoutTransaction.amount.toString(),
        previousStatus: payoutTransaction.status,
        newStatus: PayoutStatus.REJECTED,
        reason: dto.reason,
        requiresApproval: true,
      });

      return updatedPayout;
    } else {
      // For withdrawals that were already processed, update status and transaction
      const updatedPayout = await this.databaseService.payoutTransaction.update({
        where: { id: payoutTransactionId },
        data: {
          status: PayoutStatus.REJECTED,
          rejectedBy: adminId,
          rejectedAt: new Date(),
          rejectionReason: dto.reason || 'Withdrawal rejected by admin',
        },
      });

      // Update related transaction status
      await this.databaseService.transaction.update({
        where: { id: payoutTransaction.transactionId },
        data: {
          status: TransactionStatus.FAILED,
        },
      });

      // Log admin action
      await this.logAdminAction(adminId, 'WITHDRAWAL_REJECTED', 'PAYOUT_TRANSACTION', payoutTransactionId, {
        amount: payoutTransaction.amount.toString(),
        previousStatus: payoutTransaction.status,
        newStatus: PayoutStatus.REJECTED,
        reason: dto.reason,
      });

      return updatedPayout;
    }
  }

  // =====================
  // NOTIFICATIONS MANAGEMENT
  // =====================

  /**
   * Get admin notifications (platform-wide feed)
   */
  async getAdminNotifications(_adminId: string, filters: GetNotificationsDto) {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {};

    if (filters.readStatus === 'read') {
      where.read = true;
    } else if (filters.readStatus === 'unread') {
      where.read = false;
    }

    if (filters.type) {
      where.type = filters.type;
    }

    if (filters.startDate || filters.endDate) {
      where.createdAt = {};
      if (filters.startDate) {
        const startDate = filters.startDate.includes('T')
          ? new Date(filters.startDate)
          : new Date(`${filters.startDate}T00:00:00.000Z`);
        where.createdAt.gte = startDate;
      }
      if (filters.endDate) {
        const endDate = filters.endDate.includes('T')
          ? new Date(filters.endDate)
          : new Date(`${filters.endDate}T23:59:59.999Z`);
        if (!filters.endDate.includes('T')) {
          endDate.setUTCHours(23, 59, 59, 999);
        }
        where.createdAt.lte = endDate;
      }
    }

    const [notifications, total] = await Promise.all([
      this.databaseService.adminNotification.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.databaseService.adminNotification.count({ where }),
    ]);

    return {
      notifications,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Mark notification as read
   */
  async markNotificationAsRead(_adminId: string, notificationId: string) {
    const notification = await this.databaseService.adminNotification.findUnique({
      where: { id: notificationId },
    });

    if (!notification) {
      throw new NotFoundException('Notification not found');
    }

    const updatedNotification = await this.databaseService.adminNotification.update({
      where: { id: notificationId },
      data: { read: true },
    });

    return updatedNotification;
  }

  /**
   * Get unread notification count
   */
  async getUnreadNotificationCount(_adminId: string) {
    const count = await this.databaseService.adminNotification.count({
      where: { read: false },
    });

    return { unreadCount: count };
  }
}
