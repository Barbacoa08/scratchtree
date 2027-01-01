<script lang="ts">
  import { onMount, tick } from 'svelte';
  import {
    firstPaymentAllowance,
    setupLead,
    cancellationLead,
    cancelBefore,
  } from '../sync/checkout-policy';
  import { accountView, planFor, rate } from '../sync/account-view';
  import SyncPlanPicker from './SyncPlanPicker.svelte';
  import { openExternal } from '../platform/actions';
  import {
    formatStorage,
    INCLUDED_STORAGE,
    STORAGE_LIMIT,
  } from '../sync/storage-usage';
  import {
    checkingFirstPayment,
    type StagingBillingPort,
    type StagingGrant,
    type StagingOffer,
  } from '../sync/staging-account';
  import Icon from './Icon.svelte';

  let {
    billing,
    blocked,
    savedMarkdownBytes,
    showAllowance,
    focusHelp,
    onmodalchange,
  }: {
    billing: StagingBillingPort;
    blocked: boolean;
    savedMarkdownBytes: number | undefined;
    showAllowance: boolean;
    focusHelp: () => void;
    onmodalchange: (open: boolean) => void;
  } = $props();

  let grant = $state.raw<StagingGrant>();
  let open = $state(false);
  let busy = $state('');
  let error = $state('');
  let offer = $state<StagingOffer | null>(null);
  let expanded = $state(false);
  let confirmingCancel = $state(false);
  let cancelButton = $state<HTMLButtonElement>();
  let keepButton = $state<HTMLButtonElement>();
  async function confirmCancel(value: boolean) {
    confirmingCancel = value;
    handoff = undefined;
    const owner = generation;
    await tick();
    if (open && owner === generation)
      (value ? keepButton : cancelButton)?.focus();
  }
  let serverNow = $state(0);
  let needsConfirmation = $state(false);
  let monotonicAnchor = 0;
  const view = $derived(
    grant && !needsConfirmation ? accountView(grant, serverNow) : undefined,
  );
  const selected = $derived(planFor(offer));
  const cancelUntil = $derived(
    grant?.state === 'trial' && grant.trialEndsAt
      ? Date.parse(grant.trialEndsAt) - cancellationLead
      : 0,
  );
  const mayCancel = $derived(!!grant?.earlyId && cancelUntil > serverNow);
  // A checkout link belongs to the measurement used to prepare it.
  const checkoutUsage = $derived({ bytes: savedMarkdownBytes });
  const shortfall = $derived(
    checkoutUsage.bytes === undefined
      ? undefined
      : Math.max(0, checkoutUsage.bytes - STORAGE_LIMIT),
  );
  const checkoutAllowed = $derived(!!view?.canCheckout && shortfall === 0);
  let handoff = $state.raw<{
    url: string;
    label: string;
    usage?: typeof checkoutUsage;
  }>();
  let body = $state<HTMLDivElement>();
  let trigger: HTMLButtonElement | undefined;
  let openPaymentButton = $state<HTMLButtonElement>();
  let heading = $state<HTMLHeadingElement>();
  let generation = 0;
  let awaitReturn = false;
  const headingId = $props.id();
  $effect(() => {
    const usage = checkoutUsage;
    if (handoff?.usage && handoff.usage !== usage) {
      if (document.activeElement === openPaymentButton)
        heading?.focus({ preventScroll: true });
      handoff = undefined;
    }
  });
  function localTime(iso: string) {
    const date = new Date(iso);
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    const day = new Intl.DateTimeFormat('en-US', {
      dateStyle: 'long',
      timeZone: zone,
    }).format(date);
    const clock = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hour: 'numeric',
      minute: '2-digit',
      second: date.getSeconds() ? '2-digit' : undefined,
      timeZoneName: 'longGeneric',
    });
    const time = clock
      .formatToParts(date)
      .map((part) =>
        part.type === 'timeZoneName' && zone === 'America/Chicago'
          ? 'US Central'
          : part.value,
      )
      .join('');
    return day + ' at ' + time;
  }
  function resetOffer(next?: StagingGrant) {
    handoff = undefined;
    confirmingCancel = false;
    offer =
      next?.state === 'expired' || next?.earlyStatus === 'pending'
        ? (planFor(next.offer)?.id ?? null)
        : null;
    expanded = next?.state === 'expired' && !offer;
  }
  function receive(
    next: StagingGrant | undefined,
    requestedAtMonotonic = performance.now(),
  ) {
    if (
      grant?.subject !== next?.subject ||
      grant?.version !== next?.version ||
      grant?.state !== next?.state ||
      grant?.canCheckout !== next?.canCheckout ||
      grant?.canSubscribeEarly !== next?.canSubscribeEarly ||
      grant?.earlyId !== next?.earlyId ||
      grant?.earlyStatus !== next?.earlyStatus ||
      grant?.firstChargeAt !== next?.firstChargeAt ||
      grant?.canManage !== next?.canManage ||
      grant?.offer !== next?.offer ||
      grant?.retainUntil !== next?.retainUntil ||
      grant?.cloudCopy !== next?.cloudCopy ||
      grant?.canSync !== next?.canSync ||
      grant?.accessUntil !== next?.accessUntil
    ) {
      generation++;
      busy = '';
      error = '';
      resetOffer(next);
    }
    if (grant?.state !== next?.state || grant?.subject !== next?.subject)
      body?.scrollTo(0, 0);
    grant = next;
    needsConfirmation = false;
    monotonicAnchor = requestedAtMonotonic;
    updateClock();
  }
  function updateClock() {
    if (!grant) return;
    serverNow =
      Date.parse(grant.serverTime) +
      Math.max(0, performance.now() - monotonicAnchor);
  }
  function checkDeadline() {
    const previous = view;
    updateClock();
    if (!mayCancel) confirmingCancel = false;
    if (
      previous?.kind !== view?.kind ||
      previous?.canCheckout !== view?.canCheckout ||
      (previous?.kind === 'expired' &&
        view?.kind === 'expired' &&
        previous.recovery !== view.recovery)
    ) {
      generation++;
      handoff = undefined;
      busy = '';
      void refresh();
    }
  }
  $effect(() => {
    if (!open || !grant) return;
    const deadline =
      grant.state === 'expired'
        ? grant.retainUntil
        : view?.kind === 'checking' && grant.firstPaymentSyncUntil
          ? grant.firstPaymentSyncUntil
          : grant.accessUntil;
    if (!deadline) return;
    const next =
      grant.state === 'trial' && view?.canCheckout
        ? Date.parse(deadline) - setupLead
        : mayCancel
          ? cancelUntil
          : Date.parse(deadline);
    const remaining = next - serverNow;
    if (remaining <= 0) return;
    const timer = setTimeout(
      checkDeadline,
      Math.min(86400000, Math.ceil(remaining)),
    );
    return () => clearTimeout(timer);
  });
  function select(id: StagingOffer) {
    handoff = undefined;
    offer = id;
    error = '';
  }

  onMount(() => {
    const unsubscribe = billing.subscribe(receive);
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

  export function show(source: HTMLButtonElement) {
    if (blocked || open) return;
    trigger = source;
    generation++;
    updateClock();
    resetOffer(grant);
    open = true;
    onmodalchange(true);
    void refresh();
  }

  function close() {
    generation++;
    open = false;
    awaitReturn = false;
    busy = '';
    error = '';
    handoff = undefined;
    onmodalchange(false);
    void tick().then(() => {
      if (!open && document.activeElement === document.body) {
        trigger?.focus({ preventScroll: true });
        if (document.activeElement === document.body) focusHelp();
      }
    });
  }

  async function run<T>(
    pending: string,
    action: () => Promise<T>,
    acceptsResult = () => true,
  ) {
    if (busy) return;
    const owner = generation;
    busy = pending;
    error = '';
    try {
      const result = await action();
      if (owner === generation && acceptsResult()) return result;
    } catch (cause) {
      if (owner === generation && acceptsResult())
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

  async function cancelEarly() {
    const id = grant?.earlyId;
    checkDeadline();
    if (!id || busy || !confirmingCancel || !mayCancel) return;
    handoff = undefined;
    const focused = document.activeElement;
    await run('Canceling subscription…', () => billing.cancelEarly(id));
    await tick();
    if (
      open &&
      !focused?.isConnected &&
      document.activeElement === document.body
    )
      heading?.focus();
  }
  async function preparePayment(kind: 'checkout' | 'manage') {
    checkDeadline();
    const choice = offer;
    const early = grant?.state === 'trial';
    const end = grant?.trialEndsAt;
    if (kind === 'checkout' && early && !end) return;
    if (
      busy ||
      !view ||
      (kind === 'checkout' ? !choice || !checkoutAllowed : !view.canManage)
    )
      return;
    const owner = generation;
    const usage = kind === 'checkout' ? checkoutUsage : undefined;
    const acceptsResult = () => !usage || usage === checkoutUsage;
    const initiatingFocus = document.activeElement;
    let newerFocus = false;
    const observeFocus = (event: FocusEvent) => {
      if (event.target !== initiatingFocus && event.target !== document.body)
        newerFocus = true;
    };
    document.addEventListener('focusin', observeFocus);
    handoff = undefined;
    try {
      const url = await run(
        'Preparing your payment link…',
        () =>
          kind === 'checkout' && choice
            ? billing.checkout(
                early
                  ? {
                      offer: choice,
                      mode: 'deferred',
                      firstChargeAt: end!,
                      cancelBefore: cancelBefore(Date.parse(end!)),
                      dueTodayCents: 0,
                    }
                  : {
                      offer: choice,
                      mode: 'immediate',
                      firstChargeAt: null,
                      dueTodayCents: planFor(choice)!.cents,
                    },
                () =>
                  open &&
                  owner === generation &&
                  checkoutAllowed &&
                  acceptsResult(),
              )
            : billing.manage(),
        acceptsResult,
      );
      checkDeadline();
      if (!url || owner !== generation || choice !== offer || !acceptsResult())
        return;
      handoff = {
        url,
        usage,
        label:
          kind === 'checkout'
            ? 'Open checkout in browser'
            : 'Open subscription portal',
      };
      await tick();
      if (
        open &&
        owner === generation &&
        acceptsResult() &&
        !newerFocus &&
        (document.activeElement === document.body ||
          document.activeElement === initiatingFocus)
      )
        openPaymentButton?.focus();
    } finally {
      document.removeEventListener('focusin', observeFocus);
    }
  }

  async function openPayment() {
    checkDeadline();
    const payment = handoff;
    if (
      !payment ||
      (payment.usage && (payment.usage !== checkoutUsage || !checkoutAllowed))
    )
      return;
    const launched = await run('Opening your browser…', async () => {
      await openExternal(payment.url);
      return true;
    });
    if (launched) {
      handoff = undefined;
      awaitReturn = true;
    }
  }

  function resume() {
    if (!grant || grant.state === 'lifetime') return;
    // Monotonic time can pause while a device sleeps. Do not promise coverage
    // again until this session receives a new server timestamp.
    needsConfirmation = true;
    generation++;
    busy = '';
    handoff = undefined;
    if (open && document.visibilityState === 'visible') {
      awaitReturn = false;
      void refresh();
    }
  }
  function refreshOnReturn() {
    if (!open) return;
    checkDeadline();
    if (!awaitReturn) return;
    awaitReturn = false;
    void refresh();
  }
</script>

<svelte:window
  onfocus={refreshOnReturn}
  onpageshow={(e) => {
    if (e.persisted) resume();
  }}
/>
<svelte:document onvisibilitychange={resume} />

{#snippet dated(iso: string)}
  <time datetime={iso}>{localTime(iso)}</time>
{/snippet}

{#if open}
  <dialog
    class="auth-dialog account-dialog"
    aria-labelledby={headingId}
    use:mountDialog
    oncancel={(event) => {
      event.preventDefault();
      close();
    }}
  >
    <header>
      <div class="heading">
        <h2 id={headingId} tabindex="-1" bind:this={heading}>
          Account &amp; plan
        </h2>
        {#if view}
          <span
            class="badge"
            data-kind={view.kind}
            aria-live="polite"
            aria-atomic="true"
          >
            {#if view.kind === 'expired'}<svg
                aria-hidden="true"
                class="icon"
                viewBox="0 0 16 16"
                ><circle cx="8" cy="8" r="6.5" /><path d="M6 5v6m4-6v6" /></svg
              >
            {:else}<Icon
                name={view.kind === 'grace'
                  ? 'warning'
                  : view.kind === 'checking' || view.kind === 'setup'
                    ? 'sync'
                    : 'check'}
              />{/if}
            {view.label}
            {#if grant?.earlyStatus === 'failed' && view.canManage}
              <span class="sr-only"
                >. Choose Manage subscription to update your payment method.</span
              >
            {/if}
          </span>
        {/if}
      </div>
      {#if grant}<p class="email">{grant.email}</p>{/if}
    </header>
    <div class="account-body" bind:this={body}>
      {#if needsConfirmation && !busy}
        <p>
          Refresh status to confirm your coverage. You can still edit and export
          your notes locally.
        </p>
      {:else if grant && view}
        <div class="plan-summary">
          <span class="calendar"
            ><svg aria-hidden="true" viewBox="0 0 24 24" class="icon"
              ><rect x="3" y="5" width="18" height="16" rx="2" /><path
                d="M7 3v4m10-4v4M3 10h18m-13 5h3"
              /></svg
            ></span
          >
          <div>
            <h3>
              {#if view.kind === 'trial'}{grant.trialTerm === '14-days'
                  ? '14-day'
                  : grant.trialTerm === '30-days'
                    ? '30-day'
                    : 'One-month'} free trial
              {:else if view.plan}{view.plan.name} plan
              {:else if view.kind === 'setup'}Sync setup
              {:else if view.kind === 'lifetime'}Complimentary sync
              {:else if view.kind === 'expired' && view.trialOnly}Free trial
              {:else}Online sync{/if}
            </h3>
            {#if view.date}<p>
                {view.dateLabel}
                {@render dated(view.date)}
              </p>{/if}
          </div>
          {#if view.plan}<strong class="price">{rate(view.plan)}</strong>{/if}
        </div>
        {#if view.kind === 'trial'}
          {#if checkoutAllowed}
            <p>
              Subscribe now and keep your full trial. You can also wait and keep
              writing locally for free.
            </p>
          {:else if !view.canCheckout}
            <p>
              You won’t be charged automatically. When your trial ends, you can
              subscribe to keep syncing or keep writing locally for free.
            </p>
          {/if}
        {:else if view.kind === 'pending'}
          <p>
            {#if checkoutAllowed}
              Finish adding your payment method or cancel this setup to choose
              another plan.
            {:else if !view.canCheckout}
              Payment setup is unavailable. Refresh your status or cancel the
              unfinished setup.
            {/if}
            Your trial end stays the same.
          </p>
        {:else if view.kind === 'scheduled'}
          {#if !grant.earlyId}
            <p>Use Manage subscription to check your cancellation options.</p>
          {/if}
        {:else if view.kind === 'grace' && grant.accessUntil}
          <p class="notice warning">
            <strong>Sync is still on.</strong> To keep syncing, update your
            payment method before
            <strong>{@render dated(grant.accessUntil)}</strong>.
          </p>
          <p>If sync pauses, you can still edit your notes on this device.</p>
        {:else if view.kind === 'expired'}
          <div class="notice paused">
            {#if view.recovery === 'in-window' && grant.retainUntil}
              <p>
                Renew before <strong>{@render dated(grant.retainUntil)}</strong> to
                recover your cloud copy. We keep it for 180 days after sync pauses.
              </p>
            {:else if view.recovery === 'unavailable'}
              <p>The previous cloud copy can’t be restored.</p>
            {:else}
              {#if view.recovery === 'elapsed'}<p>
                  <strong>The 180-day recovery period has ended.</strong>
                </p>{/if}
              <p>
                We can’t confirm whether your cloud copy is available. Refresh
                status or contact support.
              </p>
            {/if}
          </div>
          <p>
            You can still edit and export notes on this device for free. Changes
            stay on this device while sync is paused.
          </p>
          {#if view.recovery !== 'in-window'}
            <p>Scratchtree Support · support@barbajoe.tech</p>
          {:else if !view.canCheckout && !view.canManage}
            <p>Checkout is currently unavailable.</p>
          {/if}
        {:else if view.kind === 'setup'}
          {#if view.canResume}
            <button type="button" disabled={!!busy} onclick={restartSetup}
              >Restart sync setup</button
            >
          {:else if !grant.canSync}<p>
              Sync setup is unavailable. Your notes are still on this device.
            </p>{/if}
        {:else if view.kind === 'checking'}
          {#if grant.earlyStatus === 'failed'}
            <p>
              Sync is paused. Update your payment method to finish subscribing.
              You can keep editing locally.
            </p>
          {:else if grant.firstPaymentSyncUntil && view.date === grant.firstPaymentSyncUntil}
            <p>
              Sync can continue for up to {firstPaymentAllowance(
                grant.trialTerm,
              ) / 60_000} minutes while we confirm your first payment. If payment
              fails or is still unconfirmed by the time shown, sync pauses. You can
              keep editing locally.
            </p>
          {:else if checkingFirstPayment(grant) || grant.firstPaymentSyncUntil}
            <p>
              Payment confirmation can take a minute or longer. You can keep
              editing locally. Sync will resume automatically once your payment
              is confirmed.
            </p>
          {:else}
            <p>
              Refresh status to check your coverage. You can keep editing
              locally.
            </p>
          {/if}
        {/if}
        {#if view.canCheckout}
          {#if showAllowance}<p>
              Each plan includes {formatStorage(INCLUDED_STORAGE)} of storage plus
              {formatStorage(STORAGE_LIMIT - INCLUDED_STORAGE)} free with no expiry.
              Saved Markdown in Trash counts toward the {formatStorage(
                STORAGE_LIMIT,
              )}
              total.
            </p>{/if}
          <div aria-live="polite" aria-atomic="true">
            {#if shortfall === undefined}
              <p class="notice warning">
                Scratchtree can’t check your saved Markdown yet. You can keep
                writing locally for free.
              </p>
            {:else if shortfall > 0}
              <p class="notice warning">
                Free at least <strong>{formatStorage(shortfall, 'up')}</strong> of
                saved Markdown before checkout. You can keep writing locally for free.
              </p>
            {/if}
          </div>
        {/if}
        {#if view.kind === 'trial' || (view.kind === 'expired' && view.canCheckout)}
          <SyncPlanPicker
            bind:expanded
            selected={offer}
            disabled={!!busy}
            selectable={checkoutAllowed}
            onselect={select}
            summary={view.plan
              ? 'Compare or change plans'
              : 'Sync plans and pricing'}
          />
        {/if}
        {#if grant.state === 'trial' && checkoutAllowed && selected && grant.trialEndsAt}
          <p>
            <strong>US$0 today.</strong> First payment of {selected.price} on {@render dated(
              grant.trialEndsAt,
            )}, then {rate(selected)} until canceled.
          </p>
        {/if}
        {#if cancelUntil && ((checkoutAllowed && selected) || grant.earlyId)}
          {#if cancelUntil > serverNow}
            <p>
              Cancel before {@render dated(new Date(cancelUntil).toISOString())} to
              avoid your first payment.
            </p>
          {:else}
            <p>
              The cancellation window has closed. Refresh status after the trial
              ends.
            </p>
          {/if}
        {/if}
        {#if mayCancel && grant.earlyStatus !== 'canceling'}
          {#if confirmingCancel}
            <p>
              Cancel this subscription and keep the rest of your free trial?
            </p>
            <div class="actions">
              <button
                type="button"
                disabled={!!busy}
                bind:this={keepButton}
                onclick={() => confirmCancel(false)}>Keep subscription</button
              >
              <button type="button" disabled={!!busy} onclick={cancelEarly}
                >Confirm cancellation</button
              >
            </div>
          {:else}
            <button
              type="button"
              disabled={!!busy}
              bind:this={cancelButton}
              onclick={() => confirmCancel(true)}>Cancel subscription</button
            >
          {/if}
        {/if}
        {#if !confirmingCancel && (view.canManage || view.canCheckout)}
          <div class="actions">
            {#if view.canManage}
              <button
                type="button"
                class:primary={view.kind === 'grace'}
                disabled={!!busy}
                onclick={() => preparePayment('manage')}
                >{view.kind === 'expired'
                  ? 'Manage billing'
                  : 'Manage subscription'}
                <span aria-hidden="true">↗</span></button
              >
            {/if}
            {#if view.canCheckout && (!handoff || grant.state !== 'trial')}
              <button
                type="button"
                class="primary checkout"
                disabled={!!busy || !selected || !checkoutAllowed}
                onclick={() => preparePayment('checkout')}
                >{grant.state === 'trial'
                  ? grant.earlyId
                    ? 'Resume checkout'
                    : 'Subscribe early'
                  : 'Checkout'}{selected ? ' · ' + rate(selected) : ''}</button
              >
            {/if}
          </div>
          {#if billing.environment === 'sandbox'}
            <p class="sandbox">Paddle Sandbox · No real charges</p>
          {/if}
        {/if}
        {#if handoff}
          <button
            bind:this={openPaymentButton}
            class="primary"
            type="button"
            disabled={!!busy}
            onclick={openPayment}>{handoff.label}</button
          >
        {/if}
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
    </div>
    <div class="auth-actions">
      <button
        class="start-action"
        type="button"
        disabled={!!busy}
        onclick={refresh}><Icon name="sync" /> Refresh status</button
      >
      <button
        class:primary={view?.kind !== 'grace' && view?.kind !== 'expired'}
        type="button"
        onclick={close}>Close</button
      >
    </div>
  </dialog>
{/if}

<style>
  .heading,
  .plan-summary,
  .actions {
    display: flex;
    align-items: center;
    gap: 0.7rem;
    flex-wrap: wrap;
  }
  .heading {
    justify-content: space-between;
  }
  .email,
  .plan-summary p,
  .sandbox {
    font-size: 0.875rem;
    color: var(--detail);
    margin-top: 0.2rem;
  }
  .badge,
  .calendar,
  dialog button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
  }
  .badge {
    font-size: 0.8125rem;
    font-weight: 600;
    padding: 0.3rem 0.68rem;
    border-radius: 1.25rem;
    color: light-dark(#215841, #b4efce);
    background: light-dark(#deeee6, #204532);
  }
  .badge[data-kind='checking'],
  .badge[data-kind='setup'],
  .calendar {
    color: var(--action);
    background: light-dark(#e8f0f9, #30455d);
  }
  .badge[data-kind='grace'],
  .warning {
    color: light-dark(#774507, #ffdb9c);
    background: light-dark(#fff1d6, #513611);
  }
  .badge[data-kind='expired'],
  .paused {
    color: light-dark(#8c3329, #ffcdc6);
    background: light-dark(#fbe7e4, #522927);
  }
  .notice {
    padding: 0.85rem;
    border-radius: 0.45rem;
  }
  .calendar {
    width: 2.65rem;
    height: 2.65rem;
    border-radius: 0.55rem;
    flex: none;
  }
  .calendar .icon {
    width: 1.5rem;
    height: 1.5rem;
  }
  .plan-summary > div {
    flex: 1 1 10rem;
  }
  .price {
    margin-inline-start: auto;
    align-self: flex-start;
  }
  .actions button:only-child,
  .actions .checkout {
    flex: 1 1 auto;
  }
  .sandbox {
    text-align: center;
    font-size: 0.8rem;
    margin-top: -0.4rem;
  }
  [role='status']:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
  }
</style>
