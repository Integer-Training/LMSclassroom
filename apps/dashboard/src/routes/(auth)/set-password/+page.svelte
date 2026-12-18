<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { page } from '$app/state';
  import { AuthUI } from '$features/ui';
  import { classroomio } from '$lib/utils/services/api';
  import * as Field from '@cio/ui/base/field';
  import { Password } from '@cio/ui/custom/password';
  import { Button } from '@cio/ui/base/button';
  import * as Card from '@cio/ui/base/card';

  // Learner welcome email: the emailed one-time link lands here (/set-password?token=...). The token is read once
  // and then stripped from the address bar so it isn't left in history / screenshots. The page has no-referrer so the
  // token can't leak through a Referer header. The token is also kept in sessionStorage so a refresh still works.
  // On mount a read-only check says whether the link is valid / already used / expired, so a learner who set their
  // password from the OTHER channel (email vs text, same link) sees a clear page instead of a form that fails.

  const STORAGE_KEY = 'welcome-set-password-token';
  const DEAD_LINK = 'This link is invalid or has expired. Ask your tutor or admin to resend your welcome email.';

  let token = $state('');
  let password = $state('');
  let confirmPassword = $state('');
  let submitting = $state(false);
  let error = $state('');
  let dead = $state(false);
  let checking = $state(true);
  let linkState = $state<'form' | 'used' | 'expired'>('form');

  function clearStoredToken() {
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // storage unavailable
    }
  }

  const mismatch = $derived(!!password && !!confirmPassword && password !== confirmPassword);
  const tooShort = $derived(password.length > 0 && password.length < 8);
  const tooLong = $derived(password.length > 128);
  const canSubmit = $derived(password.length >= 8 && !tooLong && password === confirmPassword && !submitting);

  onMount(async () => {
    const fromUrl = page.url.searchParams.get('token') ?? '';
    let stored = '';
    try {
      stored = sessionStorage.getItem(STORAGE_KEY) ?? '';
      if (fromUrl) sessionStorage.setItem(STORAGE_KEY, fromUrl);
    } catch {
      // storage unavailable: the URL token still works for this load
    }
    token = fromUrl || stored;
    if (!token) {
      dead = true;
      checking = false;
      return;
    }
    // Strip the token from the address bar / history entry (keeps SvelteKit's own history state intact).
    if (fromUrl) window.history.replaceState(window.history.state, '', window.location.pathname);

    try {
      const res = await classroomio.account['set-password'].check.$post({ json: { token } });
      const body = (await res.json()) as { success?: boolean; data?: { status?: string } };
      const status = body.data?.status;
      if (res.ok && status === 'used') linkState = 'used';
      else if (res.ok && status === 'expired') linkState = 'expired';
      if (linkState !== 'form') clearStoredToken();
    } catch {
      // A flaky check must never lock a learner out: show the form, the server still validates on submit.
    } finally {
      checking = false;
    }
  });

  async function submit() {
    if (!canSubmit) return;
    error = '';
    submitting = true;
    try {
      const res = await classroomio.account['set-password'].$post({ json: { token, newPassword: password } });
      const body = (await res.json()) as { success?: boolean; data?: { email?: string | null }; error?: string };
      if (res.ok && body.success) {
        const email = body.data?.email ? `?email=${encodeURIComponent(body.data.email)}` : '';
        // Hard navigation: a clean slate for the login page (no leftover state from this form).
        clearStoredToken();
        window.location.assign(`/login${email}`);
        return;
      }
      if (res.status === 400 || res.status === 404) {
        clearStoredToken();
        linkState = 'used';
        return;
      }
      error =
        res.status === 429 ? 'Too many attempts. Please try again later.' : 'Something went wrong. Please try again.';
    } catch (e) {
      // The api client throws on any non-2xx; 400 is the API's one generic bad-link answer.
      const status = (e as { status?: number } | null)?.status;
      if (status === 400 || status === 404) {
        clearStoredToken();
        linkState = 'used';
      } else if (status === 429) error = 'Too many attempts. Please try again later.';
      else error = 'Something went wrong. Please try again.';
    } finally {
      submitting = false;
    }
  }
