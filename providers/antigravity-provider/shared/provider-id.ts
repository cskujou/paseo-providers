export const DEFAULT_PROVIDER_ID = "antigravity";
export const CUSTOM_PREFIX = `${DEFAULT_PROVIDER_ID}-`;

export function isOwnedProviderId(providerId: string): boolean {
  return (
    providerId === DEFAULT_PROVIDER_ID ||
    (providerId.startsWith(CUSTOM_PREFIX) &&
      /^[a-z0-9][a-z0-9-]*$/.test(providerId.slice(CUSTOM_PREFIX.length)))
  );
}
