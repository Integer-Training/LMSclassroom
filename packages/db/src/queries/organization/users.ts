import * as schema from '@db/schema';

import bcrypt from 'bcrypt';
import { and, count, desc, eq, ilike, like, lt, ne, or, sql } from 'drizzle-orm';

import { db, runInTransaction } from '@db/drizzle';

const ROLE_STUDENT_ID = 3;

// Admin user-management queries (Phase 1 Step 7). Lists org members across ALL roles joined to their
// profile so the admin sees role + account status together (nothing existing returns both).

export interface GetOrganizationUsersOptions {
  page?: number;
  limit?: number;
  search?: string;
  role?: number;
  status?: 'ACTIVE' | 'DEACTIVATED';
}

export interface OrganizationUserRow {
  memberId: number;
  userId: string | null;
  name: string;
  email: string;
  roleId: number;
  status: 'ACTIVE' | 'DEACTIVATED' | null;
  verified: boolean;
}

export async function getOrganizationUsers(orgId: string, options: GetOrganizationUsersOptions = {}) {
  const page = options.page && options.page > 0 ? options.page : 1;
  const limit = options.limit && options.limit > 0 ? Math.min(options.limit, 100) : 20;
  const offset = (page - 1) * limit;
  const search = options.search?.trim();

  const conditions = [eq(schema.organizationmember.organizationId, orgId)];
  if (options.role != null) {
    conditions.push(eq(schema.organizationmember.roleId, options.role));
  }
  if (options.status) {
    conditions.push(eq(schema.profile.status, options.status));
  }
  if (search) {
    const value = `%${search}%`;
    conditions.push(
      or(
        ilike(schema.profile.fullname, value),
        ilike(schema.profile.email, value),
        ilike(schema.organizationmember.email, value)
      )!
    );
  }

  const whereClause = and(...conditions);

  const [totalRow] = await db
    .select({ count: count(schema.organizationmember.id) })
    .from(schema.organizationmember)
    .leftJoin(schema.profile, eq(schema.organizationmember.profileId, schema.profile.id))
    .where(whereClause);
  const total = Number(totalRow?.count ?? 0);

  const rows = await db
    .select({
      memberId: schema.organizationmember.id,
      userId: schema.profile.id,
      fullname: schema.profile.fullname,
      profileEmail: schema.profile.email,
      memberEmail: schema.organizationmember.email,
      roleId: schema.organizationmember.roleId,
      status: schema.profile.status,
      verified: schema.organizationmember.verified
    })
    .from(schema.organizationmember)
    .leftJoin(schema.profile, eq(schema.organizationmember.profileId, schema.profile.id))
    .where(whereClause)
    .orderBy(desc(schema.organizationmember.id))
    .limit(limit)
    .offset(offset);

  const items: OrganizationUserRow[] = rows.map((row) => {
    const email = (row.profileEmail || row.memberEmail || '').trim();
    const name = row.fullname?.trim() || (email.includes('@') ? email.split('@')[0] : email) || '';
    return {
      memberId: row.memberId,
      userId: row.userId ?? null,
      name,
      email,
      roleId: Number(row.roleId),
      status: (row.status as 'ACTIVE' | 'DEACTIVATED' | null) ?? null,
      verified: Boolean(row.verified)
    };
  });

  return { items, page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

/** Delete all of a user's sessions — used on deactivation so the live session dies immediately. */
export async function deleteSessionsByUserId(userId: string): Promise<void> {
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
}

/** Identifier prefix of the emailed set-password tokens in the `verification` table (value = user id; hash only). */
export const WELCOME_TOKEN_PREFIX = 'welcome-set-password:';

/** Delete a user's welcome tokens (all of them, or all except `exceptIdentifier`). Used on resend, reset, role change, suspend. */
export async function deleteWelcomeTokensForUser(userId: string, exceptIdentifier?: string): Promise<void> {
  const conds = [
    eq(schema.verification.value, userId),
    like(schema.verification.identifier, `${WELCOME_TOKEN_PREFIX}%`)
  ];
  if (exceptIdentifier) conds.push(ne(schema.verification.identifier, exceptIdentifier));
  await db.delete(schema.verification).where(and(...conds));
}

/**
 * Read-only: is this welcome token still redeemable? 'valid' / 'expired' when the row exists, null when it does not
 * (consumed tokens are deleted). Never modifies the row.
 */
export async function getWelcomeTokenState(identifier: string): Promise<'valid' | 'expired' | null> {
  const [row] = await db
    .select({ live: sql<boolean>`${schema.verification.expiresAt} > now()` })
    .from(schema.verification)
    .where(eq(schema.verification.identifier, identifier))
    .limit(1);
  if (!row) return null;
  return row.live ? 'valid' : 'expired';
}

/**
 * Redeem a welcome token in ONE transaction: delete the token (single use), require an ACTIVE student, set the
 * credential password, clear mustChangePassword and delete the user's sessions. A DB error rolls everything back, so
 * the link is not burnt. Returns null for any unusable token (unknown, used, expired, not an active student).
 */
export async function redeemWelcomeToken(
  identifier: string,
  plainPassword: string
): Promise<{ userId: string; email: string | null } | null> {
  const passwordHash = await bcrypt.hash(plainPassword, 10);
  return runInTransaction(async (tx) => {
    const rows = await tx
      .delete(schema.verification)
      .where(and(eq(schema.verification.identifier, identifier), sql`${schema.verification.expiresAt} > now()`))
      .returning({ value: schema.verification.value });
    const userId = rows[0]?.value;
    if (!userId) return null;

    const [profile] = await tx
      .select({ status: schema.profile.status, email: schema.profile.email })
      .from(schema.profile)
      .where(eq(schema.profile.id, userId))
      .limit(1);
    if (!profile || profile.status !== 'ACTIVE') return null;
    // 3 = STUDENT (same constant as allocation.ts); welcome links are only ever minted for learners.
    const [student] = await tx
      .select({ id: schema.organizationmember.id })
      .from(schema.organizationmember)
      .where(
        and(eq(schema.organizationmember.profileId, userId), eq(schema.organizationmember.roleId, ROLE_STUDENT_ID))
      )
      .limit(1);
    if (!student) return null;

    const [existing] = await tx
      .select({ id: schema.account.id })
      .from(schema.account)
      .where(and(eq(schema.account.userId, userId), eq(schema.account.providerId, 'credential')))
      .limit(1);
    if (existing) {
      await tx.update(schema.account).set({ password: passwordHash }).where(eq(schema.account.id, existing.id));
    } else {
      await tx
        .insert(schema.account)
        .values({ userId, providerId: 'credential', accountId: userId, password: passwordHash });
    }
    await tx
      .update(schema.profile)
      .set({
        settings: sql`coalesce(${schema.profile.settings}, '{}'::jsonb) || '{"mustChangePassword": false}'::jsonb`
      })
      .where(eq(schema.profile.id, userId));
    await tx.delete(schema.session).where(eq(schema.session.userId, userId));
    return { userId, email: profile.email ?? null };
  });
}

/** A session touched more recently than this is not rewritten by the heartbeat. */
export const SESSION_TOUCH_MIN_AGE_MS = 45_000;

/**
 * Bump a session's `updated_at` to now — the live-presence signal the "Online now" panel reads
 * (it counts sessions refreshed within N minutes). Called by the client heartbeat (every ~60s per tab).
 *
 * Conditional write: a session touched in the last 45s is left alone, so several open tabs (or a retry burst)
 * cost one row rewrite per window instead of one per ping. The beat cadence (60s, jittered +-20% => >= 48s) is
 * above the threshold, so a single tab still writes on every beat and the 5-minute presence window is unaffected.
 * Both timestamps come from the same JS clock, so the comparison is consistent with the value written.
 * `session.updated_at` must stay UNINDEXED (an index would disable HOT updates on this hot row).
 */
export async function touchSession(sessionId: string): Promise<void> {
  const now = Date.now();
  await db
    .update(schema.session)
    .set({ updatedAt: new Date(now) })
    .where(
      and(eq(schema.session.id, sessionId), lt(schema.session.updatedAt, new Date(now - SESSION_TOUCH_MIN_AGE_MS)))
    );
}

/**
 * Set a user's password directly on their credential account (bcrypt cost 10 — matches the better-auth
 * password.hash config, so the new password verifies on login). Update the existing credential row, or create
 * one if absent. This is the admin password-RESET path: better-auth's admin `setUserPassword` endpoint
 * requires the caller to be a *better-auth* admin (user.role='admin'), which org admins are NOT, so it returns
 * UNAUTHORIZED — this direct write is the reliable equivalent (same approach as scripts/set-password.ts).
 */
export async function setCredentialPassword(userId: string, plainPassword: string): Promise<void> {
  const passwordHash = await bcrypt.hash(plainPassword, 10);
  const [existing] = await db
    .select({ id: schema.account.id })
    .from(schema.account)
    .where(and(eq(schema.account.userId, userId), eq(schema.account.providerId, 'credential')))
    .limit(1);
  if (existing) {
    await db.update(schema.account).set({ password: passwordHash }).where(eq(schema.account.id, existing.id));
  } else {
    await db
      .insert(schema.account)
      .values({ userId, providerId: 'credential', accountId: userId, password: passwordHash });
  }
}

/** Count ACTIVE admins in an org — for the "don't remove the last admin" guard. */
export async function countActiveOrgAdmins(orgId: string): Promise<number> {
  const [row] = await db
    .select({ count: count(schema.organizationmember.id) })
    .from(schema.organizationmember)
    .innerJoin(schema.profile, eq(schema.organizationmember.profileId, schema.profile.id))
    .where(
      and(
        eq(schema.organizationmember.organizationId, orgId),
        eq(schema.organizationmember.roleId, 1),
        eq(schema.profile.status, 'ACTIVE')
      )
    );
  return Number(row?.count ?? 0);
}
