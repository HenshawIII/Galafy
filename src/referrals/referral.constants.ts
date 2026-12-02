export const REFERRAL_CODE_LENGTH = 8;
export const REFERRAL_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

export const REFERRAL_ERRORS = {
  INVALID: 'Invalid referral code',
  SELF: 'You cannot use your own referral code',
  ALREADY_ATTRIBUTED: 'Referral already attributed',
  CLAIM_UNAVAILABLE: 'Referral balance claims are not available yet',
  INSUFFICIENT_BALANCE: 'Insufficient referral points balance',
  NOTHING_TO_CLAIM: 'No referral points available to claim',
  REDEMPTION_NOT_FOUND: 'Redemption request not found',
  REDEMPTION_NOT_PENDING: 'Redemption is not pending review',
  REDEMPTION_NOT_ACTIONABLE:
    'Redemption cannot be approved in its current status (payout may already be in flight or completed)',
  REDEMPTION_CANNOT_REJECT: 'Redemption cannot be rejected in its current status',
  PAYOUT_ORG_WALLET_MISSING:
    'Organization wallet is not configured in the ledger; cannot initiate referral payout',
  PAYOUT_USER_WALLET_MISSING:
    'User wallet virtual account is missing; cannot initiate referral payout',
  PAYOUT_SECURITY_MISSING:
    'ADMIN_DEBIT_WALLET_SECURITY_INFO is not set; cannot initiate referral payout',
  PAYOUT_INIT_FAILED: 'Failed to initiate referral payout transfer',
  CAMPAIGN_NOT_FOUND: 'Referral campaign not found',
  INVALID_QUALIFICATION: 'Enable at least one qualification criterion or leave both off for join-only tracking',
};

export const REFERRAL_POINTS_TO_NAIRA_KEY = 'REFERRAL_POINTS_TO_NAIRA';
export const REFERRAL_POINTS_TO_NAIRA_DEFAULT = 10;

export const TIER_RANK: Record<string, number> = {
  Tier_0: 0,
  Tier_1: 1,
  Tier_2: 2,
  Tier_3: 3,
};
