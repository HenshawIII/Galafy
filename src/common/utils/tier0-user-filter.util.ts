import { KycTier } from '../../../generated/prisma/enums.js';
import type { Prisma } from '../../../generated/prisma/client.js';

/**
 * Prisma User where for "Tier 0" in admin filters:
 * Customer.tier = Tier_0 OR no customer record.
 * When AML restriction is set, only Tier_0 customers with that flag match (no-customer excluded).
 */
export function buildTier0InclusiveUserWhere(
  options?: { isAmlRestricted?: boolean },
): Prisma.UserWhereInput {
  const tier0Customer: Prisma.CustomerWhereInput = {
    tier: KycTier.Tier_0,
    ...(options?.isAmlRestricted !== undefined && {
      isAmlRestricted: options.isAmlRestricted,
    }),
  };

  if (options?.isAmlRestricted !== undefined) {
    return { customer: tier0Customer };
  }

  return {
    OR: [{ customer: tier0Customer }, { customer: null }],
  };
}
