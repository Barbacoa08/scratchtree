<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { timestampPresentation } from '../domain/timestamps';
  import { openExternal } from '../platform/actions';
  import {
    stagingOffers,
    type StagingBillingPort,
    type StagingGrant,
    type StagingOffer,
  } from '../sync/staging-account';
  import Icon from './Icon.svelte';

  let {
    billing,
    blocked,
    onmodalchange,
  }: {
    billing: StagingBillingPort;
    blocked: boolean;
    onmodalchange: (open: boolean) => void;
  } = $props();

  let grant = $state.raw<StagingGrant>();
  let open = $state(false);
  let busy = $state('');
  let error = $state('');
  let offer = $state<StagingOffer>('standard-monthly');
  let handoff = $state<{ url: string; label: string }>();
  let trigger: HTMLButtonElement;
  let openPaymentButton = $state<HTMLButtonElement>();
  let heading = $state<HTMLHeadingElement>();
  let generation = 0;
  let awaitReturn = false;
  const headingId = $props.id();
  const labels = {
    setup: 'Setting up sync',
    trial: 'Trial active',
    paid: 'Subscription active',
    grace: 'Payment retry window',
    lifetime: 'Lifetime access',
    'checking-renewal': 'Checking renewal',
    expired: 'Sync paused',
  } as const;
  const canCheckout = $derived(
    grant?.canCheckout ?? (grant?.state === 'expired' && !!grant.trialEndsAt),
  );
  const purchased = $derived(
    stagingOffers.find(({ id }) => id === grant?.offer),
  );

  onMount(() => {
    const unsubscribe = billing.subscribe((next) => (grant = next));
    return () => {
      generation++;
      unsubscribe();
      onmodalchange(false);
    };
  });

  function mountDialog(node: HTMLDialogElement) {
    node.showModal();
    void tick().then(() => {
      if (open) heading?.focus({ preventScroll: true });
    });
    return { destroy: () => node.close() };
  }

  function show() {
    generation++;
    open = true;
    onmodalchange(true);
    void refresh();
  }

  function close() {
    generation++;
    open = false;
    busy = '';
    error = '';
    handoff = undefined;
    onmodalchange(false);
    void tick().then(() => {
      if (!open && document.activeElement === document.body)
        trigger?.focus({ preventScroll: true });
    });
  }

  async function run<T>(pending: string, action: () => Promise<T>) {
    if (busy) return;
    const owner = generation;
    busy = pending;
    error = '';
    try {
      const result = await action();
      if (owner === generation) return result;
    } catch (cause) {
      if (owner === generation)
        error =
          cause instanceof Error ? cause.message : 'Try again when connected.';
    } finally {
      if (owner === generation) busy = '';
    }
  }

  async function refresh() {
    await run('Checking account status…', () => billing.refresh());
  }

  async function restartSetup() {
    await run('Restarting sync setup…', () => billing.resumeSetup());
  }

  async function preparePayment(kind: 'checkout' | 'manage') {
    if (busy) return;
    const owner = generation;
    const initiatingFocus = document.activeElement;
    let newerFocus = false;
    const observeFocus = (event: FocusEvent) => {
      if (event.target !== initiatingFocus && event.target !== document.body)
        newerFocus = true;
    };
    document.addEventListener('focusin', observeFocus);
    handoff = undefined;
    try {
      const url = await run('Preparing your payment link…', () =>
        kind === 'checkout' ? billing.checkout(offer) : billing.manage(),
      );
      if (!url || owner !== generation) return;
      handoff = {
        url,
        label:
          kind === 'checkout'
            ? 'Open checkout in browser'
            : 'Open subscription portal',
      };
      await tick();
      if (
        open &&
        owner === generation &&
        !newerFocus &&
        (document.activeElement === document.body ||
          document.activeElement === initiatingFocus)
      )
        openPaymentButton?.focus({ preventScroll: true });
    } finally {
      document.removeEventListener('focusin', observeFocus);
    }
  }

  async function openPayment() {
    const payment = handoff;
    if (!payment) return;
    const launched = await run('Opening your browser…', async () => {
      await openExternal(payment.url);
      return true;
    });
    if (launched) {
      handoff = undefined;
      awaitReturn = true;
    }
  }

  function refreshOnReturn() {
    if (!open || !awaitReturn) return;
    awaitReturn = false;
    void refresh();
  }
</script>

<svelte:window onfocus={refreshOnReturn} />

<div class="auth-footer">
  <button bind:this={trigger} type="button" disabled={blocked} onclick={show}>
    <Icon name="account" /> Sync account
  </button>
