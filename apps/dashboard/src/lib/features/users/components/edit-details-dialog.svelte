<script lang="ts">
  import { untrack } from 'svelte';
  import * as Dialog from '@cio/ui/base/dialog';
  import { Button } from '@cio/ui/base/button';
  import { Input } from '@cio/ui/base/input';
  import { snackbar } from '$features/ui/snackbar/store';
  import IdVerificationControl from '$features/registrations/components/id-verification-control.svelte';
  import LearnerPiiForm from '$features/users/components/learner-pii-form.svelte';
  import { normaliseUkMobile } from '@cio/utils/functions';
  import { usersApi, EMPTY_LEARNER_PROFILE, type LearnerProfile } from '$features/users/api/users.svelte';

  // Admin "Edit details" for a tutor or learner: the display NAME (updates both name columns server-side)
  // and, for learners, the enrolment PII. Email is locked. Name is saved only if changed, then PII only if changed.

  interface Props {
    open: boolean;
    /** Organisation member id (what the details/profile endpoints take) — NOT the profile id. */
    memberId: number | null;
    name: string;
    email: string;
    isLearner: boolean;
    /** Learner PROFILE id: enables the ID-verification control (learners only). */
    learnerProfileId?: string | null;
    onDone?: () => void;
  }

  let { open = $bindable(), memberId, name, email, isLearner, learnerProfileId = null, onDone }: Props = $props();

  let nameValue = $state('');
  let profileForm = $state<LearnerProfile>({ ...EMPTY_LEARNER_PROFILE });
  let profileSnapshot = $state('');
  let profileLoading = $state(false);
  // Learner UK mobile (admin-only). Shown as the stored +447… form; edited freely, normalised on save.
  let mobileValue = $state('');
  let mobileSnapshot = $state('');
  let busy = $state(false);

  // Re-seed only when the dialog opens for a member; the form state is written here, so it must not be tracked
  // (reading it would re-run this effect on every write — an update-depth loop).
  $effect(() => {
    if (!open || memberId == null) return;
    const id = memberId;
    const seedName = name;
    const learner = isLearner;
    untrack(() => {
      nameValue = seedName;
      profileForm = { ...EMPTY_LEARNER_PROFILE };
      profileSnapshot = JSON.stringify(profileForm);
      mobileValue = '';
      mobileSnapshot = '';
      if (!learner) return;
      profileLoading = true;
      usersApi.getProfile(id).then((loaded) => {
        if (memberId !== id) return;
        const { mobile, ...pii } = loaded ?? ({} as { mobile?: string | null });
        profileForm = { ...EMPTY_LEARNER_PROFILE, ...pii };
        mobileValue = mobile ?? '';
        mobileSnapshot = mobileValue;
        profileSnapshot = JSON.stringify(profileForm);
        profileLoading = false;
      });
    });
  });

  const nameChanged = $derived(nameValue.trim() !== name.trim());
  const profileChanged = $derived(isLearner && !profileLoading && JSON.stringify(profileForm) !== profileSnapshot);

  const mobileChanged = $derived(isLearner && !profileLoading && mobileValue.trim() !== mobileSnapshot.trim());
  // Blank is fine (clears it); anything else must be a UK mobile.
  const mobileInvalid = $derived(mobileChanged && mobileValue.trim() !== '' && !normaliseUkMobile(mobileValue));

  async function submit() {
    if (memberId == null || busy || mobileInvalid) return;
    busy = true;
    try {
      if (nameChanged || mobileChanged) {
        const ok = await usersApi.updateDetails(
          memberId,
          nameValue.trim(),
          mobileChanged ? (normaliseUkMobile(mobileValue) ?? '') : undefined
        );
        if (!ok) return;
      }
      if (profileChanged) {
        const ok = await usersApi.saveProfile(memberId, profileForm);
        if (!ok) return;
      }
      if ((nameChanged || mobileChanged) && !profileChanged) snackbar.success('Details updated');
      open = false;
      onDone?.();
    } finally {
      busy = false;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="max-h-[85vh] w-full max-w-md overflow-y-auto [&>*]:min-w-0">
    <Dialog.Header>
      <Dialog.Title>Edit details</Dialog.Title>
      <Dialog.Description>
        Update this {isLearner ? 'learner' : 'tutor'}'s name{isLearner ? ' and enrolment details' : ''}.
      </Dialog.Description>
    </Dialog.Header>
    <div class="space-y-3">
      <div class="space-y-1">
        <label for="edit-details-name" class="text-sm font-medium">Full name</label>
        <Input id="edit-details-name" bind:value={nameValue} maxlength={200} />
      </div>
      <div class="space-y-1">
        <label for="edit-details-email" class="text-sm font-medium">Email</label>
        <Input id="edit-details-email" value={email} disabled />
        <p class="ui:text-muted-foreground text-xs">Email can't be changed</p>
      </div>
      {#if isLearner}
        <div class="space-y-1">
          <label for="edit-details-mobile" class="text-sm font-medium">Mobile (optional)</label>
          <Input
            id="edit-details-mobile"
            type="tel"
            inputmode="tel"
            autocomplete="off"
            placeholder="07…"
            bind:value={mobileValue}
            disabled={profileLoading}
            maxlength={40}
          />
          {#if mobileInvalid}
            <p class="text-destructive text-xs">Enter a UK mobile number (07…)</p>
          {:else}
            <p class="ui:text-muted-foreground text-xs">Used for the welcome text message. Leave blank for none.</p>
          {/if}
        </div>
        <LearnerPiiForm bind:form={profileForm} loading={profileLoading} />
        {#if learnerProfileId}
          {#key learnerProfileId}
            <IdVerificationControl learnerId={learnerProfileId} />
          {/key}
        {/if}
      {/if}
      <Dialog.Footer class="pt-2">
        <Button variant="outline" onclick={() => (open = false)} disabled={busy}>Cancel</Button>
        <Button
          onclick={submit}
          loading={busy}
          disabled={busy ||
            profileLoading ||
            !nameValue.trim() ||
            mobileInvalid ||
            (!nameChanged && !profileChanged && !mobileChanged)}
        >
          Save
        </Button>
      </Dialog.Footer>
    </div>
  </Dialog.Content>
</Dialog.Root>
