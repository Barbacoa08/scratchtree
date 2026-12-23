const statusLine = document.getElementById('status');
const invalid =
  'This payment link is invalid. Open the latest link from Paddle.';
const unavailable =
  'We could not load the payment form. Try opening the link again.';
const token = document.currentScript.dataset.token;

function openLink() {
  const products = document.getElementById('products');
  const params = new URLSearchParams(location.search);
  if (products && !params.has('_ptxn') && !params.has('_paction')) {
    document.getElementById('payment-link').remove();
    document.title = 'Software subscriptions & payments · barbajoe.tech';
    return;
  }
  products?.remove();
  const ids = params.getAll('_ptxn');
  const actions = params.getAll('_paction');
  const valid =
    ids.length === 1 &&
    /^txn_[a-z0-9]{26}$/.test(ids[0]) &&
    (!actions.length || (actions.length === 1 && actions[0] === 'recovery'));
  // Paddle.js reads the URL as soon as it initializes. Keep only a single
  // provider transaction and its optional recovery action.
  const clean = new URL('/pay/', location.origin);
  if (valid) {
    clean.searchParams.set('_ptxn', ids[0]);
    if (actions.length) clean.searchParams.set('_paction', 'recovery');
  }
  history.replaceState(null, '', clean);
  if (!valid) {
    statusLine.textContent = invalid;
    return;
  }
  const live = location.origin === 'https://pay.barbajoe.tech';
  const format = live ? /^live_[A-Za-z0-9]{27}$/ : /^test_[A-Za-z0-9]{27}$/;
  if (!format.test(token)) throw Error();
  statusLine.textContent = 'Opening the secure Paddle payment form…';
  const script = document.createElement('script');
  let finished = false;
  const timeout = setTimeout(() => {
    statusLine.textContent = unavailable;
  }, 12000);
  function fail() {
    clearTimeout(timeout);
    statusLine.textContent = unavailable;
  }
  function onCheckout(event) {
    if (
      finished ||
      !event ||
      (event.data?.transaction_id && event.data.transaction_id !== ids[0])
    )
      return;
    const submitted =
      event.name === 'checkout.completed' ||
      (event.name === 'checkout.closed' &&
        ['completed', 'paid'].includes(event.data?.status));
    if (submitted) {
      finished = true;
      statusLine.textContent =
        'Payment form submitted. Return to your app to check your subscription.';
    } else if (event.name === 'checkout.loaded')
      statusLine.textContent = 'Secure payment form opened.';
    else if (event.name === 'checkout.closed')
      statusLine.textContent =
        'Payment form closed. Open the link again to continue.';
    else if (event.name === 'checkout.error')
      statusLine.textContent =
        'Paddle could not open this link. Check your subscription in the app.';
    else return;
    clearTimeout(timeout);
  }
  script.onerror = fail;
  script.onload = () => {
    try {
      if (!live) window.Paddle.Environment.set('sandbox');
      window.Paddle.Initialize({
        token,
        checkout: {
          settings: {
            displayMode: 'overlay',
            variant: 'one-page',
            allowLogout: false,
            showAddDiscounts: false,
            allowDiscountRemoval: false,
          },
        },
        eventCallback: onCheckout,
      });
    } catch {
      fail();
    }
  };
  script.src = 'https://cdn.paddle.com/paddle/v2/paddle.js';
  document.head.append(script);
}
try {
  openLink();
} catch {
  statusLine.textContent = unavailable;
}
