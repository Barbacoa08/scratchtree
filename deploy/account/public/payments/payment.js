const handoff = location.hash.slice(1);
const parameters = new URLSearchParams(location.search);
const paddleLink = parameters.has('_ptxn') || parameters.has('_paction');
if (location.hash || location.search)
  // Keep an empty marker so reloading a misdirected link cannot resume another checkout.
  history.replaceState(
    null,
    '',
    location.pathname + (paddleLink ? '?_ptxn' : ''),
  );
// Opening another Scratchtree link in this same tab changes only the fragment.
// Start a fresh document so the previous checkout can never handle the new link.
window.addEventListener('hashchange', () => {
  if (/^#[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(location.hash))
    location.reload();
});
const status = document.getElementById('status');
const clear = document.getElementById('clear');
const checkout = document.getElementById('checkout');
const details = document.getElementById('purchase');
const payment = document.getElementById('payment');
const billing = document.getElementById('billing');
const country = document.getElementById('country');
const postal = document.getElementById('postal');
const cancellation = document.getElementById('cancellation');
function removeBilling() {
  billing.remove();
  country.value = postal.value = '';
}
function validateLocation() {
  const us = country.value.toUpperCase() === 'US';
  country.setCustomValidity(
    /^[a-z]{2}$/i.test(country.value)
      ? ''
      : 'Enter a two-letter country code, such as US or CA.',
  );
  postal.required = us;
  document.getElementById('postal-hint').textContent = us
    ? 'Five-digit ZIP code or ZIP+4'
    : 'If your country uses one';
  postal.setCustomValidity(
    us && !/^\d{5}(-\d{4})?$/.test(postal.value.trim())
      ? 'Enter a five-digit ZIP code or ZIP+4, such as 60601.'
      : !/^[a-zA-Z0-9 -]{0,16}$/.test(postal.value)
        ? 'Use letters, numbers, spaces, and hyphens only.'
        : '',
  );
}
billing.addEventListener('input', validateLocation);
function sameTerms(a, b) {
  return [
    'checkoutId',
    'email',
    'amount',
    'interval',
    'mode',
    'dueTodayCents',
    'firstChargeAt',
    'cancelBefore',
    'clientToken',
  ].every((key) => a[key] === b[key]);
}
const request = (options) =>
  fetch('/payments/session', { cache: 'no-store', ...options });

let generation = 0;
let checkoutId;
let overlayOpen = false;
let deadlineTimer;
function closeOverlay() {
  if (!overlayOpen) return;
  window.Paddle.Checkout.close();
  overlayOpen = false;
  clearTimeout(deadlineTimer);
}
clear.addEventListener('click', async () => {
  generation++;
  clear.disabled = true;
  const previous = checkout.hidden;
  checkout.hidden = true;
  try {
    closeOverlay();
    const response = await request({
      method: 'DELETE',
      headers: { 'X-Checkout-Id': checkoutId },
    });
    if (!response.ok) throw Error();
    removeBilling();
    cancellation.hidden =
      details.hidden =
      clear.hidden =
      checkout.hidden =
        true;
    status.textContent =
      'Checkout cleared. Open a new checkout from Scratchtree.';
  } catch {
    checkout.hidden = previous;
    status.textContent = 'The checkout could not be cleared. Try again.';
  } finally {
    clear.disabled = false;
  }
});

async function begin() {
  const live = document.documentElement.dataset.billing === 'live';
  if (live !== (location.origin === 'https://scratchtree.barbajoe.tech'))
    throw Error();
  if (paddleLink) {
    status.textContent =
      'This payment link cannot open here. Open Help & support → Account & plan in Scratchtree to review your subscription. In older versions, choose Sync account in the sidebar.';
    return;
  }
  const response = await request(
    handoff
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ handoff }),
        }
      : undefined,
  );
  let session = await response.json();
  checkoutId = session.checkoutId;
  if (!response.ok) {
    status.textContent = session.error;
    clear.hidden = response.status !== 409 || !checkoutId;
    return;
  }
  if (
    !(live ? /^live_[A-Za-z0-9]{27}$/ : /^test_[A-Za-z0-9_]+$/).test(
      session.clientToken,
    )
  )
    throw Error();
  document.getElementById('email').textContent = session.email;
  const dollars = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  }).format(session.amount / 100);
  document.getElementById('price').textContent =
    `${dollars} USD every ${session.interval}`;
  const deferred = session.mode === 'deferred';
  if (deferred) {
    if (
      session.dueTodayCents !== 0 ||
      !Number.isFinite(Date.parse(session.firstChargeAt)) ||
      !(Date.parse(session.cancelBefore) < Date.parse(session.firstChargeAt))
    )
      throw Error();
    if (!session.transactionId) {
      if (!session.checkoutId) throw Error();
      billing.hidden = false;
      country.required = true;
    }
    const formatter = new Intl.DateTimeFormat('en-US', {
      dateStyle: 'long',
      timeStyle: 'long',
    });
    const date = formatter.format(new Date(session.firstChargeAt));
    const cutoff = formatter.format(new Date(session.cancelBefore));
    document.getElementById('price').textContent =
      `$0.00 USD today. First payment on ${date}, then ${dollars} USD every ${session.interval}.`;
    cancellation.hidden = false;
    cancellation.textContent = `To avoid your first payment, cancel in Scratchtree before ${cutoff}. Paddle locks changes 30 minutes before billing. If you cancel in time, you keep the rest of your free trial.`;
    checkout.textContent = 'Add payment method in Paddle';
  }
  details.hidden = clear.hidden = checkout.hidden = false;
  status.textContent =
    'Confirm this account and subscription before continuing.';
  let loaded;
  payment.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (checkout.disabled || checkout.hidden || overlayOpen) return;
    if (!billing.hidden && billing.isConnected) {
      validateLocation();
      if (!payment.reportValidity()) return;
    }
    const owner = generation;
    checkout.disabled = true;
    try {
      if (deferred && !session.transactionId) {
        clear.disabled = billing.disabled = true;
        status.textContent = 'Preparing your payment method…';
        try {
          const response = await request({
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'prepare',
              checkoutId: session.checkoutId,
              country: country.value.toUpperCase(),
              postalCode: postal.value.trim(),
            }),
          });
          const prepared = await response.json();
          if (owner !== generation) return;
          if (response.status === 400) {
            status.textContent = prepared.error;
            billing.disabled = false;
            country.focus();
            return;
          }
          if (
            !response.ok ||
            !sameTerms(session, prepared) ||
            !prepared.transactionId
          )
            throw Error();
          session = prepared;
          status.textContent =
            'Continue to Paddle to enter your payment details.';
        } catch {
          removeBilling();
          checkout.hidden = true;
          status.textContent =
            'Checkout could not be confirmed. Return to Scratchtree and refresh your account before trying again.';
          return;
        } finally {
          clear.disabled = false;
        }
      }
      if (!session.transactionId) throw Error();
      removeBilling();
      loaded ??= new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdn.paddle.com/paddle/v2/paddle.js';
        script.onload = () => {
          try {
            if (!live) window.Paddle.Environment.set('sandbox');
            window.Paddle.Initialize({
              token: session.clientToken,
              eventCallback(event) {
                if (
                  event.name === 'checkout.closed' ||
                  event.name === 'checkout.completed'
                ) {
                  overlayOpen = false;
                  clearTimeout(deadlineTimer);
                }
                if (event.name === 'checkout.completed') {
                  checkout.hidden = true;
                  status.textContent = deferred
                    ? 'Payment method submitted. Return to Scratchtree and refresh your account to confirm the first payment date.'
                    : 'Paddle received your payment. Return to Scratchtree and refresh your account after confirmation.';
                }
              },
            });
            resolve();
          } catch (error) {
            reject(error);
          }
        };
        script.onerror = reject;
        document.head.append(script);
      });
      await loaded.catch((error) => {
        loaded = undefined;
        throw error;
      });
      if (owner !== generation) return;
      const started = performance.now();
      const fresh = await request();
      const confirmed = await fresh.json();
      if (owner !== generation) return;
      const remaining = confirmed.remainingMs - (performance.now() - started);
      if (fresh.status >= 500 || fresh.status === 429) throw Error();
      if (
        !fresh.ok ||
        !Number.isFinite(remaining) ||
        remaining <= 0 ||
        clear.hidden ||
        confirmed.transactionId !== session.transactionId ||
        !sameTerms(session, confirmed)
      ) {
        checkout.hidden = true;
        status.textContent =
          'Checkout changed or expired. Open a fresh checkout from Scratchtree.';
        return;
      }
      clearTimeout(deadlineTimer);
      deadlineTimer = setTimeout(() => {
        if (!overlayOpen) return;
        checkout.hidden = true;
        status.textContent =
          'Checkout expired. Return to Scratchtree and refresh your account.';
        closeOverlay();
      }, Math.ceil(remaining));
      overlayOpen = true;
      window.Paddle.Checkout.open({
        transactionId: session.transactionId,
        settings: {
          ...(deferred && { variant: 'one-page' }),
          allowLogout: false,
          allowDiscountRemoval: false,
          showAddDiscounts: false,
        },
      });
    } catch {
      if (owner !== generation) return;
      overlayOpen = false;
      clearTimeout(deadlineTimer);
      status.textContent = 'Paddle could not open the checkout. Try again.';
    } finally {
      checkout.disabled = false;
    }
  });
}

begin().catch(() => {
  status.textContent =
    'Checkout is unavailable. Open a fresh checkout from Scratchtree.';
});