</div>

{#snippet dated(label: string, iso: string)}
  {@const date = timestampPresentation(Date.parse(iso), 'created')}
  <dt>{label}</dt>
  <dd><time datetime={date.datetime}>{date.label}</time></dd>
{/snippet}

{#if open}
  <dialog
    class="auth-dialog"
    aria-labelledby={headingId}
    use:mountDialog
    oncancel={(event) => {
      event.preventDefault();
      close();
    }}
  >
    <h2 id={headingId} tabindex="-1" bind:this={heading}>Sync account</h2>
    {#if grant}
      <p>{grant.email} · {labels[grant.state]}</p>
      <dl>
        {#if purchased}<dt>Subscription</dt>
          <dd>{purchased.name}, {purchased.price} {purchased.cadence}</dd>
        {/if}
        {#if grant.trialEndsAt || (grant.state === 'trial' && grant.accessUntil)}
          {@render dated(
            'Trial ends',
            (grant.trialEndsAt || grant.accessUntil)!,
          )}
        {/if}
        {#if grant.setupEndsAt && !grant.trialEndsAt}
          {@render dated(
            grant.state === 'setup' ? 'Setup ends' : 'Setup ended',
            grant.setupEndsAt,
          )}
        {/if}
        {#if grant.state === 'grace' && grant.accessUntil}
          {@render dated('Payment retry window ends', grant.accessUntil)}
        {:else if grant.state !== 'trial' && grant.accessUntil && (grant.trialEndsAt || !grant.setupEndsAt)}
          {@render dated(
            grant.canSync ? 'Sync access through' : 'Sync access ended',
            grant.accessUntil,
          )}
        {/if}
        {#if grant.renewsAt}{@render dated('Renews', grant.renewsAt)}{/if}
        {#if grant.paymentFailedAt}{@render dated(
            'Payment failed',
            grant.paymentFailedAt,
          )}{/if}
        {#if grant.retainUntil}{@render dated(
            'Cloud copy recoverable until',
            grant.retainUntil,
          )}{/if}
      </dl>
      {#if !grant.canSync}<p>
          You can keep editing and exporting your notes on this device.
        </p>{/if}
      {#if grant.canResumeSetup}
        <button type="button" disabled={!!busy} onclick={restartSetup}
          >Restart sync setup</button
        >
      {/if}
      {#if grant.state === 'trial' || canCheckout}
        <fieldset disabled={!!busy}>
          <legend>Sandbox sync offers</legend>
          <p>Standard and Generous include the same sync access.</p>
          {#each stagingOffers as choice (choice.id)}
            <label>
              <input
                type="radio"
                bind:group={offer}
                value={choice.id}
                onchange={() => (handoff = undefined)}
              />
              {choice.name}, {choice.price}
              {choice.cadence}
            </label>
          {/each}
          {#if grant.state === 'trial'}<p>
              You can subscribe when your trial ends.
            </p>{/if}
          <button
            type="button"
            disabled={!canCheckout}
            onclick={() => preparePayment('checkout')}
          >
            Continue to checkout
          </button>
        </fieldset>
      {/if}
      {#if grant.canManage}
        <button
          type="button"
          disabled={!!busy}
          onclick={() => preparePayment('manage')}>Manage subscription</button
        >
      {/if}
      {#if handoff}<button
          bind:this={openPaymentButton}
          type="button"
          disabled={!!busy}
          onclick={openPayment}>{handoff.label}</button
        >{/if}
    {/if}
    <p role="status" aria-live="polite">
      {busy ||
        (handoff
          ? handoff.label === 'Open checkout in browser'
            ? 'Checkout is ready. Open checkout in browser.'
            : 'Subscription portal is ready. Open subscription portal.'
          : '')}
    </p>
    {#if error}<p role="alert">{error}</p>{/if}
    <div class="auth-actions">
      <button type="button" onclick={close}>Close</button>
      <button type="button" disabled={!!busy} onclick={refresh}
        >Refresh account status</button
      >
    </div>
  </dialog>
{/if}

<style>
  dialog {
    max-block-size: min(85dvh, 48rem);
    overflow-y: auto;
  }
  dl {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 0.375rem 0.75rem;
  }
  dd {
    margin: 0;
  }
  fieldset {
    margin: 0.75rem 0;
    padding: 0.75rem;
  }
  label {
    display: block;
    margin-block: 0.375rem;
  }
  fieldset button {
    margin-block-start: 0.5rem;
  }
</style>
