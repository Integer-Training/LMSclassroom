import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// Learner welcome email: one-time set-password token (hash-only storage, single use, expiry, resend invalidates),
// the engine call (never throws; off = nothing), and the public set-password route. The DB is an in-memory fake.

type Cond = { op: string; col?: string; val?: unknown; conds?: Cond[]; pattern?: string };
const col = vi.hoisted(() => (name: string) => ({ __col: name }));

const store = vi.hoisted(() => ({ verification: [] as Record<string, any>[], audits: [] as Record<string, any>[] }));
const envMock = vi.hoisted(() => ({
  env: {
    WELCOME_EMAIL_MODE: 'auto' as 'off' | 'manual' | 'auto',
    EMAIL_ENGINE_URL: 'http://127.0.0.1:59100' as string | undefined,
    EMAIL_ENGINE_KEY: 'k-test' as string | undefined,
    DASHBOARD_ORIGIN: 'https://learn.example.test',
    NODE_ENV: 'test'
  }
}));

const matches = vi.hoisted(() => {
  const m = (row: Record<string, any>, c: any): boolean => {
    if (c.op === 'and') return c.conds.every((x: any) => m(row, x));
    if (c.op === 'eq') return row[c.col] === c.val;
    if (c.op === 'gt') return row[c.col] > c.val;
    if (c.op === 'like') return String(row[c.col]).startsWith(String(c.pattern).replace('%', ''));
    return true;
  };
  return m;
});

vi.mock('@cio/core/config/env', () => envMock);
vi.mock('@cio/core/config/dashboard-url', () => ({
  getDashboardBaseUrl: () => envMock.env.DASHBOARD_ORIGIN
}));
vi.mock('@cio/db/schema', () => ({
  verification: { identifier: col('identifier'), value: col('value'), expiresAt: col('expiresAt') },
  auditEvent: { id: col('id'), entityId: col('entityId'), action: col('action'), occurredAt: col('occurredAt') }
}));
vi.mock('@cio/db/drizzle', () => ({
  and: (...conds: Cond[]) => ({ op: 'and', conds }),
  eq: (c: any, val: unknown) => ({ op: 'eq', col: c.__col, val }),
  gt: (c: any, val: unknown) => ({ op: 'gt', col: c.__col, val }),
  like: (c: any, pattern: string) => ({ op: 'like', col: c.__col, pattern }),
  inArray: () => ({ op: 'true' }),
  sql: () => ({ op: 'true' }),
  db: {
    delete: () => ({
      where: (cond: Cond) => {
        const run = () => {
          const gone = store.verification.filter((r) => matches(r, cond));
          store.verification = store.verification.filter((r) => !gone.includes(r));
          return gone;
        };
        return {
          then: (res: any, rej: any) => Promise.resolve(run()).then(res, rej),
          returning: () => Promise.resolve(run().map((r) => ({ value: r.value })))
        };
      }
    }),
    insert: () => ({
      values: async (v: Record<string, any>) => {
        store.verification.push({ ...v });
      }
    }),
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => store.audits.slice(0, 1) }) })
    })
  }
}));

const recordAudit = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@cio/db/audit', () => ({
  recordAudit,
  AUDIT_ACTIONS: {
    WELCOME_EMAIL_SENT: 'welcome_email.sent',
    WELCOME_EMAIL_FAILED: 'welcome_email.failed',
    WELCOME_PASSWORD_SET: 'welcome_email.password_set'
  }
}));

