import { ReferralCampaignService } from './referral-campaign.service.js';
import { ReferralCampaignStatus } from '../../generated/prisma/enums.js';

describe('ReferralCampaignService.resolveStatus', () => {
  const service = new ReferralCampaignService({} as any);

  it('returns DRAFT when asDraft', () => {
    expect(
      service.resolveStatus(new Date('2026-01-01'), null, true, new Date('2026-06-01')),
    ).toBe(ReferralCampaignStatus.DRAFT);
  });

  it('returns SCHEDULED when start is in the future', () => {
    expect(
      service.resolveStatus(new Date('2026-12-01'), null, false, new Date('2026-06-01')),
    ).toBe(ReferralCampaignStatus.SCHEDULED);
  });

  it('returns ACTIVE when started and not ended', () => {
    expect(
      service.resolveStatus(
        new Date('2026-01-01'),
        new Date('2026-12-31'),
        false,
        new Date('2026-06-01'),
      ),
    ).toBe(ReferralCampaignStatus.ACTIVE);
  });

  it('returns COMPLETED when past endDate', () => {
    expect(
      service.resolveStatus(
        new Date('2026-01-01'),
        new Date('2026-05-01'),
        false,
        new Date('2026-06-01'),
      ),
    ).toBe(ReferralCampaignStatus.COMPLETED);
  });
});
