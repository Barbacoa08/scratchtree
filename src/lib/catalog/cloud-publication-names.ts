export function catalogIdentityName(hostname: string) {
  return `scratchtree-catalog-identity-v2-${hostname}`;
}

function publicationPrefix(hostname: string) {
  return `scratchtree-catalog-publication-v1-${hostname}-`;
}

export function catalogPublicationName(hostname: string) {
  return publicationPrefix(hostname) + crypto.randomUUID();
}

export function isPublicationName(name: string, hostname: string) {
  const prefix = publicationPrefix(hostname);
  return (
    name.startsWith(prefix) &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      name.slice(prefix.length),
    )
  );
}