const profiles = vi.hoisted(() => ({
  'u-1': { id: 'u-1', email: 'l@e2e.local', fullname: 'Lee Learner', status: 'ACTIVE' } as Record<string, any>
}));
const getProfileById = vi.hoisted(() => vi.fn(async (id: string) => (profiles as any)[id]));
const updateProfile = vi.hoisted(() => vi.fn(async () => undefined));
const authNames = vi.hoisted(() => ({}) as Record<string, string | null>);
const getAuthUserName = vi.hoisted(() => vi.fn(async (id: string) => authNames[id] ?? null));
const phones = vi.hoisted(() => ({}) as Record<string, string | null>);
const getProfilePhone = vi.hoisted(() => vi.fn(async (id: string) => phones[id] ?? null));
vi.mock('@cio/db/queries/auth', () => ({ getProfileById, getAuthUserName, updateProfile, getProfilePhone }));
const setCredentialPassword = vi.hoisted(() => vi.fn((..._a: unknown[]) => undefined));
const deleteSessionsByUserId = vi.hoisted(() => vi.fn((..._a: unknown[]) => undefined));
const redeemWelcomeToken = vi.hoisted(() =>
  vi.fn(async (identifier: string, pw: string) => {
    const row = store.verification.find((r) => r.identifier === identifier && r.expiresAt > new Date());
    if (!row) return null;
    store.verification = store.verification.filter((r) => r !== row);
    const profile = (profiles as any)[row.value];
    if (!profile || profile.status !== 'ACTIVE') return null;
    setCredentialPassword(row.value, pw);
    updateProfile(row.value, { settings: { mustChangePassword: false } });
    deleteSessionsByUserId(row.value);
    return { userId: row.value, email: profile.email as string };
  })
);
const deleteWelcomeTokensForUser = vi.hoisted(() =>
  vi.fn(async (userId: string, except?: string) => {
    store.verification = store.verification.filter(
      (r) => !(r.value === userId && r.identifier.startsWith('welcome-set-password:') && r.identifier !== except)
    );
  })
);
const getWelcomeTokenState = vi.hoisted(() =>
  vi.fn(async (identifier: string) => {
    const row = store.verification.find((r) => r.identifier === identifier);
    if (!row) return null;
    return row.expiresAt > new Date() ? 'valid' : 'expired';
  })
);
vi.mock('@cio/db/queries/organization', () => ({
  WELCOME_TOKEN_PREFIX: 'welcome-set-password:',
  deleteWelcomeTokensForUser,
  redeemWelcomeToken,
  getWelcomeTokenState
}));
vi.mock('@cio/db/queries/allocation', () => ({
  listLearnerCourseMemberships: vi.fn(async () => [{ status: 'enrolled', title: 'iCQ L5 Adult Care' }]),
  listTutorLinksForLearners: vi.fn(async () => [{ tutorName: 'Tia Tutor' }])
}));

import {
  checkSetPasswordToken,
  consumeSetPasswordToken,
  mintSetPasswordToken,
  resendWelcomeEmail,
  sendWelcomeEmail
} from '@api/services/organization/welcome-email';

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  store.verification = [];
  store.audits = [];
  for (const k of Object.keys(phones)) delete phones[k];
  envMock.env.WELCOME_EMAIL_MODE = 'auto';
  envMock.env.EMAIL_ENGINE_URL = 'http://127.0.0.1:59100';
  envMock.env.EMAIL_ENGINE_KEY = 'k-test';
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ accepted: 1, deduped: 0, errors: [] }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('set-password token', () => {
  it('stores only a hash, never the raw token', async () => {
    const { token } = await mintSetPasswordToken('u-1');
    expect(store.verification).toHaveLength(1);
    expect(JSON.stringify(store.verification)).not.toContain(token);
    expect(store.verification[0].identifier).toMatch(/^welcome-set-password:[0-9a-f]{64}$/);
    expect(store.verification[0].value).toBe('u-1');
    const ttl = store.verification[0].expiresAt.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(6.9 * 86400_000);
    expect(ttl).toBeLessThanOrEqual(7 * 86400_000);
  });

  it('is single use, sets the password, clears mustChangePassword and revokes sessions', async () => {
    const { token } = await mintSetPasswordToken('u-1');
    const out = await consumeSetPasswordToken(token, 'a-new-password');
    expect(out.email).toBe('l@e2e.local');
    expect(setCredentialPassword).toHaveBeenCalledWith('u-1', 'a-new-password');
    expect(updateProfile).toHaveBeenCalledWith('u-1', { settings: { mustChangePassword: false } });
    expect(deleteSessionsByUserId).toHaveBeenCalledWith('u-1');
    await expect(consumeSetPasswordToken(token, 'another-password')).rejects.toThrow('invalid or has expired');
    expect(setCredentialPassword).toHaveBeenCalledTimes(1);
  });

  it('rejects an expired token', async () => {
    const { token } = await mintSetPasswordToken('u-1');
    store.verification[0].expiresAt = new Date(Date.now() - 1000);
    await expect(consumeSetPasswordToken(token, 'a-new-password')).rejects.toThrow('invalid or has expired');
    expect(setCredentialPassword).not.toHaveBeenCalled();
  });

  it('rejects unknown tokens and suspended users with the same error', async () => {
    await expect(consumeSetPasswordToken('nope', 'a-new-password')).rejects.toThrow('invalid or has expired');
    const { token } = await mintSetPasswordToken('u-1');
    profiles['u-1'].status = 'DEACTIVATED';
    await expect(consumeSetPasswordToken(token, 'a-new-password')).rejects.toThrow('invalid or has expired');
    profiles['u-1'].status = 'ACTIVE';
    expect(setCredentialPassword).not.toHaveBeenCalled();
  });

  it('a successful resend invalidates the earlier link', async () => {
    const first = await mintSetPasswordToken('u-1');
    const r = await sendWelcomeEmail('u-1', { orgId: 'o-1' });
    expect(r.status).toBe('sent');
    expect(store.verification).toHaveLength(1);
    await expect(consumeSetPasswordToken(first.token, 'a-new-password')).rejects.toThrow('invalid or has expired');
  });

  it('a FAILED resend keeps the last good link and drops the new token', async () => {
    const first = await mintSetPasswordToken('u-1');
    fetchMock.mockResolvedValue(new Response('boom', { status: 500 }));
    expect((await sendWelcomeEmail('u-1', { orgId: 'o-1' })).status).toBe('failed');
    expect(store.verification).toHaveLength(1);
    await expect(consumeSetPasswordToken(first.token, 'a-new-password')).resolves.toBeTruthy();
  });

  it('network failure also keeps the last good link', async () => {
    const first = await mintSetPasswordToken('u-1');
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await sendWelcomeEmail('u-1', { orgId: 'o-1' });
    expect(store.verification).toHaveLength(1);
    await expect(consumeSetPasswordToken(first.token, 'a-new-password')).resolves.toBeTruthy();
  });

  it('writes the audit row without any token', async () => {
    const { token } = await mintSetPasswordToken('u-1');
    await consumeSetPasswordToken(token, 'a-new-password');
    expect(JSON.stringify(recordAudit.mock.calls)).not.toContain(token);
  });
});