</script>

<svelte:head>
  <title>Set your password - Integer Training LMS</title>
  <meta name="referrer" content="no-referrer" />
  <meta name="robots" content="noindex" />
</svelte:head>

<AuthUI isLogin={false} handleSubmit={submit} showOnlyContent={true} isLoading={submitting} showLogo={true}>
  {#if checking && !dead}
    <p class="ui:text-muted-foreground ui:text-sm" role="status">Checking your link...</p>
  {:else if linkState === 'used'}
    <div class="ui:flex ui:flex-col ui:gap-4">
      <div>
        <Card.Title class="ui:text-xl">This link has already been used</Card.Title>
        <Card.Description class="ui:mt-2">
          If you've already set your password from the link in your welcome email or text message, you're all set — log
          in with your email address and the password you chose.
        </Card.Description>
        <Card.Description class="ui:mt-2">
          Haven't set a password yet? Use the most recent welcome message we sent you, or choose "Forgot your password?"
          below.
        </Card.Description>
      </div>
      <Button type="button" class="ui:w-full" onclick={() => goto(resolve('/login', {}))}>Go to login</Button>
      <a class="ui:text-primary ui:text-center ui:text-sm ui:hover:underline" href={resolve('/forgot', {})}>
        Forgot your password?
      </a>
    </div>
  {:else if linkState === 'expired'}
    <div class="ui:flex ui:flex-col ui:gap-4">
      <div>
        <Card.Title class="ui:text-xl">This link has expired</Card.Title>
        <Card.Description class="ui:mt-2">
          Set-password links last 7 days. Ask your tutor or admin to resend your welcome email and text.
        </Card.Description>
      </div>
      <Button type="button" class="ui:w-full" onclick={() => goto(resolve('/login', {}))}>Go to login</Button>
    </div>
  {:else if dead}
    <div class="ui:flex ui:flex-col ui:gap-4">
      <div>
        <Card.Title class="ui:text-xl">Link not valid</Card.Title>
        <Card.Description class="ui:mt-2">{DEAD_LINK}</Card.Description>
      </div>
      <Button type="button" class="ui:w-full" onclick={() => goto(resolve('/login', {}))}>Go to login</Button>
    </div>
  {:else}
    <div class="ui:flex ui:flex-col ui:gap-6">
      <div>
        <Card.Title class="ui:text-xl">Set your password</Card.Title>
        <Card.Description class="ui:mt-2">Choose a password to access your learning portal.</Card.Description>
      </div>
      <Field.Field>
        <Field.Label for="password">New password</Field.Label>
        <Field.Content>
          <Password
            id="password"
            bind:value={password}
            placeholder="************"
            disabled={submitting}
            autocomplete="new-password"
          />
          {#if tooShort || tooLong}
            <Field.Error>{tooLong ? 'Use at most 128 characters.' : 'Use at least 8 characters.'}</Field.Error>
          {:else}
            <Field.Description>At least 8 characters</Field.Description>
          {/if}
        </Field.Content>
      </Field.Field>
      <Field.Field>
        <Field.Label for="confirmPassword">Confirm password</Field.Label>
        <Field.Content>
          <Password
            id="confirmPassword"
            bind:value={confirmPassword}
            placeholder="************"
            disabled={submitting}
            aria-invalid={mismatch ? 'true' : undefined}
            autocomplete="new-password"
          />
          {#if mismatch}
            <Field.Error>The passwords do not match.</Field.Error>
          {/if}
        </Field.Content>
      </Field.Field>
      {#if error}
        <p class="ui:text-destructive text-sm" role="alert">{error}</p>
      {/if}
      <Button type="submit" disabled={!canSubmit} loading={submitting} class="ui:w-full">Set password</Button>
    </div>
  {/if}
</AuthUI>
