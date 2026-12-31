<script lang="ts">
  import { tick, untrack } from 'svelte';
  import NativeKeychainNotice from './NativeKeychainNotice.svelte';
  import { openExternal } from '../platform/actions';
  import type { AuthPort, AuthState, SyncState } from '../sync/service-types';
  let {
    auth,
    value,
    native = false,
    supportFallback = false,
    browser = false,
    staged = false,
    catalog = false,
    setupRestart,
    onrestartsetup,
  }: {
    auth: AuthPort;
    value: AuthState;
    native?: boolean;
    supportFallback?: boolean;
    browser?: boolean;
    staged?: boolean;
    catalog?: boolean;
    setupRestart?: SyncState['setupRestart'];
    onrestartsetup?: () => void;
  } = $props();
  let supportError = $state(false);
  async function openSupport() {
    try {
      await openExternal('https://scratchtree.barbajoe.tech/support/');
      supportError = false;
    } catch {
      supportError = true;
    }
  }
  let email = $state(untrack(() => value.email));
  let code = $state('');
  let dialog: HTMLDialogElement;
  let emailInput = $state<HTMLInputElement>();
  let codeInput = $state<HTMLInputElement>();
  const first = $derived(
    value.phase === 'email' || value.phase === 'sending-code',
  );
  let verificationStatus = $state<HTMLElement>();
  let syncStatus = $state<HTMLElement>();
  let joinButton = $state<HTMLButtonElement>();
  let retryButton = $state<HTMLButtonElement>();
  let restartButton = $state<HTMLButtonElement>();
  let emailValid = $state(false);
  let submitting = false;
  let priorPhase = untrack(() => value.phase);
  function mount(node: HTMLDialogElement) {
    dialog = node;
    node.showModal();
    void tick().then(() => {
      emailValid = emailInput?.validity.valid ?? false;
      focusCurrent();
    });
    return { destroy: () => node.close() };
  }
  function focusCurrent() {
    if (value.phase === 'syncing') {
      if (!value.canCancel || value.pendingRecovery) syncStatus?.focus();
      else if (restartButton) restartButton.focus();
      else if (value.join && !setupRestart) joinButton?.focus();
      else if (value.error) (retryButton ?? syncStatus)?.focus();
      else syncStatus?.focus();
    } else if (value.phase === 'verifying') verificationStatus?.focus();
    else if (value.phase === 'code') codeInput?.focus();
    else if (value.phase === 'email') emailInput?.focus();
  }
  $effect(() => {
    const phase = value.phase;
    if (phase === 'code' && priorPhase !== 'code')
      void tick().then(() => codeInput?.focus());
    if (phase === 'verifying' && priorPhase !== 'verifying')
      void tick().then(() => verificationStatus?.focus());
    if (phase === 'email' && priorPhase !== 'email')
      void tick().then(() => {
        emailValid = emailInput?.validity.valid ?? false;
        emailInput?.focus();
      });
    priorPhase = phase;
  });
  $effect(() => {
    const phase = value.phase;
    const canCancel = value.canCancel;
    const join = value.join;
    const error = value.error;
    const restart = setupRestart;
    const pendingRecovery = value.pendingRecovery;
    if (phase === 'syncing') {
      void tick().then(() => {
        if (
          value.phase === phase &&
          value.canCancel === canCancel &&
          value.join === join &&
          value.error === error &&
          setupRestart === restart &&
          value.pendingRecovery === pendingRecovery &&
          (dialog?.contains(document.activeElement) ||
            document.activeElement === document.body)
        )
          focusCurrent();
      });
    }
  });
  function dismiss() {
    if (value.canCancel) auth.dismiss();
  }
  function keydown(event: KeyboardEvent) {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      dismiss();
    }
    if (event.key !== 'Tab') return;
    const controls = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'input:not(:disabled),button:not(:disabled)',
      ),
    );
    if (!controls.length) {
      event.preventDefault();
      return;
    }
    const i = controls.indexOf(document.activeElement as HTMLElement);
    if (
      i < 0 ||
      (event.shiftKey && i === 0) ||
      (!event.shiftKey && i === controls.length - 1)
    ) {
      event.preventDefault();
      controls[event.shiftKey ? controls.length - 1 : 0].focus();
    }
  }
  async function submit() {
    if (submitting) return;
    submitting = true;
    try {
      if (value.phase === 'email' && emailValid) {
        code = '';
        await auth.submitEmail(email.trim());
      } else if (value.phase === 'code' && code.trim())
        await auth.submitCode(code);
    } finally {
      submitting = false;
    }
  }
