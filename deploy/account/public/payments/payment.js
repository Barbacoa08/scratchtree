const handoff = location.hash.slice(1);
if (location.hash || location.search)
  history.replaceState(null, '', location.pathname);
const status = document.getElementById('status');
const clear = document.getElementById('clear');
const checkout = document.getElementById('checkout');
const details = document.getElementById('purchase');
const request = (options) =>
  fetch('/payments/session', { cache: 'no-store', ...options });

clear.addEventListener('click', async () => {
  try {
    if (!(await request({ method: 'DELETE' })).ok) throw Error();
    details.hidden = clear.hidden = checkout.hidden = true;
    status.textContent =
      'Checkout cleared. Open a new checkout from Scratchtree.';
  } catch {
    status.textContent = 'The checkout could not be cleared. Try again.';
  }
});

async function begin() {
  const response = await request(
    handoff
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ handoff }),
        }
      : undefined,
  );
  const session = await response.json();
  if (!response.ok) {
    status.textContent = session.error;
    clear.hidden = response.status !== 409;
    return;
  }
  document.getElementById('email').textContent = session.email;
  const dollars = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  }).format(session.amount / 100);
  document.getElementById('price').textContent =
    `${dollars} USD every ${session.interval}`;
  details.hidden = clear.hidden = checkout.hidden = false;
  status.textContent =
    'Confirm this account and subscription before continuing.';
  let loaded;
  checkout.addEventListener('click', async () => {
    checkout.disabled = true;
    try {
      loaded ??= new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdn.paddle.com/paddle/v2/paddle.js';
        script.onload = () => {
          try {
            window.Paddle.Environment.set('sandbox');
            window.Paddle.Initialize({
              token: session.clientToken,
              eventCallback(event) {
                if (event.name === 'checkout.completed')
                  status.textContent =
                    'Paddle received your payment. Return to Scratchtree and refresh your account after confirmation.';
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
      await loaded;
      window.Paddle.Checkout.open({
        transactionId: session.transactionId,
        settings: {
          allowLogout: false,
          allowDiscountRemoval: false,
          showAddDiscounts: false,
        },
      });
    } catch {
      loaded = undefined;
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
