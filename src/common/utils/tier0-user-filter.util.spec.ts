import { KycTier } from '../../../generated/prisma/enums.js';
import { buildTier0InclusiveUserWhere } from './tier0-user-filter.util.js';

describe('buildTier0InclusiveUserWhere', () => {
  it('includes Tier_0 customers and users with no customer', () => {
    const where = buildTier0InclusiveUserWhere();
    expect(where.OR).toEqual([
      { customer: { tier: KycTier.Tier_0 } },
      { customer: null },
    ]);
  });

  it('excludes no-customer when AML filter is set', () => {
    const where = buildTier0InclusiveUserWhere({ isAmlRestricted: true });
    expect(where.OR).toBeUndefined();
    expect(where.customer).toEqual({
      tier: KycTier.Tier_0,
      isAmlRestricted: true,
    });
  });
});
