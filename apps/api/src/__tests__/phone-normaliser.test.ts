import { describe, expect, it } from 'vitest';
import { normaliseUkMobile, ukMobileLast3 } from '@cio/utils/functions';

describe('normaliseUkMobile', () => {
  it.each([
    '07700900123',
    '07700 900123',
    '07700 900 123',
    '07700-900-123',
    '(07700) 900123',
    '07700.900.123',
    '447700900123',
    '+447700900123',
    '+44 7700 900123',
    '+44 (0) 7700 900123',
    '+44(0)7700900123',
    '00447700900123',
    '0044 7700 900123',
    '  07700900123  '
  ])('accepts %s', (v) => expect(normaliseUkMobile(v)).toBe('+447700900123'));

  it.each([
    '',
    '   ',
    '020 7946 0958', // London landline
    '01632 960001', // landline
    '07700 90012', // too short
    '07700 9001234', // too long
    '+33 6 12 34 56 78', // France
    '+1 415 555 2671',
    '+4477009001234',
    '4477009001',
    '07700abc123',
    '7700900123', // no prefix
    '+447700+900123',
    '0770090012a'
  ])('rejects %s', (v) => expect(normaliseUkMobile(v)).toBeNull());

  it('rejects non-strings', () => {
    expect(normaliseUkMobile(null)).toBeNull();
    expect(normaliseUkMobile(undefined)).toBeNull();
    expect(normaliseUkMobile(7700900123)).toBeNull();
  });

  it('ukMobileLast3 hints the last three digits only', () => {
    expect(ukMobileLast3('+447442367431')).toBe('431');
    expect(ukMobileLast3(null)).toBeNull();
    expect(ukMobileLast3('nope')).toBeNull();
  });
});