</script>

<dialog
  class="auth-dialog account-dialog sign-in"
  use:mount
  aria-labelledby="auth-title"
  aria-describedby={value.join && !setupRestart
    ? 'join-counts join-policy'
    : undefined}
  onkeydown={keydown}
  oncancel={(e) => {
    e.preventDefault();
    dismiss();
  }}
  onclick={(e) => {
    const rect = dialog.getBoundingClientRect();
    if (
      e.target === dialog &&
      (e.clientX < rect.left ||
        e.clientX > rect.right ||
        e.clientY < rect.top ||
        e.clientY > rect.bottom)
    )
      dismiss();
  }}
>
  <form
    onsubmit={(e) => {
      e.preventDefault();
      void submit();
    }}
  >
    <header>
      <h2 id="auth-title">Sign in to sync</h2>
      {#if value.phase !== 'syncing'}
        <ol aria-label="Sign-in progress">
          <li aria-current={first ? 'step' : undefined}>
            <span>{first ? '1' : '✓'}</span> Enter email
          </li>
          <li aria-current={!first ? 'step' : undefined}>
            <span>2</span> Verify code
          </li>
        </ol>
      {/if}
    </header>
    <div class="account-body">
      {#if first}
        <p>
          {value.registrationAvailable
            ? 'We’ll email you a sign-in code. You can keep writing locally for free.'
            : 'Sign in with an existing account. Sign-up is coming soon.'}
        </p>
        <label for="auth-email">Email address</label>
        <input
          id="auth-email"
          bind:this={emailInput}
          type="email"
          required
          autocomplete="email"
          aria-describedby={native ? 'auth-keychain-notice' : undefined}
          bind:value={email}
          disabled={value.phase !== 'email'}
          oninput={(e) => (emailValid = e.currentTarget.validity.valid)}
        />
      {:else if value.phase === 'code' || value.phase === 'verifying'}
        <h3>Check your email</h3>
        <p id="code-destination">
          Enter the sign-in code we sent to <strong>{value.email}</strong>.
        </p>
        <label for="auth-code">Email code</label>
        <input
          id="auth-code"
          bind:this={codeInput}
          autocomplete="one-time-code"
          autocapitalize="off"
          spellcheck="false"
          aria-describedby={native
            ? 'code-destination auth-keychain-notice'
            : 'code-destination'}
          bind:value={code}
          disabled={value.phase !== 'code'}
        />
      {/if}
      {#if native}<NativeKeychainNotice id="auth-keychain-notice" />{/if}
      {#if value.error}<p role="alert">{value.error}</p>{/if}
      {#if value.phase === 'verifying'}<p
          role="status"
          tabindex="-1"
          bind:this={verificationStatus}
        >
          {value.pendingRecovery
            ? 'Sign-in is still pending. Close to keep working locally. A late response will not sign you in after closing.'
            : 'Finishing sign in. Please wait.'}
        </p>{/if}
      {#if value.phase === 'syncing' && (!value.join || setupRestart || !value.canCancel || value.pendingRecovery)}<p
          role="status"
          tabindex="-1"
          bind:this={syncStatus}
        >
          {value.restartingSetup
            ? 'Restarting sync setup. Canceling stops further sync. The setup window may already have restarted.'
            : value.pendingRecovery
              ? 'Sync is still pending. You can close this dialog to return to your notes. The submitted change may still finish.'
              : value.join && !setupRestart
                ? 'Merging notes. Please wait.'
                : staged
                  ? value.error && value.canCancel
                    ? 'Email verified. Sync setup is paused.'
                    : 'Email verified. Preparing your synced notes.'
                  : 'Signed in. Initial sync is pending.'}
        </p>{/if}
      {#if value.phase === 'sending-code'}<p role="status">
          Preparing sign-in…
        </p>{/if}
      {#if setupRestart === 'over-limit' && value.phase === 'syncing'}
        <p>Reduce saved text to 36 MB or less before restarting sync setup.</p>
      {/if}
      {#if value.join && !setupRestart}
        <p id="join-counts">
          {browser
            ? 'This browser'
            : supportFallback
              ? 'This device'
              : 'This Mac'} has
          {value.join.localNotes}
          {value.join.localNotes === 1 ? 'note' : 'notes'}. Synced notes: {value
            .join.cloudNotes}.
        </p>
        <p id="join-policy">
          {#if catalog}
            Both sets will be combined here. If both have a copy of the same
            note, the latest saved edit wins. The synced copy wins a tie. Sync
            pauses if the combined notes exceed 36 MB. You can keep writing
            locally.
          {:else}
            Both sets of notes will sync to your account. If a note is in both
            sets, the most recently changed version is kept.
          {/if}
        </p>
      {/if}
      {#if supportFallback}
        <p>
          <button type="button" onclick={() => void openSupport()}
            >Scratchtree Support</button
          >
        </p>
        {#if supportError}<p role="alert">
            Could not open support. Visit
            https://scratchtree.barbajoe.tech/support/ in your browser.
          </p>{/if}
      {/if}
    </div>
    <div class="auth-actions">
      {#if value.phase === 'code' && auth.restartSignIn}
        <button
          type="button"
          class="start-action"
          onclick={() => {
            code = '';
            auth.restartSignIn?.();
          }}>Change email</button
        >
      {/if}
      {#if value.canCancel}<button type="button" onclick={dismiss}
          >{first || value.phase === 'code' ? 'Cancel' : 'Close'}</button
        >{/if}
      {#if staged && value.phase === 'syncing' && value.authenticated && value.canCancel && !value.pendingRecovery && (value.error || value.join || value.restartingSetup)}
        <button type="button" onclick={() => void auth.signOut()}
          >Cancel sync setup</button
        >
      {/if}
      {#if value.phase === 'syncing' && value.error && setupRestart && onrestartsetup}
        {#if !value.join}<button
            type="button"
            bind:this={retryButton}
            onclick={() => void auth.retrySync()}>Retry sync</button
          >{/if}
        {#if setupRestart === 'available'}<button
            type="button"
            bind:this={restartButton}
            onclick={onrestartsetup}>Restart sync setup</button
          >{/if}
      {:else if value.join}
        <button
          type="button"
          bind:this={joinButton}
          disabled={!auth.mergeNotes ||
            !value.canCancel ||
            value.pendingRecovery}
          onclick={() => void auth.mergeNotes?.()}>Merge notes</button
        >
      {:else if value.phase === 'syncing' && value.error}<button
          type="button"
          bind:this={retryButton}
          onclick={() => void auth.retrySync()}>Retry sync</button
        >
      {:else if value.phase === 'email' || value.phase === 'sending-code'}<button
          type="submit"
          class="primary"
          disabled={value.phase !== 'email' || !emailValid}>Send code</button
        >
      {:else if value.phase === 'code' || value.phase === 'verifying'}
        <button
          type="submit"
          class="primary"
          disabled={value.phase !== 'code' || !code.trim()}>Verify code</button
        >{/if}
    </div>
  </form>
</dialog>
