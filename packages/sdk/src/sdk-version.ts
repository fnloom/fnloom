/**
 * The version of `@fnloom/sdk`: the release's version, which `npm run release:version` writes here (a test checks it
 * matches the repository's). A system sends it in its hello, and `harness system build` derives the hub versions a
 * system is built for from it, so the hub and its update check know which SDK built each system.
 */
export const SDK_VERSION = '0.16.1';

/**
 * The first hub version whose chat shares every module in `SHARED_IMPORTS` (build.ts) with system client bundles:
 * 0.16.0 added `@fnloom/sdk/client`, `@fnloom/sdk/client-ui`, `@fnloom/sdk/client-ui/state`, `@fnloom/core`, `zod`
 * and `@aeye/gin`. A client bundle built by this SDK imports them from the chat and can't load on an older hub, so the
 * hub versions a built system claims never start below this, and `npm run release:version` refuses to release the
 * harness at a lower version (the change has to ship in a minor). Raise it whenever a module is added to
 * `SHARED_IMPORTS`.
 */
export const SHARED_IMPORTS_HUB = '0.16.0';

/** A version's major and minor numbers (a pre-release tag is ignored). */
function majorMinor(version: string): [number, number] {
  const [major = 0, minor = 0] = version.split('-')[0]?.split('.').map(Number) ?? [];
  return [major, minor];
}

/**
 * The hub versions a system built with this SDK is for: this SDK's minor version up to the next major
 * (`>=0.8.0 <1.0.0`), but never starting below `SHARED_IMPORTS_HUB` (`floor`), the first hub that shares the modules
 * the system's client bundle imports from the chat.
 */
export function hubRangeFor(sdk: string = SDK_VERSION, floor: string = SHARED_IMPORTS_HUB): string {
  const ours = majorMinor(sdk);
  const lowest = majorMinor(floor);
  const [major, minor] = ours[0] > lowest[0] || (ours[0] === lowest[0] && ours[1] >= lowest[1]) ? ours : lowest;
  return `>=${String(major)}.${String(minor)}.0 <${String(major + 1)}.0.0`;
}
