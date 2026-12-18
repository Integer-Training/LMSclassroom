/**
 * UK mobile normaliser. Accepts 07xxxxxxxxx, 447xxxxxxxxx, +447xxxxxxxxx and 00447xxxxxxxxx, with spaces, dashes,
 * dots and brackets (and the "(0)" trunk-prefix form, e.g. +44 (0) 7700 900123). Returns E.164 `+447XXXXXXXXX`, or
 * null when the value is not a UK mobile (landlines, other countries, wrong length, letters). Pure — safe in the
 * browser and the API; the DB CHECK constraint on profile.phone enforces the same `^\+447\d{9}$` shape.
 */
export function normaliseUkMobile(input: unknown): string | null {
  if (typeof input !== 'string') return null;

  let s = input.trim();
  if (!s) return null;

  // "+44 (0) 7…" — drop the optional trunk zero in brackets before stripping punctuation.
  s = s.replace(/\(\s*0\s*\)/g, '');
  if (/[^\d\s().+-]/.test(s)) return null;

  const plus = s.startsWith('+');
  const digits = s.replace(/\D/g, '');
  // A "+" anywhere but the very start is invalid.
  if (s.indexOf('+', 1) !== -1) return null;

  let national: string;
  if (plus) {
    if (!digits.startsWith('44')) return null;
    national = digits.slice(2);
  } else if (digits.startsWith('0044')) {
    national = digits.slice(4);
  } else if (digits.startsWith('44')) {
    national = digits.slice(2);
  } else if (digits.startsWith('0')) {
    national = digits.slice(1);
  } else {
    return null;
  }

  return /^7\d{9}$/.test(national) ? `+44${national}` : null;
}

/** "ending 431" hint for UI text (last 3 digits). Never the whole number. */
export function ukMobileLast3(e164: string | null | undefined): string | null {
  return e164 && /^\+447\d{9}$/.test(e164) ? e164.slice(-3) : null;
}
