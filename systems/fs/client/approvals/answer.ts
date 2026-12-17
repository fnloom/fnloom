/**
 * What fs's approval cards share (`EditApproval`, `WriteApproval`): the answer row's state. Approve sends the args as
 * changed (or as they are when nothing changed), Deny sends an optional reason, and the hub's refusal or its "asked
 * again" shows on the card. Pure state over the view's `approve` and `decline`, so the components only draw.
 */
import type { ApprovalPreview, SensitivityFlag } from '@fnloom/core';
import type { ApprovalOutcome } from '@fnloom/sdk';
import { ref } from 'vue';

/** The sensitive files a card lists (its preview's `flags` parts). */
export function cardFlags(preview: ApprovalPreview | undefined): SensitivityFlag[] {
  return (preview?.parts ?? []).flatMap((part) => (part.type === 'flags' ? part.flags : []));
}

/** The answer row of one card: busy while sending, the hub's words when it refused, why it was asked again. */
export function useAnswer() {
  const busy = ref(false);
  const problem = ref('');
  const asked = ref('');
  async function send(answer: () => Promise<ApprovalOutcome>): Promise<void> {
    busy.value = true;
    problem.value = '';
    try {
      const outcome = await answer();
      asked.value = outcome.status === 'asked-again' ? outcome.why : '';
    } catch (error) {
      problem.value = error instanceof Error ? error.message : String(error);
    } finally {
      busy.value = false;
    }
  }
  return { busy, problem, asked, send };
}
