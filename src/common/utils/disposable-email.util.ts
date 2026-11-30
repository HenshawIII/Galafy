/**
 * Common disposable / temporary email domains blocked at signup.
 * Matching is exact domain or subdomain (e.g. foo.mailinator.com).
 */
export const DISPOSABLE_EMAIL_DOMAINS: readonly string[] = [
  // Mailinator family
  'mailinator.com',
  'mailinator.net',
  'mailinator.org',
  'mailinator2.com',
  'mailinator.us',
  'mailtothis.com',
  'sogetthis.com',
  'notmailinator.com',
  'binkmail.com',
  'safetymail.info',
  'suremail.info',
  'thisisnotmyrealemail.com',
  'tradermail.info',
  'veryrealemail.com',
  // Guerrilla / temp mail
  'guerrillamail.com',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamail.biz',
  'guerrillamail.de',
  'guerrillamailblock.com',
  'grr.la',
  'sharklasers.com',
  'guerrillamail.info',
  'pokemail.net',
  'spam4.me',
  // 10 minute / temp
  '10minutemail.com',
  '10minutemail.net',
  '10minemail.com',
  '10minmail.com',
  'temp-mail.org',
  'temp-mail.io',
  'tempmail.com',
  'tempmail.net',
  'tempmailo.com',
  'tempmailaddress.com',
  'tmpmail.org',
  'tmpmail.net',
  'throwawaymail.com',
  'throwaway.email',
  'trashmail.com',
  'trashmail.me',
  'trashmail.net',
  'trash-mail.com',
  'getnada.com',
  'nada.email',
  'emailondeck.com',
  'mailnesia.com',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
  'cool.fr.nf',
  'jetable.org',
  'nospam.ze.tc',
  'nomail.xl.cx',
  'mega.zik.dj',
  'speed.1s.fr',
  'courriel.fr.nf',
  'moncourrier.fr.nf',
  'monemail.fr.nf',
  'monmail.fr.nf',
  'dispostable.com',
  'mailcatch.com',
  'mailnull.com',
  'spamgourmet.com',
  'spam.la',
  'spamfree24.org',
  'spamfree24.de',
  'spamfree24.eu',
  'spamfree24.net',
  'spamfree24.com',
  'fakeinbox.com',
  'fakemailgenerator.com',
  'mintemail.com',
  'mytemp.email',
  'tempail.com',
  'tempr.email',
  'discard.email',
  'discardmail.com',
  'discardmail.de',
  'mailscrap.com',
  'getairmail.com',
  'mohmal.com',
  'emailtemporanea.com',
  'emailtemporanea.net',
  'emailtmp.com',
  'inboxalias.com',
  'maildrop.cc',
] as const;

const DISPOSABLE_DOMAIN_SET = new Set(
  DISPOSABLE_EMAIL_DOMAINS.map((d) => d.toLowerCase()),
);

export const DISPOSABLE_EMAIL_ERROR =
  'Temporary or disposable email addresses are not allowed. Please use a permanent email address.';

/**
 * Extract domain from an email (lowercased). Returns null if invalid shape.
 */
export function extractEmailDomain(email: string): string | null {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  if (at <= 0 || at === normalized.length - 1) return null;
  const domain = normalized.slice(at + 1).replace(/\.+$/, '');
  if (!domain || domain.includes(' ')) return null;
  return domain;
}

/**
 * True if the email's domain (or any parent suffix) is on the disposable denylist.
 * e.g. user@foo.mailinator.com matches mailinator.com
 */
export function isDisposableEmail(email: string): boolean {
  const domain = extractEmailDomain(email);
  if (!domain) return false;

  if (DISPOSABLE_DOMAIN_SET.has(domain)) return true;

  const parts = domain.split('.');
  for (let i = 1; i < parts.length - 1; i++) {
    const suffix = parts.slice(i).join('.');
    if (DISPOSABLE_DOMAIN_SET.has(suffix)) return true;
  }
  // Also check two-label suffixes when domain has more labels
  if (parts.length >= 2) {
    const twoLabel = parts.slice(-2).join('.');
    if (DISPOSABLE_DOMAIN_SET.has(twoLabel)) return true;
  }
  if (parts.length >= 3) {
    const threeLabel = parts.slice(-3).join('.');
    if (DISPOSABLE_DOMAIN_SET.has(threeLabel)) return true;
  }
  return false;
}

/**
 * Assert email is not disposable. No-op for empty/null.
 * @throws Error with DISPOSABLE_EMAIL_ERROR message (caller wraps as BadRequestException)
 */
export function assertNotDisposableEmail(email: string | null | undefined): void {
  if (!email || !email.trim()) return;
  if (isDisposableEmail(email)) {
    throw new Error(DISPOSABLE_EMAIL_ERROR);
  }
}
