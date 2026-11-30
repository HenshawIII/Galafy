import {
  DISPOSABLE_EMAIL_ERROR,
  assertNotDisposableEmail,
  extractEmailDomain,
  isDisposableEmail,
} from './disposable-email.util.js';

describe('disposable-email.util', () => {
  it('extractEmailDomain returns lowercased domain', () => {
    expect(extractEmailDomain('User@Mailinator.COM')).toBe('mailinator.com');
    expect(extractEmailDomain('bad')).toBeNull();
  });

  it('blocks mailinator and common variants', () => {
    expect(isDisposableEmail('a@mailinator.com')).toBe(true);
    expect(isDisposableEmail('a@MAILINATOR.COM')).toBe(true);
    expect(isDisposableEmail('a@foo.mailinator.com')).toBe(true);
    expect(isDisposableEmail('a@guerrillamail.com')).toBe(true);
    expect(isDisposableEmail('a@yopmail.com')).toBe(true);
    expect(isDisposableEmail('a@10minutemail.com')).toBe(true);
    expect(isDisposableEmail('a@temp-mail.org')).toBe(true);
  });

  it('allows normal providers', () => {
    expect(isDisposableEmail('user@gmail.com')).toBe(false);
    expect(isDisposableEmail('user@company.co.uk')).toBe(false);
    expect(isDisposableEmail('ops@galafy.co')).toBe(false);
  });

  it('assertNotDisposableEmail throws for disposable domains', () => {
    expect(() => assertNotDisposableEmail('x@mailinator.com')).toThrow(DISPOSABLE_EMAIL_ERROR);
    expect(() => assertNotDisposableEmail('x@gmail.com')).not.toThrow();
    expect(() => assertNotDisposableEmail(null)).not.toThrow();
  });
});
