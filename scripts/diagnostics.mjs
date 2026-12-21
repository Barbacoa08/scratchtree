// Only public, key-only SaaS DSNs. Never ship an auth token or an arbitrary URL.
/** @param {string} dsn */
export function endpoint(dsn) {
  const match =
    /^https:\/\/([a-f0-9]{32})@(o\d+\.ingest(?:\.[a-z]{2})?\.sentry\.io)\/(\d+)$/.exec(
      dsn,
    );
  if (!match) throw Error('Expected a public Sentry SaaS DSN.');
  return (
    'https://' +
    match[2] +
    '/api/' +
    match[3] +
    '/envelope/?sentry_key=' +
    match[1] +
    '&sentry_version=7'
  );
}
/** @param {NodeJS.ProcessEnv} env */
export function diagnosticsConfig(env) {
  const health = env.SCRATCHTREE_HEALTH_DSN,
    support = env.SCRATCHTREE_SUPPORT_DSN;
  if (!health && !support) return null;
  const retention = env.SCRATCHTREE_SENTRY_RETENTION;
  if (
    !health ||
    !support ||
    (retention !== 'trial-90' && retention !== 'developer-30')
  )
    throw Error(
      'Both public DSNs and verified Sentry retention (trial-90 or developer-30) are required.',
    );
  const config = {
    health: endpoint(health),
    support: endpoint(support),
  };
  const paths = Object.values(config).map((url) => new URL(url).pathname);
  if (new Set(paths).size !== paths.length)
    throw Error('Use a separate Sentry project for every destination.');
  // The in-app notice covers standard retention only. Keep older build
  // settings local-only until the shorter period has been verified.
  return retention === 'developer-30' ? config : null;
}
/** @param {string} csp @param {ReturnType<typeof diagnosticsConfig>} config */
export function connectPolicy(csp, config) {
  if (!config) return csp;
  const paths = Object.values(config).map((url) => url.split('?')[0]);
  return csp.replace(
    /connect-src [^;]+;/,
    (part) => part.slice(0, -1) + ' ' + paths.join(' ') + ';',
  );
}
