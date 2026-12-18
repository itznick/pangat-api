import { BadRequestException } from '@nestjs/common';
import { registerDecorator, ValidationOptions } from 'class-validator';

/**
 * Public throwaway mailboxes (T-035). Anyone who knows the address can read the inbox, including "Forgot password" mail, so an
 * account that controls a restaurant or the platform must never be created on one. Existing accounts can still sign in and reset.
 */
const DISPOSABLE_DOMAINS = new Set(
  `yopmail.com yopmail.fr yopmail.net cool.fr.nf jetable.fr.nf nospam.ze.tc nomail.xl.cx mega.zik.dj speed.1s.fr courriel.fr.nf moncourrier.fr.nf monemail.fr.nf monmail.fr.nf
   mailinator.com mailinator.net mailinator.org mailinator2.com notmailinator.com reallymymail.com sogetthis.com spamherelots.com thisisnotmyrealemail.com
   guerrillamail.com guerrillamail.net guerrillamail.org guerrillamail.biz guerrillamail.de guerrillamailblock.com sharklasers.com grr.la pokemail.net spam4.me
   10minutemail.com 10minutemail.net 10minutemail.co.uk 20minutemail.com temp-mail.org temp-mail.io tempmail.com tempmail.net tempmail.dev tempmailo.com tempr.email
   tempail.com tempinbox.com throwawaymail.com trashmail.com trashmail.de trashmail.net trashmail.io getnada.com nada.email maildrop.cc mailnesia.com mailcatch.com
   dispostable.com fakeinbox.com fakemail.net emailondeck.com mintemail.com mohmal.com mytemp.email spamgourmet.com mailpoof.com burnermail.io inboxkitten.com
   discard.email discardmail.com discardmail.de dropmail.me 33mail.com mail.tm emailfake.com fakemailgenerator.com getairmail.com harakirimail.com incognitomail.org
   mailsac.com moakt.com tmail.ws tmails.net tmpmail.org tmpmail.net linshiyouxiang.net 1secmail.com 1secmail.net 1secmail.org yomail.info spambox.us mvrht.net`
    .split(/\s+/)
    .filter(Boolean),
);

export function isDisposableEmail(email: unknown): boolean {
  const at = String(email ?? '').trim().toLowerCase().lastIndexOf('@');
  if (at < 0) return false;
  const domain = String(email).trim().toLowerCase().slice(at + 1).replace(/\.+$/, '');
  // also catch subdomains (x.yopmail.com)
  const parts = domain.split('.');
  for (let i = 0; i < parts.length - 1; i++) if (DISPOSABLE_DOMAINS.has(parts.slice(i).join('.'))) return true;
  return false;
}

export const DISPOSABLE_EMAIL_MESSAGE = 'Use a private email address. Public throwaway mailboxes (like yopmail) can be read by anyone, including your password reset emails.';

export function assertNotDisposableEmail(email: unknown): void {
  if (isDisposableEmail(email)) throw new BadRequestException(DISPOSABLE_EMAIL_MESSAGE);
}

/** class-validator decorator: refuses public throwaway mailboxes. Empty values are left to the other validators. */
export function IsNotDisposableEmail(options?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isNotDisposableEmail',
      target: object.constructor,
      propertyName,
      options: { message: DISPOSABLE_EMAIL_MESSAGE, ...options },
      validator: { validate: (value: unknown) => value === undefined || value === null || value === '' || !isDisposableEmail(value) },
    });
  };
}
