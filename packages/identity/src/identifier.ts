import { createHmac } from 'node:crypto';

/**
 * Login identifiers: an email address or a phone number in E.164 form.
 * The global directory stores only HMAC(pepper, kind:value), never the value
 * (IMPLEMENTATION_PLAN D4).
 */
export type IdentifierKind = 'email' | 'phone';

export interface Identifier {
  kind: IdentifierKind;
  value: string;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class InvalidIdentifierError extends Error {
  constructor() {
    super(
      'Enter a valid email address or a phone number with country code, for example +91 98765 43210',
    );
    this.name = 'InvalidIdentifierError';
  }
}

/**
 * Normalises user input. Phones need a country code; `defaultCallingCode`
 * (for example "91" from the tenant's country) is used when the input has none.
 */
export function normalizeIdentifier(raw: string, defaultCallingCode?: string): Identifier {
  const input = raw.trim();
  if (input.includes('@')) {
    const value = input.toLowerCase();
    if (!EMAIL.test(value) || value.length > 254) throw new InvalidIdentifierError();
    return { kind: 'email', value };
  }
  let digits = input.replace(/[\s\-().]/g, '');
  if (digits.startsWith('00')) digits = `+${digits.slice(2)}`;
  if (!digits.startsWith('+')) {
    if (!defaultCallingCode) throw new InvalidIdentifierError();
    digits = `+${defaultCallingCode}${digits.replace(/^0+/, '')}`;
  }
  if (!/^\+[1-9]\d{7,14}$/.test(digits)) throw new InvalidIdentifierError();
  return { kind: 'phone', value: digits };
}

export function identifierHmac(pepper: string, id: Identifier): string {
  if (pepper.length < 32) throw new Error('IDENTIFIER_PEPPER must be at least 32 characters');
  return createHmac('sha256', pepper).update(`${id.kind}:${id.value}`).digest('hex');
}

/** For logs and support screens: keeps enough to recognise, hides the rest. */
export function maskIdentifier(id: Identifier): string {
  if (id.kind === 'email') {
    const [local = '', domain = ''] = id.value.split('@');
    return `${local.slice(0, 1)}***@${domain}`;
  }
  return `${id.value.slice(0, 3)}******${id.value.slice(-2)}`;
}
