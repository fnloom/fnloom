/**
 * The fs system's client, typed by the contract: the bash card, the grep card (matches by file), the install card, its own approval
 * cards for `edit` and `write` (the change as a diff, the new text editable before approving), the diff attachment, the input for
 * `fs/Entry`, the Files page (`/s/fs/files`: the machines' files to browse and read), the Machines page (`/s/fs/machines`: each machine's metrics and files), and its config page (`FsConfig`). The chat loads this module from the hub and provides the runtime behind each renderer's `system`.
 */
// typescript-eslint can't see the types of .vue modules from .ts files (as for packages/web/src/main.ts); vue-tsc
// checks this file, so the renderers' props are still checked against the contract
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { client } from '@fnloom/sdk';
import { fs } from '../shared/index.ts';
import EditApproval from './approvals/EditApproval.vue';
import WriteApproval from './approvals/WriteApproval.vue';
import BashView from './BashView.vue';
import DiffView from './DiffView.vue';
import EntryInput from './EntryInput.vue';
import FsConfig from './FsConfig.vue';
import GrepView from './GrepView.vue';
import InstallView from './InstallView.vue';
import FilesPage from './machines/FilesPage.vue';
import MachinesPage from './machines/MachinesPage.vue';

export default client(fs, {
  fns: { bash: BashView, grep: GrepView, install_system: InstallView },
  approvals: { fns: { edit: EditApproval, write: WriteApproval } },
  attachments: { diff: DiffView },
  inputs: { Entry: EntryInput },
  pages: { FilesPage, MachinesPage },
  configs: { FsConfig },
});

/** Its config page, also by name (the hub's config pages load it from the build by the name the contract gives). */
export { FsConfig };
