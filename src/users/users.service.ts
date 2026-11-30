import {
  Injectable,
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import {
  CreateUserDto,
  UpdateUserDto,
  SignupDto,
  LoginDto,
  ResetPasswordDto,
  ForgotPasswordDto,
  VerifyAccountDto,
  ResendVerificationDto,
  UpdateUserProfileDto,
  KycTier,
} from './dto/create-user-dto.js';
import { UserSettingsDto, UpdateUserSettingsDto } from './dto/user-settings.dto.js';
import { SearchUserDto } from './dto/search-user.dto.js';
import { ProviderService } from '../provider/provider.service.js';
import { CustomerKycService } from '../customer-kyc/customer-kyc.service.js';
import { CacheService } from '../cache/cache.service.js';
import { TierLimitService } from '../common/services/tier-limit.service.js';
import type { AccountLimitsSnapshot } from '../common/services/tier-limit.service.js';
import { pickPrimaryWallet, resolveInternalWalletStatus } from '../common/utils/wallet-status.util.js';
import {
  authConflictMessage,
  oauthConflictMethod,
  oauthOnlyLoginMessage,
} from '../common/utils/auth-conflict-messages.util.js';
import {
  DISPOSABLE_EMAIL_ERROR,
  isDisposableEmail,
} from '../common/utils/disposable-email.util.js';
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import { EmailService } from './email.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { AdminNotificationService } from '../admin/admin-notification.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { RegisterDeviceDto } from '../notifications/dto/notification.dto.js';
import { MixpanelService } from '../analytics/mixpanel.service.js';
import { MixpanelEvent } from '../analytics/mixpanel.events.js';
import { ReferralsService } from '../referrals/referrals.service.js';

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);
  private readonly MAX_FAILED_LOGIN_ATTEMPTS = 5;
  private readonly LOCKOUT_DURATION_MINUTES = 30;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly jwtService: JwtService,
    private readonly emailService: EmailService,
    private readonly providerService: ProviderService,
    private readonly cacheService: CacheService,
    private readonly customerKycService: CustomerKycService,
    private readonly tierLimitService: TierLimitService,
    private readonly adminNotificationService: AdminNotificationService,
    private readonly notificationsService: NotificationsService,
    private readonly mixpanel: MixpanelService,
    private readonly referralsService: ReferralsService,
  ) {}

  private async buildAccountLimitsForUser(
    customerId: string | null,
    isPinSet: boolean,
  ): Promise<(AccountLimitsSnapshot & { isPinSet: boolean }) | null> {
    if (!customerId) {
      return null;
    }
    const snapshot = await this.tierLimitService.getLimitSnapshot(customerId);
    return { ...snapshot, isPinSet };
  }

  /**
   * Helper method to find user by email (case-insensitive)
   * Handles both normalized (lowercase) and existing mixed-case emails
   * Uses Prisma's case-insensitive search via findFirst as fallback
   */
  private async findUserByEmailCaseInsensitive(email: string) {
    const trimmedEmail = email.trim();
    const normalizedEmail = trimmedEmail.toLowerCase();

    // Try normalized email first (for users with lowercase emails)
    let user = await this.databaseService.user.findUnique({
      where: { email: normalizedEmail },
    });

    // If not found, try original email (for backward compatibility with existing mixed-case emails)
    if (!user && trimmedEmail !== normalizedEmail) {
      user = await this.databaseService.user.findUnique({
        where: { email: trimmedEmail },
      });
    }

    // If still not found, use findFirst with case-insensitive filter as fallback
    // This handles cases where email might be stored in any case variation
    if (!user) {
      user = await this.databaseService.user.findFirst({
        where: {
          email: {
            equals: trimmedEmail,
            mode: 'insensitive', // Case-insensitive comparison
          },
        },
      });
    }

    return user;
  }

  async signup(signupDto: SignupDto) {
    // Validate username is provided
    if (!signupDto.username || signupDto.username.trim() === '') {
      throw new BadRequestException('Enter a username to continue.');
    }

    // Normalize email to lowercase for case-insensitive comparison
    const normalizedEmail = signupDto.email.toLowerCase().trim();

    if (isDisposableEmail(normalizedEmail)) {
      throw new BadRequestException(DISPOSABLE_EMAIL_ERROR);
    }

    // Check if user already exists (case-insensitive)
    const existingUser = await this.findUserByEmailCaseInsensitive(signupDto.email);

    const existingPhone = await this.databaseService.user.findUnique({
      where: { phone: signupDto.phone },
    });

    if (existingPhone) {
      throw new ConflictException(authConflictMessage({ field: 'phone' }));
    }

    if (existingUser) {
      throw new ConflictException(
        authConflictMessage({
          field: 'email',
          method: oauthConflictMethod(existingUser),
        }),
      );
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(signupDto.password, 10);

    // Generate 6-digit verification code
    const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();

    // Check if username already exists
    const existingUsername = await this.databaseService.user.findUnique({
      where: { username: signupDto.username },
    });

    if (existingUsername) {
      throw new ConflictException(authConflictMessage({ field: 'username' }));
    }

    // Validate optional referral before creating the user (invalid → no account)
    const referralCodeInput = signupDto.referralCode?.trim();
    if (referralCodeInput) {
      await this.referralsService.assertValidReferralCode(referralCodeInput);
    }

    // Create user with unverified status (store email in lowercase)
    const user = await this.databaseService.user.create({
      data: {
        firstName: signupDto.firstName,
        lastName: signupDto.lastName,
        email: normalizedEmail, // Store email in lowercase
        username: signupDto.username,
        password: hashedPassword,
        phone: signupDto.phone,
        isVerified: false,
        verificationCode,
      },
    });

    void this.adminNotificationService.notifyNewUser({
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
    });

    // Create default user settings for new user
    await this.databaseService.userSettings.create({
      data: {
        userId: user.id,
        showOnLeaderboard: true,
        allowMentionsOrTags: true,
        showOnlineStatus: false,
        pushNotifications: true,
        eventReminders: true,
        leaderboardUpdates: false,
        newFollowerAlerts: false,
      },
    });

    await this.referralsService.ensureUserReferralCode(user.id);
    if (referralCodeInput) {
      await this.referralsService.attributeReferral(user.id, referralCodeInput);
    }

    // Send verification code via email (don't fail signup if email fails)
    try {
      await this.emailService.sendVerificationCode(user.email, verificationCode);
    } catch (emailError) {
      // Log error but don't fail signup - user can request resend later
      console.error('Failed to send verification email (signup still succeeded):', emailError.message);
    }

    this.mixpanel.setOnce(user.id, {
      $created: user.createdAt instanceof Date ? user.createdAt.toISOString() : new Date().toISOString(),
      $email: user.email,
      ...(user.firstName ? { $first_name: user.firstName } : {}),
      ...(user.lastName ? { $last_name: user.lastName } : {}),
      auth_method: 'email',
    });
    this.mixpanel.track(user.id, MixpanelEvent.SignedUp, { auth_method: 'email' });

    // Remove sensitive data from response
    const { password, verificationCode: _, ...userWithoutPassword } = user;
    return {
      ...userWithoutPassword,
      message: 'Account created successfully. Please check your email for verification code.',
    };
  }

  async resendVerificationCode(resendVerificationDto: ResendVerificationDto) {
    // Find user by email (case-insensitive)
    const user = await this.findUserByEmailCaseInsensitive(resendVerificationDto.email);

    if (!user) {
      // Don't reveal if user exists or not for security
      return { message: 'If the email exists and account is unverified, a new verification code has been sent' };
    }

    if (user.isVerified) {
      throw new BadRequestException('Account is already verified');
    }

    // Generate new 6-digit verification code
    const newVerificationCode = Math.floor(100000 + Math.random() * 900000).toString();

    // Update user with new verification code and reset updatedAt to track new expiration window
    await this.databaseService.user.update({
      where: { id: user.id },
      data: {
        verificationCode: newVerificationCode,
        updatedAt: new Date(), // Use updatedAt to track when code was last sent
      },
    });

    // Send new verification code via email
    try {
      await this.emailService.sendVerificationCode(user.email, newVerificationCode);
    } catch (emailError) {
      console.error('Failed to send verification email:', emailError.message);
      // Still return success message - user can try again
    }

    return { message: 'If the email exists and account is unverified, a new verification code has been sent' };
  }

  async verifyAccount(verifyAccountDto: VerifyAccountDto) {
    // Find user by email (case-insensitive)
    const user = await this.findUserByEmailCaseInsensitive(verifyAccountDto.email);

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (user.isVerified) {
      throw new BadRequestException('Account is already verified');
    }

    // Check if verification code matches
    if (user.verificationCode !== verifyAccountDto.verificationCode) {
      this.mixpanel.track(user.id, MixpanelEvent.AccountVerificationFailed, { reason: 'invalid_code' });
      throw new UnauthorizedException('Invalid verification code');
    }

    // Check if verification code has expired (15 minutes from when code was last sent)
    // Use updatedAt to track when verification code was last generated (either at signup or resend)
    const codeAge = Date.now() - user.updatedAt.getTime();
    const expirationTime = 15 * 60 * 1000; // 15 minutes in milliseconds
    if (codeAge > expirationTime) {
      this.mixpanel.track(user.id, MixpanelEvent.AccountVerificationFailed, { reason: 'expired' });
      throw new UnauthorizedException('Verification code has expired. Please request a new one.');
    }

    // Update user to verified status and clear verification code
    const updatedUser = await this.databaseService.user.update({
      where: { id: user.id },
      data: {
        isVerified: true,
        verificationCode: null,
      },
    });

    // Send welcome email after successful verification (don't fail verification if email fails)
    try {
      // Pass all available user data (firstName, lastName, username) for better greeting
      await this.emailService.sendWelcomeEmail(updatedUser.email, {
        firstName: user.firstName,
        lastName: user.lastName,
        username: user.username,
      });
    } catch (emailError) {
      // Log error but don't fail verification
      console.error('Failed to send welcome email (verification still succeeded):', emailError.message);
    }

    this.mixpanel.identify(updatedUser.id, { is_verified: true });
    this.mixpanel.track(updatedUser.id, MixpanelEvent.AccountVerified, { auth_method: 'email' });

    // Remove sensitive data from response
    const { password, verificationCode: _, ...userWithoutPassword } = updatedUser;
    return {
      ...userWithoutPassword,
      message: 'Account verified successfully',
    };
  }

  private isAccountLocked(user: { lockedUntil: Date | null }): boolean {
    if (!user.lockedUntil) {
      return false;
    }
    if (user.lockedUntil.getTime() <= Date.now()) {
      return false;
    }
    return true;
  }

  private async handleFailedLogin(userId: string): Promise<void> {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      select: { failedLoginAttempts: true },
    });
    if (!user) {
      return;
    }

    const newFailedAttempts = user.failedLoginAttempts + 1;
    const updateData: { failedLoginAttempts: number; lockedUntil?: Date } = {
      failedLoginAttempts: newFailedAttempts,
    };

    if (newFailedAttempts >= this.MAX_FAILED_LOGIN_ATTEMPTS) {
      const lockedUntil = new Date();
      lockedUntil.setMinutes(lockedUntil.getMinutes() + this.LOCKOUT_DURATION_MINUTES);
      updateData.lockedUntil = lockedUntil;
      this.logger.warn(`User account locked after ${newFailedAttempts} failed login attempts userId=${userId}`);
    }

    await this.databaseService.user.update({
      where: { id: userId },
      data: updateData,
    });
  }

  private async resetFailedLoginAttempts(userId: string): Promise<void> {
    await this.databaseService.user.update({
      where: { id: userId },
      data: {
        failedLoginAttempts: 0,
        lockedUntil: null,
      },
    });
  }

  async login(loginDto: LoginDto) {
    const user = await this.findUserByEmailCaseInsensitive(loginDto.email);

    if (!user) {
      throw new UnauthorizedException('The email or password you entered is incorrect. Please try again.');
    }

    if (this.isAccountLocked(user)) {
      const minutesRemaining = Math.ceil((user.lockedUntil!.getTime() - Date.now()) / 60000);
      this.mixpanel.track(user.id, MixpanelEvent.LoginFailed, { auth_method: 'email', reason: 'locked' });
      throw new UnauthorizedException(
        `Your account is temporarily locked. Please try again in ${minutesRemaining} minute(s).`,
      );
    }

    if (!user.isVerified) {
      this.mixpanel.track(user.id, MixpanelEvent.LoginFailed, { auth_method: 'email', reason: 'unverified' });
      throw new UnauthorizedException(
        'Please verify your account before logging in. Check your email for the verification code.',
      );
    }

    if (!user.password) {
      const method = oauthConflictMethod(user);
      const provider = method === 'apple' ? 'apple' : 'google';
      this.mixpanel.track(user.id, MixpanelEvent.LoginFailed, {
        auth_method: 'email',
        reason: `${provider}_only`,
      });
      throw new UnauthorizedException(oauthOnlyLoginMessage(provider));
    }

    const isPasswordValid = await bcrypt.compare(loginDto.password, user.password);
    if (!isPasswordValid) {
      await this.handleFailedLogin(user.id);
      this.mixpanel.track(user.id, MixpanelEvent.LoginFailed, { auth_method: 'email', reason: 'invalid_password' });
      throw new UnauthorizedException('The email or password you entered is incorrect. Please try again.');
    }

    await this.resetFailedLoginAttempts(user.id);

    const session = await this.issueLoginSession(user.id, loginDto.device);
    this.mixpanel.identify(user.id, { is_verified: true, auth_method: 'email' });
    this.mixpanel.track(user.id, MixpanelEvent.LoggedIn, { auth_method: 'email' });
    return session;
  }

  private async bindLoginDevice(userId: string, device?: RegisterDeviceDto): Promise<void> {
    if (!device?.deviceToken || !device.deviceType) {
      return;
    }

    try {
      await this.notificationsService.registerDevice(userId, device);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Failed to register push device during login for user ${userId}: ${message}`);
    }
  }

  /**
   * Issue access/refresh tokens and return the standard login payload (email + Google login).
   */
  async issueLoginSession(userId: string, device?: RegisterDeviceDto) {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new UnauthorizedException(
        "We couldn't find an account with those details. Please check and try again.",
      );
    }

    const updatedUser = await this.databaseService.user.update({
      where: { id: user.id },
      data: { authSessionVersion: { increment: 1 } },
    });
    const authSessionVersion = updatedUser.authSessionVersion;

    const accessToken = this.jwtService.sign(
      {
        sub: user.id,
        email: user.email,
        firstName: user.firstName || null,
        lastName: user.lastName || null,
        type: 'access',
        authSessionVersion,
      },
      { expiresIn: '15m' },
    );

    const refreshToken = this.jwtService.sign(
      {
        sub: user.id,
        email: user.email,
        type: 'refresh',
        authSessionVersion,
      },
      {
        expiresIn: '7d',
        secret: process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
      },
    );

    const refreshTokenExpiresAt = new Date();
    refreshTokenExpiresAt.setDate(refreshTokenExpiresAt.getDate() + 7);

    await this.databaseService.user.update({
      where: { id: user.id },
      data: { refreshToken, refreshTokenExpiresAt },
    });

    this.logger.log(
      `User sign-in: email=${user.email} userId=${user.id} at=${new Date().toISOString()}`,
    );

    const { password, refreshToken: _, refreshTokenExpiresAt: __, ...userWithoutPassword } = user;

    let kycStatus: unknown = null;
    try {
      kycStatus = await this.customerKycService.getCustomerKycStatusByUserId(user.id, {
        includePartnerAccountStatus: false,
      });
    } catch {
      kycStatus = null;
    }

    const customerRow = await this.databaseService.customer.findUnique({
      where: { userId: user.id },
      select: { id: true },
    });
    const isPinSet = !!user.payoutPin;
    const accountLimits = await this.buildAccountLimitsForUser(customerRow?.id ?? null, isPinSet);

    await this.bindLoginDevice(userId, device);

    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      user: userWithoutPassword,
      kycStatus,
      isPinSet,
      accountLimits,
      isVerified: String(user.isVerified),
    };
  }

  async forgotPassword(forgotPasswordDto: ForgotPasswordDto) {
    // Find user by email (case-insensitive)
    const user = await this.findUserByEmailCaseInsensitive(forgotPasswordDto.email);

    if (!user) {
      // Don't reveal if user exists or not for security
      return {
        message: 'If an account is associated with this email, you will receive a password reset link shortly.',
      };
    }

    // Generate 6-digit OTP for password reset
    const passwordResetOtp = Math.floor(100000 + Math.random() * 900000).toString();

    // Update user with password reset OTP and reset updatedAt to track expiration
    await this.databaseService.user.update({
      where: { id: user.id },
      data: {
        passwordResetOtp,
        updatedAt: new Date(), // Use updatedAt to track when OTP was last sent
      },
    });

    // Send password reset OTP via email
    try {
      await this.emailService.sendPasswordResetOtp(user.email, passwordResetOtp);
    } catch (emailError) {
      console.error('Failed to send password reset OTP email:', emailError.message);
      // Still return success message for security (don't reveal if email exists)
    }

    return { message: 'If an account is associated with this email, you will receive a password reset link shortly.' };
  }

  async resetPassword(resetPasswordDto: ResetPasswordDto) {
    // Find user by email (case-insensitive)
    const user = await this.findUserByEmailCaseInsensitive(resetPasswordDto.email);

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Check if password reset OTP exists
    if (!user.passwordResetOtp) {
      throw new UnauthorizedException('No password reset OTP found. Please request a new one.');
    }

    // Check if OTP matches
    if (user.passwordResetOtp !== resetPasswordDto.otp) {
      throw new UnauthorizedException('Invalid OTP');
    }

    // Check if OTP has expired (15 minutes from when OTP was last sent)
    // Use updatedAt to track when password reset OTP was last generated
    const otpAge = Date.now() - user.updatedAt.getTime();
    const expirationTime = 15 * 60 * 1000; // 15 minutes in milliseconds
    if (otpAge > expirationTime) {
      throw new UnauthorizedException('Password reset OTP has expired. Please request a new one.');
    }

    // Hash new password
    const hashedPassword = await bcrypt.hash(resetPasswordDto.newPassword, 10);

    // Update password and clear password reset OTP
    await this.databaseService.user.update({
      where: { id: user.id },
      data: {
        password: hashedPassword,
        passwordResetOtp: null,
      },
    });

    return { message: 'Password reset successfully' };
  }

  async create(createUserDto: CreateUserDto) {
    // Normalize email to lowercase for consistent storage
    // Also check if email already exists (case-insensitive) before creating
    if (createUserDto.email) {
      const normalizedEmail = createUserDto.email.toLowerCase().trim();
      if (isDisposableEmail(normalizedEmail)) {
        throw new BadRequestException(DISPOSABLE_EMAIL_ERROR);
      }
      const existingUser = await this.findUserByEmailCaseInsensitive(normalizedEmail);
      if (existingUser) {
        throw new ConflictException(
          authConflictMessage({
            field: 'email',
            method: oauthConflictMethod(existingUser),
          }),
        );
      }
    }

    const normalizedEmail = createUserDto.email ? createUserDto.email.toLowerCase().trim() : null;

    // Hash password if provided
    const data: any = {
      firstName: createUserDto.firstName,
      lastName: createUserDto.lastName,
      email: normalizedEmail,
      username: createUserDto.username,
      phone: createUserDto.phone,
      isVerified: createUserDto.isVerified ?? false,
      ...(createUserDto.appleSub ? { appleSub: createUserDto.appleSub } : {}),
    };

    if (createUserDto.password) {
      data.password = await bcrypt.hash(createUserDto.password, 10);
    } else {
      data.password = null; // For Google / Apple OAuth users
    }

    const user = await this.databaseService.user.create({
      data,
    });

    // Create default user settings for new user
    await this.databaseService.userSettings.create({
      data: {
        userId: user.id,
        showOnLeaderboard: true,
        allowMentionsOrTags: true,
        showOnlineStatus: false,
        pushNotifications: true,
        eventReminders: true,
        leaderboardUpdates: false,
        newFollowerAlerts: false,
      },
    });

    await this.referralsService.ensureUserReferralCode(user.id);

    // Remove password from response
    const { password, ...userWithoutPassword } = user;
    return userWithoutPassword;
  }

  async findAll() {
    const users = await this.databaseService.user.findMany();

    if (users.length === 0) {
      throw new NotFoundException('No users found');
    }

    // Remove passwords from response
    return users.map(({ password, ...user }) => user);
  }

  async findOne(id: string) {
    const user = await this.databaseService.user.findUnique({
      where: { id },
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    // Remove password from response
    const { password, ...userWithoutPassword } = user;
    return userWithoutPassword;
  }

  async findByEmail(email: string) {
    // Find user by email (case-insensitive)
    const user = await this.findUserByEmailCaseInsensitive(email);

    if (!user) {
      return null;
    }

    return user;
  }

  async update(id: string, updateUserDto: UpdateUserDto) {
    // Check if user exists first
    const user = await this.databaseService.user.findUnique({
      where: { id },
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    // Hash password if it's being updated
    const data = { ...updateUserDto };
    if (data.password) {
      data.password = await bcrypt.hash(data.password, 10);
    }

    const updatedUser = await this.databaseService.user.update({
      where: { id },
      data,
    });

    // Invalidate user cache
    await this.cacheService.invalidateUserCache(id);

    // Remove password from response
    const { password, ...userWithoutPassword } = updatedUser;
    return userWithoutPassword;
  }

  async remove(id: string) {
    // Check if user exists first
    const user = await this.databaseService.user.findUnique({
      where: { id },
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    return await this.databaseService.user.delete({
      where: { id },
    });
  }

  /**
   * Update user profile (username and profilePicture)
   * Only allows updating username and profilePicture fields
   */
  async updateUserProfile(userId: string, updateUserProfileDto: UpdateUserProfileDto) {
    // Check if user exists
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    // Check if username is being updated and if it already exists
    if (updateUserProfileDto.username && updateUserProfileDto.username !== user.username) {
      const existingUsername = await this.databaseService.user.findUnique({
        where: { username: updateUserProfileDto.username },
      });

      if (existingUsername) {
        throw new ConflictException('Username already taken');
      }
    }

    // Prepare update data (only include fields that are provided)
    const updateData: any = {};
    if (updateUserProfileDto.username !== undefined) {
      updateData.username = updateUserProfileDto.username;
    }
    if (updateUserProfileDto.profilePicture !== undefined) {
      updateData.profilePicture = updateUserProfileDto.profilePicture;
    }

    // Update user
    const updatedUser = await this.databaseService.user.update({
      where: { id: userId },
      data: updateData,
    });

    // Invalidate user cache
    await this.cacheService.invalidateUserCache(userId);

    // Remove sensitive data from response
    const {
      password,
      refreshToken,
      refreshTokenExpiresAt,
      verificationCode,
      passwordResetOtp,
      ...userWithoutSensitiveData
    } = updatedUser;
    return userWithoutSensitiveData;
  }

  /**
   * Get user details with customer information and KYC status
   * Cached for 15 minutes
   */
  async getUserDetails(userId: string) {
    // Check cache first
    const cacheKey = this.cacheService.getUserKey(userId, 'details');
    const cached = await this.cacheService.get(cacheKey);
    if (cached) {
      return cached;
    }

    // Find user with customer relation including wallets, bank accounts, settings, and utility bill submissions
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      include: {
        customer: {
          include: {
            wallets: true,
            bankAccounts: true,
            utilityBillSubmissions: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: {
                status: true,
              },
            },
          },
        },
        settings: true,
      },
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    const customer = user.customer;

    // Prepare customer details
    const customerDetails = customer
      ? {
          firstName: customer.firstName,
          lastName: customer.lastName,
          mobileNumber: customer.mobileNumber,
          emailAddress: customer.emailAddress,
          tier: customer.tier,
          customerId: customer.id,
          username: user.username,
        }
      : {
          firstName: user.firstName,
          lastName: user.lastName,
          mobileNumber: user.phone,
          emailAddress: user.email,
          tier: KycTier.Tier_0,
          customerId: null,
          username: user.username,
        };

    // Local KYC + partner account status from account-upgrade API (not on login — reduces provider calls).
    let kycStatus: any = null;
    try {
      if (customer) {
        kycStatus = await this.customerKycService.getCustomerKycStatusByUserId(userId, {
          includePartnerAccountStatus: true,
        });
      } else {
        // Implicit Tier_0 when user exists but no customer profile has been created yet.
        kycStatus = {
          customerId: null,
          tier: KycTier.Tier_0,
          providerTierCode: 0,
          tier1FaceStatus: null,
          tier1AccountStatus: null,
          tier1Nuban: null,
          tier1NubanName: null,
          tier2TrackingId: null,
          tier2AddressVerificationStatus: null,
          tier2UpgradeStatus: null,
          tier3UpgradeStatus: null,
          hasNin: false,
          hasBvn: false,
          hasAddressVerification: false,
        };
      }
    } catch (error: any) {
      // Log error but don't fail the request - KYC status will be null
      console.error(`Failed to fetch KYC status for user ${userId}:`, error.message);
    }

    // Get user settings, create defaults if they don't exist
    let settings: UserSettingsDto | null = null;
    if (user.settings) {
      settings = {
        showOnLeaderboard: user.settings.showOnLeaderboard,
        allowMentionsOrTags: user.settings.allowMentionsOrTags,
        showOnlineStatus: user.settings.showOnlineStatus,
        visibleAtEvents: user.settings.visibleAtEvents,
        pushNotifications: user.settings.pushNotifications,
        eventReminders: user.settings.eventReminders,
        leaderboardUpdates: user.settings.leaderboardUpdates,
        newFollowerAlerts: user.settings.newFollowerAlerts,
      };
    } else {
      // Create default settings if they don't exist
      const defaultSettings = await this.databaseService.userSettings.create({
        data: {
          userId: user.id,
          showOnLeaderboard: true,
          allowMentionsOrTags: true,
          showOnlineStatus: false,
          visibleAtEvents: true,
          pushNotifications: true,
          eventReminders: true,
          leaderboardUpdates: false,
          newFollowerAlerts: false,
        },
      });
      settings = {
        showOnLeaderboard: defaultSettings.showOnLeaderboard,
        allowMentionsOrTags: defaultSettings.allowMentionsOrTags,
        showOnlineStatus: defaultSettings.showOnlineStatus,
        visibleAtEvents: defaultSettings.visibleAtEvents,
        pushNotifications: defaultSettings.pushNotifications,
        eventReminders: defaultSettings.eventReminders,
        leaderboardUpdates: defaultSettings.leaderboardUpdates,
        newFollowerAlerts: defaultSettings.newFollowerAlerts,
      };
    }

    // Get banks list and enrich bank accounts with bank names
    let bankAccounts = customer?.bankAccounts || [];
    try {
      const banksList = await this.getBanksList();

      if (banksList && banksList.length > 0) {
        // Helper function to normalize bank codes for comparison (remove leading zeros)
        const normalizeBankCode = (code: string | number | null | undefined): string => {
          if (code === null || code === undefined) return '';
          return String(code).trim().replace(/^0+/, '') || '0';
        };

        // Enrich bank accounts with bankName using simple filter
        bankAccounts = bankAccounts.map((account) => {
          const accountCode = normalizeBankCode(account.bankCode);

          // Filter banks list to find matching bank
          const matchedBank = banksList.find((bank) => {
            const bankCode = normalizeBankCode(bank.bankcode);
            return bankCode === accountCode;
          });

          return {
            ...account,
            bankName: matchedBank ? matchedBank.bankname : null,
          };
        });
      } else {
        // If banks list is empty, set bankName to null for all accounts
        bankAccounts = bankAccounts.map((account) => ({
          ...account,
          bankName: null,
        }));
      }
    } catch (error: any) {
      // If enrichment fails, return bank accounts without bankName (or with null)
      // Log error but don't fail the request
      console.error(`Failed to enrich bank accounts with bank names: ${error.message}`);
      bankAccounts = bankAccounts.map((account) => ({
        ...account,
        bankName: null,
      }));
    }

    const isPinSet = !!user.payoutPin;
    const accountLimits = await this.buildAccountLimitsForUser(customer?.id ?? null, isPinSet);

    const primaryWallet = pickPrimaryWallet(customer?.wallets);
    const internalWalletStatus = resolveInternalWalletStatus(
      customer
        ? {
            isAmlRestricted: customer.isAmlRestricted,
            isBalanceRestricted: customer.isBalanceRestricted,
          }
        : null,
      primaryWallet,
    );

    const result = {
      ...customerDetails,
      profilePicture: user.profilePicture ?? null,
      kycStatus,
      isPinSet,
      accountLimits,
      internalWalletStatus,
      wallets: customer?.wallets || [],
      bankAccounts,
      settings,
    };

    // Cache for 15 minutes (900 seconds)
    await this.cacheService.set(cacheKey, result, 900);

    return result;
  }

  /**
   * Get banks list with caching
   * Caches the banks list for 1 hour to avoid calling provider on every request
   */
  private async getBanksList(): Promise<Array<{ bankcode: string; bankname: string }>> {
    const cacheKey = 'banks-list';
    const cached = await this.cacheService.get<Array<{ bankcode: string; bankname: string }>>(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      const banks = await this.providerService.getBanks();
      // Cache for 1 hour (3600 seconds)
      await this.cacheService.set(cacheKey, banks, 3600);
      return banks;
    } catch (error: any) {
      // Log error but return empty array - caller will handle gracefully
      console.error(`Failed to fetch banks list: ${error.message}`);
      return [];
    }
  }

  /**
   * Get user settings, creating default settings if they don't exist
   */
  async getUserSettings(userId: string): Promise<UserSettingsDto> {
    let settings = await this.databaseService.userSettings.findUnique({
      where: { userId },
    });

    // If settings don't exist, create default settings
    if (!settings) {
      settings = await this.databaseService.userSettings.create({
        data: {
          userId,
          // Default values are set in the schema, but we can be explicit here
          showOnLeaderboard: true,
          allowMentionsOrTags: true,
          showOnlineStatus: false,
          visibleAtEvents: true,
          pushNotifications: true,
          eventReminders: true,
          leaderboardUpdates: false,
          newFollowerAlerts: false,
        },
      });
    }

    return {
      showOnLeaderboard: settings.showOnLeaderboard,
      allowMentionsOrTags: settings.allowMentionsOrTags,
      showOnlineStatus: settings.showOnlineStatus,
      visibleAtEvents: settings.visibleAtEvents,
      pushNotifications: settings.pushNotifications,
      eventReminders: settings.eventReminders,
      leaderboardUpdates: settings.leaderboardUpdates,
      newFollowerAlerts: settings.newFollowerAlerts,
    };
  }

  /**
   * Update user settings
   */
  async updateUserSettings(userId: string, updateDto: UpdateUserSettingsDto): Promise<UserSettingsDto> {
    // Check if settings exist
    const existingSettings = await this.databaseService.userSettings.findUnique({
      where: { userId },
    });

    let settings;
    if (existingSettings) {
      // Update existing settings
      settings = await this.databaseService.userSettings.update({
        where: { userId },
        data: {
          ...updateDto,
        },
      });
    } else {
      // Create new settings with provided values and defaults
      settings = await this.databaseService.userSettings.create({
        data: {
          userId,
          showOnLeaderboard: updateDto.showOnLeaderboard ?? true,
          allowMentionsOrTags: updateDto.allowMentionsOrTags ?? true,
          showOnlineStatus: updateDto.showOnlineStatus ?? false,
          visibleAtEvents: updateDto.visibleAtEvents ?? true,
          pushNotifications: updateDto.pushNotifications ?? true,
          eventReminders: updateDto.eventReminders ?? true,
          leaderboardUpdates: updateDto.leaderboardUpdates ?? false,
          newFollowerAlerts: updateDto.newFollowerAlerts ?? false,
        },
      });
    }

    const result = {
      showOnLeaderboard: settings.showOnLeaderboard,
      allowMentionsOrTags: settings.allowMentionsOrTags,
      showOnlineStatus: settings.showOnlineStatus,
      visibleAtEvents: settings.visibleAtEvents,
      pushNotifications: settings.pushNotifications,
      eventReminders: settings.eventReminders,
      leaderboardUpdates: settings.leaderboardUpdates,
      newFollowerAlerts: settings.newFollowerAlerts,
    };

    // Invalidate user cache since settings are part of user details
    await this.cacheService.invalidateUserCache(userId);

    return result;
  }

  /**
   * Search users by username
   * Uses indexed queries for performance
   */
  async searchUsers(searchDto: SearchUserDto) {
    const page = searchDto.page || 1;
    const pageSize = searchDto.pageSize || 20;
    const skip = (page - 1) * pageSize;

    const where: Prisma.UserWhereInput = {};

    // Search by username (case-insensitive partial match)
    if (searchDto.query && searchDto.query.trim()) {
      where.username = {
        contains: searchDto.query.trim(),
        mode: 'insensitive', // Case-insensitive search
      };
    } else {
      // If no query provided, return empty result
      return {
        users: [],
        total: 0,
        page,
        pageSize,
        totalPages: 0,
      };
    }

    // Only return verified users with usernames
    where.isVerified = true;
    where.username = {
      ...where.username,
      not: null, // Ensure username is not null
    };

    const [users, total] = await Promise.all([
      this.databaseService.user.findMany({
        where,
        select: {
          id: true,
          username: true,
          firstName: true,
          lastName: true,
          profilePicture: true,
          email: true,
          createdAt: true,
        },
        orderBy: {
          username: 'asc', // Sort alphabetically by username
        },
        skip,
        take: pageSize,
      }),
      this.databaseService.user.count({ where }),
    ]);

    return {
      users,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }
}
