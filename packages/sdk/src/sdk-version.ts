/**
 * The version of `@fnloom/sdk`: the release's version, which `npm run release:version` writes here (a test checks it
 * matches the repository's). A system sends it in its hello, and `harness system build` derives the hub versions a
 * system is built for from it, so the hub and its update check know which SDK built each system.
 */
export const SDK_VERSION = '0.11.0';

/** The hub versions a system built with this SDK is for: this SDK's minor version up to the next major (`>=0.8.0 <1.0.0`). */
export function hubRangeFor(sdk: string = SDK_VERSION): string {
  const [major = 0, minor = 0] = sdk.split('-')[0]?.split('.').map(Number) ?? [];
  return `>=${String(major)}.${String(minor)}.0 <${String(major + 1)}.0.0`;
}
