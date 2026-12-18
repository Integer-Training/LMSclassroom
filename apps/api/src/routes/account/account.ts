import { createViewAsStudentToken, getAccountData, updateUser } from '@api/services/account';

import { Hono } from '@api/utils/hono';
import { ZUpdateProfile } from '@cio/utils/validation/account';
import { accountWorkspacesRouter } from '@api/routes/account/workspaces';
import { authMiddleware } from '@api/middlewares/auth';
import { getProfileById, updateProfile } from '@cio/db/queries/auth';
import { setCredentialPassword, touchSession } from '@cio/db/queries/organization';
import { auth } from '@cio/db/auth';
import { AppError, ErrorCodes, handleError } from '@api/utils/errors';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { deleteCookie, getSignedCookie } from 'hono/cookie';
import { mintReturnToAdminToken } from '@api/services/organization/management';
import { checkSetPasswordToken, consumeSetPasswordToken } from '@api/services/organization/welcome-email';
import { createRateLimiter } from '@api/middlewares/rate-limiter';
import { extractClientIp } from '@api/utils/redis/key-generators';

const IMP_COOKIE_SECRET = process.env.BETTER_AUTH_SECRET ?? 'insecure-dev-secret-change-me';

// better-auth changePassword isn't on the inferred api type; narrow locally.
const changePasswordApi = auth.api as unknown as {
  changePassword: (args: {
    body: { currentPassword: string; newPassword: string; revokeOtherSessions?: boolean };
    headers: Headers;
  }) => Promise<unknown>;
};

// Public (no session): redeems the emailed welcome link. Per-IP cap on FAILED attempts only (a care home shares one
// IP), so the token space can't be probed.
const setPasswordRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 30,
  skipSuccessfulRequests: true,
  message: 'Too many attempts. Please try again later.',
  keyGenerator: (c) => `set_password:${extractClientIp(c)}`
});

