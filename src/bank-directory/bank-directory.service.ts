import { Injectable, Logger } from '@nestjs/common';
import { ProviderService } from '../provider/provider.service.js';
import { CacheService } from '../cache/cache.service.js';

export const PROVIDER_BANKS_CACHE_KEY = 'provider:banks-list';
/** Banks rarely change; refresh at most once per day. */
export const PROVIDER_BANKS_CACHE_TTL_SEC = 24 * 60 * 60;

@Injectable()
export class BankDirectoryService {
  private readonly logger = new Logger(BankDirectoryService.name);

  constructor(
    private readonly providerService: ProviderService,
    private readonly cacheService: CacheService,
  ) {}

  async getBanks(): Promise<Array<{ bankcode: string; bankname: string }>> {
    const cached = await this.cacheService.get<Array<{ bankcode: string; bankname: string }>>(
      PROVIDER_BANKS_CACHE_KEY,
    );
    if (cached && cached.length > 0) {
      return cached;
    }

    const banks = await this.providerService.getBanks();
    if (banks.length > 0) {
      await this.cacheService.set(PROVIDER_BANKS_CACHE_KEY, banks, PROVIDER_BANKS_CACHE_TTL_SEC);
    } else {
      this.logger.warn('Provider returned an empty banks list; not caching');
    }
    return banks;
  }

  bankAccountNameEnquiry(bankCode: string, accountNumber: string) {
    return this.providerService.bankAccountNameEnquiry(bankCode, accountNumber);
  }
}
