/** Whether the hub this app came from serves the sandbox page (`SANDBOX_PAGE_PATH`), asked once per app session. */
import { SANDBOX_PAGE_PATH } from '@fnloom/core';

let known: Promise<boolean> | undefined;

/** An older hub answers with something else (the app's own page), told apart by the policy. A failed ask is asked again next time. */
export function sandboxPageServed(): Promise<boolean> {
  known ??= fetch(SANDBOX_PAGE_PATH, { method: 'HEAD', credentials: 'omit' })
    .then((answer) => answer.ok && /(?:^|;)\s*sandbox allow-scripts\s*(?:;|$)/.test(answer.headers.get('content-security-policy') ?? ''))
    .catch(() => { known = undefined; return true; });
  return known;
}

/** Forget the answer (for tests). */
export function forgetSandboxPage(): void { known = undefined; }
