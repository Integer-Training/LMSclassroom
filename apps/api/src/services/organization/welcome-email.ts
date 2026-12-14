import { createHash, randomBytes } from 'crypto';

import { AppError, ErrorCodes } from '@api/utils/errors';
import type { Actor } from '@cio/db/actor';
import { env } from '@cio/core/config/env';
import { getDashboardBaseUrl } from '@cio/core/config/dashboard-url';
import { db, and, eq, gt, inArray, like, sql } from '@cio/db/drizzle';
import * as schema from '@cio/db/schema';
import { recordAudit, AUDIT_ACTIONS } from '@cio/db/audit';
import { getProfileById, updateProfile } from '@cio/db/queries/auth';
import { deleteSessionsByUserId, setCredentialPassword } from '@cio/db/queries/organization';
import { listLearnerCourseMemberships, listTutorLinksForLearners } from '@cio/db/queries/allocation';

// Learner welcome email: a 7-day, SINGLE-USE "Set your password" link, delivered by the Integer email engine as the
// `lms.learner_welcome` event. No password is emailed or stored in the engine. The token is 32 random bytes; only its
// SHA-256 is stored (existing `verification` table, no migration). The raw token / link is never logged, audited, or
// returned from an API — it exists only in the engine request body and the learner's inbox.

export type WelcomeEmailMode = 'off' | 'manual' | 'auto';

const IDENTIFIER_PREFIX = 'welcome-set-password:';
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ENGINE_TIMEOUT_MS = 5000;
/** Minimum gap between two sends to the same learner (the engine drops a second trigger while one is running). */
export const WELCOME_RESEND_COOLDOWN_MS = 60_000;

export const INVALID_LINK_MESSAGE = 'This link is invalid or has expired';

