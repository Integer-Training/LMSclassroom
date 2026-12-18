import { AppError, ErrorCodes } from '@api/utils/errors';
import { normaliseUkMobile } from '@cio/utils/functions';

export const INVALID_MOBILE_MESSAGE = 'Enter a UK mobile number (07…)';

/**
 * Admin-entered optional mobile -> E.164 `+447…` or null. Blank/whitespace = null (clear / not provided).
 * Anything else that is not a UK mobile throws a 400 (field 'mobile'). The number is never put in the message.
 */
export function parseOptionalUkMobile(raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  const e164 = normaliseUkMobile(v);
  if (!e164) throw new AppError(INVALID_MOBILE_MESSAGE, ErrorCodes.VALIDATION_ERROR, 400, 'mobile');
  return e164;
}
