/**
 * The platform adapter (`FNLOOM_PLATFORM=kubernetes`): a hub in a cluster has no launcher and never changes its own
 * Deployment (it has no API token). Commands a launcher would serve are answered here with what the platform must do,
 * `{ status: 'platform', request }`: the updater records the request (the image tag, the strategy), Helm or the GitOps
 * pipeline applies it, and the updater waits for hubs of the new version to appear in `instances.list`.
 */
import type { Json } from '@fnloom/core';

/** What the hub answers a launcher command with on a container platform. */
export function platformAnswer(command: string, args: Readonly<Record<string, Json>>, self: { readonly version: string; readonly boot: string }): Json {
  const version = typeof args['version'] === 'string' ? args['version'] : self.version;
  switch (command) {
    case 'launcher.instances': return [{ id: self.boot, version: self.version, role: 'active' }];
    case 'instance.ready': return { ready: true };
    case 'instance.start': return { status: 'platform', request: { image: { tag: version }, strategy: args['mode'] === 'standby' ? 'RollingUpdate' : 'Recreate' } };
    case 'instance.stop': return { status: 'platform', request: { stop: typeof args['id'] === 'string' ? args['id'] : 'old pods', by: 'the rollout' } };
    case 'runtime.current': return { status: 'platform', request: { image: { tag: version } } };
    case 'frontdoor.hold': case 'frontdoor.release': case 'frontdoor.switch': case 'frontdoor.back':
      return { status: 'platform', request: { service: 'the Service sends traffic to ready pods; readiness turns off while a pod drains' } };
    default: return { status: 'platform', request: { unsupported: command } };
  }
}