export function welcomeEmailMode(): WelcomeEmailMode {
  return env.WELCOME_EMAIL_MODE ?? 'off';
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Mint a fresh token for a user, invalidating their earlier welcome tokens. Returns the RAW token + its hash. */
export async function mintSetPasswordToken(userId: string): Promise<{ token: string; hash: string }> {
  const token = randomBytes(32).toString('base64url');
  const hash = hashToken(token);
  await db
    .delete(schema.verification)
    .where(and(eq(schema.verification.value, userId), like(schema.verification.identifier, `${IDENTIFIER_PREFIX}%`)));
  await db.insert(schema.verification).values({
    identifier: `${IDENTIFIER_PREFIX}${hash}`,
    value: userId,
    expiresAt: new Date(Date.now() + TOKEN_TTL_MS)
  });
  return { token, hash };
}

/**
 * Redeem a token: atomically delete it (so it works once) and set the learner's password. Every failure — unknown,
 * used, expired, suspended — is the same generic error. Returns the email for the login prefill.
 */
export async function consumeSetPasswordToken(token: string, newPassword: string): Promise<{ email: string | null }> {
  const invalid = () => new AppError(INVALID_LINK_MESSAGE, ErrorCodes.VALIDATION_ERROR, 400);
  if (!token || token.length > 200) throw invalid();

  const rows = await db
    .delete(schema.verification)
    .where(
      and(
        eq(schema.verification.identifier, `${IDENTIFIER_PREFIX}${hashToken(token)}`),
        gt(schema.verification.expiresAt, new Date())
      )
    )
    .returning({ value: schema.verification.value });
  const userId = rows[0]?.value;
  if (!userId) throw invalid();

  const profile = await getProfileById(userId);
  if (!profile || profile.status !== 'ACTIVE') throw invalid();

  await setCredentialPassword(userId, newPassword);
  await updateProfile(userId, { settings: { mustChangePassword: false } });
  // Anything signed in with the old (temporary) password stops working; the learner logs in with the new one.
  await deleteSessionsByUserId(userId);
  await recordAudit({
    actor: { userId, orgId: null },
    action: AUDIT_ACTIONS.WELCOME_PASSWORD_SET,
    entityType: 'user',
    entityId: userId,
    metadata: {}
  });
  return { email: profile.email ?? null };
}

export interface WelcomeEmailResult {
  status: 'sent' | 'skipped' | 'failed';
  reason?: string;
}

async function audit(actorId: string | null, orgId: string | null, userId: string, ok: boolean, reason?: string) {
  await recordAudit({
    actor: { userId: actorId, orgId },
    action: ok ? AUDIT_ACTIONS.WELCOME_EMAIL_SENT : AUDIT_ACTIONS.WELCOME_EMAIL_FAILED,
    entityType: 'user',
    entityId: userId,
    metadata: ok ? {} : { reason: reason ?? 'unknown' }
  });
}

/** Cleaned "First Last" -> { first, last }. */
function splitName(fullname: string | null | undefined): { first: string; last: string } {
  const parts = (fullname ?? '').trim().split(/\s+/).filter(Boolean);
  return { first: parts[0] ?? '', last: parts.slice(1).join(' ') };
}

/**
 * Send the welcome email to a learner. NEVER throws. mode off -> 'skipped' (no token minted, no network call).
 * `orgId` is used to resolve the learner's courses/tutor and as the audit organisation.
 */
export async function sendWelcomeEmail(
  userId: string,
  opts: { actorId?: string | null; orgId: string }
): Promise<WelcomeEmailResult> {
  const actorId = opts.actorId ?? null;
  try {
    if (welcomeEmailMode() === 'off') return { status: 'skipped', reason: 'mode_off' };
    if (!env.EMAIL_ENGINE_URL || !env.EMAIL_ENGINE_KEY) {
      await audit(actorId, opts.orgId, userId, false, 'engine_not_configured');
      return { status: 'failed', reason: 'engine_not_configured' };
    }

    const profile = await getProfileById(userId);
    if (!profile?.email) {
      await audit(actorId, opts.orgId, userId, false, 'no_email');
      return { status: 'failed', reason: 'no_email' };
    }
    if (profile.status !== 'ACTIVE') {
      return { status: 'skipped', reason: 'not_active' };
    }

    const [memberships, links] = await Promise.all([
      listLearnerCourseMemberships(userId, opts.orgId),
      listTutorLinksForLearners([userId])
    ]);
    const courseNames = memberships.filter((m) => m.status === 'enrolled').map((m) => m.title);
    const tutorName = links.find((l) => l.tutorName)?.tutorName ?? '';

    const { token, hash } = await mintSetPasswordToken(userId);
    const setPasswordUrl = `${getDashboardBaseUrl()}/set-password?token=${token}`;
    const { first, last } = splitName(profile.fullname);

    let res: Response;
    try {
      res = await fetch(`${env.EMAIL_ENGINE_URL.replace(/\/+$/, '')}/api/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.EMAIL_ENGINE_KEY}` },
        body: JSON.stringify({
          name: 'lms.learner_welcome',
          source: 'pearl-lms',
          external_event_id: `lms-welcome:${userId}:${hash.slice(0, 12)}`,
          occurred_at: new Date().toISOString(),
          properties: {
            set_password_url: setPasswordUrl,
            lms_course_name: courseNames.join(', '),
            lms_tutor_name: tutorName
          },
          contact: { email: profile.email, external_id: userId, first_name: first, last_name: last }
        }),
        signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS)
      });
    } catch (error) {
      const reason = error instanceof Error && error.name === 'TimeoutError' ? 'engine_timeout' : 'engine_unreachable';
      await audit(actorId, opts.orgId, userId, false, reason);
      return { status: 'failed', reason };
    }

    if (!res.ok) {
      const reason = `engine_http_${res.status}`;
      await audit(actorId, opts.orgId, userId, false, reason);
      return { status: 'failed', reason };
    }
    const body = (await res.json().catch(() => null)) as { accepted?: number; deduped?: number } | null;
    if (!body || !((body.accepted ?? 0) >= 1 || (body.deduped ?? 0) >= 1)) {
      await audit(actorId, opts.orgId, userId, false, 'engine_not_accepted');
      return { status: 'failed', reason: 'engine_not_accepted' };
    }

    await audit(actorId, opts.orgId, userId, true);
    return { status: 'sent' };
  } catch (error) {
    // Never log the error object itself: it could carry the request body (the link). Name only.
    console.error('sendWelcomeEmail failed:', error instanceof Error ? error.name : 'unknown');
    return { status: 'failed', reason: 'internal_error' };
  }
}

/** Admin "Resend welcome email": mode gate, cooldown (survives restarts: read from the audit log), then send. */
export async function resendWelcomeEmail(
  actor: Extract<Actor, { authenticated: true }>,
  learnerUserId: string
): Promise<WelcomeEmailResult> {
  if (welcomeEmailMode() === 'off') {
    throw new AppError('Welcome emails are switched off', ErrorCodes.CONFLICT, 409);
  }
  const since = new Date(Date.now() - WELCOME_RESEND_COOLDOWN_MS).toISOString();
  const [recent] = await db
    .select({ id: schema.auditEvent.id })
    .from(schema.auditEvent)
    .where(
      and(
        eq(schema.auditEvent.entityId, learnerUserId),
        inArray(schema.auditEvent.action, [AUDIT_ACTIONS.WELCOME_EMAIL_SENT, AUDIT_ACTIONS.WELCOME_EMAIL_FAILED]),
        sql`${schema.auditEvent.occurredAt} > ${since}`
      )
    )
    .limit(1);
  if (recent) {
    throw new AppError('A welcome email was just sent. Please wait a minute.', ErrorCodes.CONFLICT, 429);
  }
  return sendWelcomeEmail(learnerUserId, { actorId: actor.userId, orgId: actor.orgId });
}
