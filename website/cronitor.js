/** @param {string | undefined} value */
export function cronitorClientKey(value) {
  const key = value?.trim();
  return key && /^ck_[A-Za-z0-9_-]{1,128}$/.test(key) ? key : undefined;
}

/**
 * @param {string | undefined} value
 * @param {string} pageUrl A fixed page URL without query parameters or fragments.
 */
export function cronitorTracker(value, pageUrl) {
  const clientKey = cronitorClientKey(value);

  /** @param {string} eventName */
  return (eventName) => {
    if (
      !clientKey ||
      navigator.doNotTrack === '1' ||
      navigator.doNotTrack === 'yes' ||
      ('globalPrivacyControl' in navigator &&
        navigator.globalPrivacyControl === true)
    )
      return;

    // Queue the Cronitor RUM request before a link can unload the document.
    // Match the SDK's event format and cross-origin request without collecting its automatic dimensions.
    void fetch('https://rum.cronitor.io/api/rum/events', {
      method: 'POST',
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      keepalive: true,
      body: JSON.stringify({
        client_key: clientKey,
        event_name: eventName,
        url: pageUrl,
      }),
    }).catch(() => {
      // Analytics delivery is best effort.
    });
  };
}