describe('checkSetPasswordToken (read-only link status)', () => {
  it('valid for a live token, and does not consume it', async () => {
    const { token } = await mintSetPasswordToken('u-1');
    expect(await checkSetPasswordToken(token)).toBe('valid');
    expect(await checkSetPasswordToken(token)).toBe('valid');
    expect(store.verification).toHaveLength(1);
    expect(redeemWelcomeToken).not.toHaveBeenCalled();
    expect(setCredentialPassword).not.toHaveBeenCalled();
    await expect(consumeSetPasswordToken(token, 'a-new-password')).resolves.toBeTruthy();
  });

  it('expired for an expired token, row left in place', async () => {
    const { token } = await mintSetPasswordToken('u-1');
    store.verification[0].expiresAt = new Date(Date.now() - 1000);
    expect(await checkSetPasswordToken(token)).toBe('expired');
    expect(store.verification).toHaveLength(1);
  });

  it('used once the token has been consumed, and for unknown or empty tokens', async () => {
    const { token } = await mintSetPasswordToken('u-1');
    await consumeSetPasswordToken(token, 'a-new-password');
    expect(await checkSetPasswordToken(token)).toBe('used');
    expect(await checkSetPasswordToken('nope')).toBe('used');
    expect(await checkSetPasswordToken('')).toBe('used');
    expect(await checkSetPasswordToken('x'.repeat(201))).toBe('used');
  });

  it('looks up by hash only (the raw token never reaches the db layer)', async () => {
    const { token } = await mintSetPasswordToken('u-1');
    await checkSetPasswordToken(token);
    expect(JSON.stringify(getWelcomeTokenState.mock.calls)).not.toContain(token);
  });
});

