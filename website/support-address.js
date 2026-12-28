// Keep the readable fallback in place until the native link is ready.
for (const fallback of document.querySelectorAll('[data-support-address]')) {
  const address = fallback.textContent
    .replace(/\s+/g, '')
    .replace('[at]', '@')
    .replaceAll('[dot]', '.');
  const link = document.createElement('a');
  link.href = 'mailto:' + address;
  link.textContent = address;
  fallback.replaceWith(link);
}
