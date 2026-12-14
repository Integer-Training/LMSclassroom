import { beforeEach, describe, expect, it, vi } from 'vitest';

// createLearner + welcome email: auto mode sends (and reports the status), an engine failure never fails the
// creation, any other mode sends nothing. Also the public POST /account/set-password route.

const mode = vi.hoisted(() => ({ value: 'auto' as 'off' | 'manual' | 'auto' }));
const sendWelcomeEmail = vi.hoisted(() => vi.fn());
vi.mock('@api/services/organization/welcome-email', () => ({
  welcomeEmailMode: () => mode.value,
  sendWelcomeEmail,
  resendWelcomeEmail: vi.fn(),
  consumeSetPasswordToken: vi.fn()
}));
vi.mock('@api/services/organization/users', () => ({
  createOrgUser: vi.fn(async () => ({ userId: 'u-new', temporaryPassword: 'Temp-Pass-1' }))
}));
vi.mock('@api/services/organization/learner-courses', () => ({
  enrolNewLearner: vi.fn(async () => undefined),
  validateNewLearnerEnrolments: vi.fn(async () => undefined)
}));

import { createLearner } from '@api/services/organization/management';

const actor = { authenticated: true, userId: 'admin-1', orgId: 'o-1', role: 'ADMIN' } as never;
const input = { firstName: 'Lee', lastName: 'Learner', email: 'lee@e2e.local', courseId: 'c-1', tutorId: 't-1' };

beforeEach(() => {
  vi.clearAllMocks();
  mode.value = 'auto';
});

describe('createLearner welcome email', () => {
  it('auto: sends and reports the status; temp password still returned', async () => {
    sendWelcomeEmail.mockResolvedValue({ status: 'sent' });
    const r = await createLearner(actor, input);
    expect(sendWelcomeEmail).toHaveBeenCalledWith('u-new', { actorId: 'admin-1', orgId: 'o-1' });
    expect(r.welcomeEmail).toEqual({ status: 'sent' });
    expect(r.temporaryPassword).toBe('Temp-Pass-1');
  });

  it('engine failure (or a throw) never fails the creation', async () => {
    sendWelcomeEmail.mockResolvedValue({ status: 'failed', reason: 'engine_http_500' });
    expect((await createLearner(actor, input)).welcomeEmail).toEqual({ status: 'failed' });
    sendWelcomeEmail.mockRejectedValue(new Error('boom'));
    const r = await createLearner(actor, input);
    expect(r.userId).toBe('u-new');
    expect(r.welcomeEmail).toEqual({ status: 'failed' });
  });

  it('tickbox true in manual mode sends', async () => {
    mode.value = 'manual';
    sendWelcomeEmail.mockResolvedValue({ status: 'sent' });
    const r = await createLearner(actor, { ...input, sendWelcomeEmail: true });
    expect(sendWelcomeEmail).toHaveBeenCalledTimes(1);
    expect(r.welcomeEmail).toEqual({ status: 'sent' });
  });

  it.each(['manual', 'auto'] as const)('tickbox false in %s mode sends nothing (not_requested)', async (m) => {
    mode.value = m;
    const r = await createLearner(actor, { ...input, sendWelcomeEmail: false });
    expect(sendWelcomeEmail).not.toHaveBeenCalled();
    expect(r.welcomeEmail).toEqual({ status: 'skipped', reason: 'not_requested' });
  });

  it('mode off never sends, even when ticked', async () => {
    mode.value = 'off';
    const r = await createLearner(actor, { ...input, sendWelcomeEmail: true });
    expect(sendWelcomeEmail).not.toHaveBeenCalled();
    expect(r.welcomeEmail).toEqual({ status: 'skipped' });
  });

  it.each(['off', 'manual'] as const)('%s: sends nothing', async (m) => {
    mode.value = m;
    const r = await createLearner(actor, input);
    expect(sendWelcomeEmail).not.toHaveBeenCalled();
    expect(r.welcomeEmail).toEqual({ status: 'skipped' });
  });
});