export const accountRouter = new Hono()
  .route('/', accountWorkspacesRouter)
  .get('/', authMiddleware, async (c) => {
    const user = c.get('user')!;

    try {
      const accountData = await getAccountData(user.id);

      return c.json(
        {
          success: true,
          user,
          profile: accountData.profile,
          organizations: accountData.organizations,
          licenseFeatures: accountData.licenseFeatures
        },
        200
      );
    } catch (error) {
      return handleError(c, error, 'Failed to fetch account data');
    }
  })
  .put('/profile', authMiddleware, zValidator('json', ZUpdateProfile), async (c) => {
    const user = c.get('user')!;

    try {
      const validatedData = c.req.valid('json');

      const updatedProfile = await updateUser(user.id, validatedData);

      return c.json(
        {
          success: true,
          profile: updatedProfile
        },
        200
      );
    } catch (error) {
      return handleError(c, error, 'Failed to update profile');
    }
  })
  .post('/view-as-student-token', authMiddleware, async (c) => {
    const user = c.get('user')!;

    try {
      // Self sign-in only — mints a login-link token for the current user so they
      // can be auto-authenticated on the org domain to preview the student experience.
      const token = await createViewAsStudentToken({ id: user.id, email: user.email });

      return c.json(
        {
          success: true,
          data: { token }
        },
        200
      );
    } catch (error) {
      return handleError(c, error, 'Failed to create view-as-student token');
    }
  })
  // Learner welcome email: set a first password from the emailed one-time link (7 days, single use). PUBLIC - the
  // token is the credential. Every failure is the same generic error. Same length rules as change-password.
  .post(
    '/set-password',
    setPasswordRateLimit,
    zValidator('json', z.object({ token: z.string().min(1).max(200), newPassword: z.string().min(8).max(128) })),
    async (c) => {
      try {
        const { token, newPassword } = c.req.valid('json');
        const { email } = await consumeSetPasswordToken(token, newPassword);
        return c.json({ success: true, data: { email } }, 200);
      } catch (error) {
        return handleError(c, error, 'This link is invalid or has expired');
      }
    }
  )
  // Read-only link status for the set-password page (valid / used / expired). PUBLIC, same limiter; never consumes the token.
  .post(
    '/set-password/check',
    setPasswordRateLimit,
    zValidator('json', z.object({ token: z.string().min(1).max(200) })),
    async (c) => {
      try {
        const { token } = c.req.valid('json');
        const status = await checkSetPasswordToken(token);
        return c.json({ success: true, data: { status } }, 200);
      } catch (error) {
        return handleError(c, error, 'Failed to check link');
      }
    }
  )
  // Self-service password change. Clears the mustChangePassword flag (force-change-on-first-login) on
  // success. Used both by the forced first-login gate and normal settings.
  //
  // Forced first-login change: the user signed in with the temporary password moments ago (an admin reset
  // deletes every older session), so asking them to type it again only proves the same thing twice — and
  // learners got stuck there, retrying a 12-character temp password dozens of times. While the flag is set,
  // the new password is written directly, no current password needed. Never for an impersonated session: an
  // admin "viewing as" a learner must not be able to set that learner's password.
  .post(
    '/change-password',
    authMiddleware,
    zValidator('json', z.object({ currentPassword: z.string().optional(), newPassword: z.string().min(8).max(128) })),
    async (c) => {
      const user = c.get('user')!;
      const session = c.get('session') as { impersonatedBy?: string | null } | undefined;
      const { currentPassword, newPassword } = c.req.valid('json');

      const profileRow = await getProfileById(user.id);
      const mustChangePassword = !!(profileRow?.settings as Record<string, unknown> | null | undefined)
        ?.mustChangePassword;

      if (mustChangePassword && !session?.impersonatedBy) {
        await setCredentialPassword(user.id, newPassword);
      } else {
        if (!currentPassword) {
          throw new AppError('Enter your current password.', ErrorCodes.VALIDATION_ERROR, 400);
        }
        try {
          await changePasswordApi.changePassword({
            body: { currentPassword, newPassword, revokeOtherSessions: false },
            headers: c.req.raw.headers
          });
        } catch {
          // The new password already passed length validation above, so a failure here is the current password.
          throw new AppError('Your current password is incorrect.', ErrorCodes.VALIDATION_ERROR, 400);
        }
      }

      await updateProfile(user.id, { settings: { mustChangePassword: false } });
      return c.json({ success: true }, 200);
    }
  )
  // Live-presence heartbeat: the client pings this every ~60s while the app is open. Bumps the current
  // session's updated_at so the admin "Online now" panel (which reads sessions refreshed within 5 min) is
  // accurate. Cheap single-row update; failures are swallowed (presence is best-effort).
  .post('/heartbeat', authMiddleware, async (c) => {
    const session = c.get('session')!;
    try {
      await touchSession(session.id);
    } catch (error) {
      console.error('[heartbeat] touchSession failed (non-fatal):', error);
    }
    return c.json({ success: true }, 200);
  })
  // "Return to admin" — end an impersonation session. Proof is the signed imp_admin cookie (the current
  // session is the impersonated learner/tutor, so this can't be admin-gated). Mints a login-link back to the
  // admin and clears the impersonation cookies.
  .post('/stop-impersonating', authMiddleware, async (c) => {
    try {
      const raw = await getSignedCookie(c, IMP_COOKIE_SECRET, 'imp_admin');
      if (!raw) throw new AppError('You are not impersonating anyone', ErrorCodes.VALIDATION_ERROR, 400);
      let parsed: { adminUserId?: string; adminEmail?: string };
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new AppError('Invalid impersonation state', ErrorCodes.VALIDATION_ERROR, 400);
      }
      if (!parsed.adminUserId || !parsed.adminEmail) {
        throw new AppError('Invalid impersonation state', ErrorCodes.VALIDATION_ERROR, 400);
      }
      const token = await mintReturnToAdminToken(parsed.adminUserId, parsed.adminEmail);
      deleteCookie(c, 'imp_admin', { path: '/' });
      deleteCookie(c, 'impersonating', { path: '/' });
      return c.json(
        {
          success: true,
          data: { loginLinkPath: `/api/auth/login-link?token=${encodeURIComponent(token)}&redirect=/` }
        },
        200
      );
    } catch (error) {
      return handleError(c, error, 'Failed to return to admin');
    }
  })
  .get('/profile', authMiddleware, async (c) => {
    const user = c.get('user')!;

    try {
      const profile = await getProfileById(user.id);

      if (!profile) {
        return c.json(
          {
            success: false,
            error: 'Profile not found'
          },
          404
        );
      }

      return c.json(
        {
          success: true,
          profile
        },
        200
      );
    } catch (error) {
      return handleError(c, error, 'Failed to fetch profile');
    }
  });