describe('sendWelcomeEmail', () => {
  it('mode off: skipped, no token, no fetch', async () => {
    envMock.env.WELCOME_EMAIL_MODE = 'off';
    const r = await sendWelcomeEmail('u-1', { orgId: 'o-1' });
    expect(r.status).toBe('skipped');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store.verification).toHaveLength(0);
  });

  it('posts the event to the engine and audits ids only', async () => {
    const r = await sendWelcomeEmail('u-1', { actorId: 'admin-1', orgId: 'o-1' });
    expect(r.status).toBe('sent');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:59100/api/events');
    expect(init.headers.authorization).toBe('Bearer k-test');
    const body = JSON.parse(init.body);
    expect(body.name).toBe('lms.learner_welcome');
    expect(body.properties.set_password_url).toMatch(/^https:\/\/learn\.example\.test\/set-password\?token=[\w-]{43}$/);
    expect(body.properties.lms_course_name).toBe('iCQ L5 Adult Care');
    expect(body.properties.lms_tutor_name).toBe('Tia Tutor');
    expect(body.contact).toMatchObject({
      email: 'l@e2e.local',
      external_id: 'u-1',
      first_name: 'Lee',
      last_name: 'Learner'
    });
    const token = new URL(body.properties.set_password_url).searchParams.get('token')!;
    expect(JSON.stringify(recordAudit.mock.calls)).not.toContain(token);
    expect(JSON.stringify(recordAudit.mock.calls)).not.toContain('l@e2e.local');
    expect(recordAudit.mock.calls[0][0]).toMatchObject({ action: 'welcome_email.sent', entityId: 'u-1' });
  });

  it('includes the learner mobile (E.164) in the engine contact and reports sms: included; never audited', async () => {
    phones['u-1'] = '+447700900123';
    const r = await sendWelcomeEmail('u-1', { actorId: 'admin-1', orgId: 'o-1' });
    expect(r).toEqual({ status: 'sent', sms: 'included', smsEnding: '123' });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.contact.phone).toBe('+447700900123');
    expect(JSON.stringify(recordAudit.mock.calls)).not.toContain('7700900123');
  });

  it('no mobile on file: contact has no phone key and sms is no_phone', async () => {
    const r = await sendWelcomeEmail('u-1', { actorId: 'admin-1', orgId: 'o-1' });
    expect(r).toEqual({ status: 'sent', sms: 'no_phone' });
    expect('phone' in JSON.parse(fetchMock.mock.calls[0][1].body).contact).toBe(false);
  });

  it('omits last_name for a single-word name and both names for an empty name', async () => {
    profiles['u-1'].fullname = 'Madonna';
    await sendWelcomeEmail('u-1', { orgId: 'o-1' });
    let contact = JSON.parse(fetchMock.mock.calls[0][1].body).contact;
    expect(contact.first_name).toBe('Madonna');
    expect('last_name' in contact).toBe(false);
    profiles['u-1'].fullname = '   ';
    await sendWelcomeEmail('u-1', { orgId: 'o-1' });
    contact = JSON.parse(fetchMock.mock.calls[1][1].body).contact;
    expect('first_name' in contact).toBe(false);
    expect('last_name' in contact).toBe(false);
    expect(contact.email).toBe('l@e2e.local');
    profiles['u-1'].fullname = 'Lee Learner';
  });

  it('greets with the admin-typed auth name, not the profile email-prefix fullname', async () => {
    profiles['u-1'].fullname = 'lee.learner99';
    authNames['u-1'] = 'Lee Anne Learner';
    await sendWelcomeEmail('u-1', { orgId: 'o-1' });
    const contact = JSON.parse(fetchMock.mock.calls[0][1].body).contact;
    expect(contact.first_name).toBe('Lee');
    expect(contact.last_name).toBe('Anne Learner');
    delete authNames['u-1'];
    profiles['u-1'].fullname = 'Lee Learner';
  });

  it('treats a deduped response as sent', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ accepted: 0, deduped: 1 }), { status: 200 }));
    expect((await sendWelcomeEmail('u-1', { orgId: 'o-1' })).status).toBe('sent');
  });

  it('engine 500 -> failed, never throws, audited as failed', async () => {
    fetchMock.mockResolvedValue(new Response('boom', { status: 500 }));
    const r = await sendWelcomeEmail('u-1', { orgId: 'o-1' });
    expect(r).toEqual({ status: 'failed', reason: 'engine_http_500' });
    expect(recordAudit.mock.calls[0][0]).toMatchObject({ action: 'welcome_email.failed' });
  });

  it('network error / timeout -> failed, never throws', async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error('t'), { name: 'TimeoutError' }));
    expect(await sendWelcomeEmail('u-1', { orgId: 'o-1' })).toEqual({ status: 'failed', reason: 'engine_timeout' });
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    expect((await sendWelcomeEmail('u-1', { orgId: 'o-1' })).status).toBe('failed');
  });

  it('2xx with nothing accepted -> failed', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ accepted: 0, deduped: 0, errors: [{}] }), { status: 200 })
    );
    expect((await sendWelcomeEmail('u-1', { orgId: 'o-1' })).status).toBe('failed');
  });

  it('missing engine config -> failed without a fetch', async () => {
    envMock.env.EMAIL_ENGINE_KEY = undefined;
    expect((await sendWelcomeEmail('u-1', { orgId: 'o-1' })).status).toBe('failed');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('resendWelcomeEmail', () => {
  const actor = { authenticated: true, userId: 'admin-1', orgId: 'o-1' } as never;

  it('mode off -> 409', async () => {
    envMock.env.WELCOME_EMAIL_MODE = 'off';
    await expect(resendWelcomeEmail(actor, 'u-1')).rejects.toMatchObject({ statusCode: 409 });
  });

  it('within the cooldown -> 429, nothing sent', async () => {
    store.audits.push({ id: 'a' });
    await expect(resendWelcomeEmail(actor, 'u-1')).rejects.toMatchObject({ statusCode: 429 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('works in manual mode', async () => {
    envMock.env.WELCOME_EMAIL_MODE = 'manual';
    expect((await resendWelcomeEmail(actor, 'u-1')).status).toBe('sent');
  });
});
