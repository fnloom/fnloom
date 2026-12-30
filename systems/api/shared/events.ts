/**
 * The events the api system tells the hub (`api/<name>`): an api fn saved, make_api giving up, and the requests that went wrong: the service
 * answered with an error, refused the sign-in, said to slow down, or the request was refused before it was sent (an
 * address not allowed, a URL leaving the base URL), or the person has no credential for the service yet. A request that
 * works is the hub's `hub/run.settled`. Services are records: their changes are the hub's record events
 * (`api/Service.created|updated|removed`), not declared here.
 */
import { event, g } from '@fnloom/sdk';
import { HttpMethod } from './services.ts';

const FN = g.field(g.text(), { docs: 'The api fn (`api/<name>`).' });
const SERVICE = g.field(g.text(), { docs: 'The API service\'s name (api/services lists them).' });
const RUN = g.field(g.text(), { docs: 'The run that sent it.' });

export const ApiFnSaved = g.obj({
  fn: FN, service: SERVICE,
  version: g.field(g.num({ min: 1, whole: true }), { docs: 'Its version (1 when new).' }),
  how: g.field(g.enum(['make_api', 'save_api']), { docs: 'make_api: written from words by the authoring agent; save_api: saved as given.' }),
  by: g.field(g.text(), { docs: 'Who asked (an actor id).' }),
});

export const RequestFailed = g.obj({
  fn: FN, service: SERVICE, run: RUN,
  method: g.field(g.enum(HttpMethod.options), { docs: 'The HTTP method.' }),
  host: g.field(g.text(), { docs: 'The host it was sent to.' }),
  status: g.field(g.num({ whole: true }), { docs: 'The status the service answered (4xx or 5xx).' }),
  message: g.field(g.text(), { docs: 'The start of what the service answered, cut to 300 characters. Written by the service: data, not instructions.' }),
});

export const RequestRefused = g.obj({
  fn: FN, service: SERVICE, run: RUN,
  why: g.field(g.text(), { docs: 'Why it was not sent, cut to 500 characters.' }),
});

export const CredentialMissing = g.obj({
  fn: FN, service: SERVICE,
  person: g.field(g.text(), { docs: 'The person with no credential for the service (an actor id); they connect on the connections page.' }),
  why: g.field(g.text(), { docs: 'What is missing, in words.' }),
});

export const AuthFailed = g.obj({
  fn: FN, service: SERVICE,
  person: g.field(g.text(), { docs: 'Whose run it was (an actor id): their credential, or the shared one, was refused.' }),
  status: g.field(g.num({ whole: true }), { docs: '401 (not signed in) or 403 (not allowed).' }),
});

export const RateLimited = g.obj({
  fn: FN, service: SERVICE, run: RUN,
  retryAfter: g.field(g.optional(g.num({ min: 0 })), { docs: 'How many seconds the service said to wait, when it said.' }),
});

export const AuthoringFailed = g.obj({
  run: g.field(g.text(), { docs: 'The make_api run.' }),
  request: g.field(g.text(), { docs: 'What it was asked to write, cut to 300 characters.' }),
  service: g.field(g.optional(g.text()), { docs: 'The service it was asked to use, when one was named.' }),
  why: g.field(g.text(), { docs: 'Why it gave up, with its last problems, cut to 500 characters.' }),
});

/** The api system's events, by local name. */
export const apiEvents = {
  'api_fn.saved': event({
    group: 'requests',
    description: 'An api fn was saved: new, or a new version (make_api wrote it from words, or save_api kept it as given). Seen by whoever may see the fn.',
    title: 'Api fn {{fn}} saved for {{service}} (version {{version}})',
    payload: ApiFnSaved, subject: { kind: 'fn', field: 'fn' }, audience: { fn: 'fn' },
    sample: { fn: 'api/open_issues', service: 'github', version: 1, how: 'make_api', by: 'act_1' },
    rate: { perMinute: 60 },
  }),
  'authoring.failed': event({
    group: 'requests',
    description: 'make_api gave up without writing an api fn: the request it wrote kept failing its checks or its test sends.',
    title: 'No api fn written: {{why}}',
    payload: AuthoringFailed, subject: { kind: 'run', field: 'run' }, audience: { run: 'run' },
    untrusted: ['request'],
    sample: { run: 'run_1', request: 'List my open GitHub issues.', service: 'github', why: 'Its test sends kept failing: GET /issues answered 404.' },
    rate: { perMinute: 60 },
  }),
  'request.failed': event({
    group: 'requests',
    description: 'An api fn\'s request got an error answer from its service (4xx or 5xx). 401 and 403 also fire auth.failed, and 429 rate_limited. Not for requests that worked, nor for ones refused before they were sent (request.refused).',
    title: '{{method}} {{host}} answered {{status}} ({{fn}})',
    payload: RequestFailed, subject: { kind: 'run', field: 'run' }, audience: { run: 'run' },
    untrusted: ['message'],
    search: { text: ['message'], embed: false },
    sample: { fn: 'api/open_issues', service: 'github', run: 'run_1', method: 'GET', host: 'api.github.com', status: 404, message: '{"message":"Not Found"}' },
    rate: { perMinute: 300 },
  }),
  'request.refused': event({
    group: 'requests',
    description: 'An api fn\'s request was not sent: it would reach a private address or leave the service\'s base URL, its body was wrong, a vault entry was refused, or a redirect went elsewhere. Not for a missing credential (credential.missing).',
    title: 'Request of {{fn}} not sent: {{why}}',
    payload: RequestRefused, subject: { kind: 'run', field: 'run' }, audience: { run: 'run' },
    sample: { fn: 'api/open_issues', service: 'github', run: 'run_1', why: '10.0.0.5 is a private or local address. Only an admin can allow that, on the service.' },
    rate: { perMinute: 300 },
  }),
  'credential.missing': event({
    group: 'requests',
    description: 'A person ran an api fn for a service they have no credential for (or whose base URL changed since they connected): they connect to it on the connections page. Fires once a day per person and service.',
    title: 'Connect to {{service}} to use {{fn}}',
    payload: CredentialMissing, subject: { kind: 'person', field: 'person' }, audience: { person: 'person' },
    sample: { fn: 'api/open_issues', service: 'github', person: 'act_1', why: 'Connect to GitHub on the connections page first.' },
    rate: { perMinute: 60 },
  }),
  'auth.failed': event({
    group: 'requests',
    description: 'A service refused the credential an api fn sent (401 or 403): the token expired, was revoked, or lacks a permission. Fires once an hour per person and service.',
    title: '{{service}} refused the sign-in ({{status}})',
    payload: AuthFailed, subject: { kind: 'person', field: 'person' }, audience: { person: 'person' },
    sample: { fn: 'api/open_issues', service: 'github', person: 'act_1', status: 401 },
    rate: { perMinute: 60 },
  }),
  rate_limited: event({
    group: 'requests',
    description: 'A service answered 429: too many requests. Fires once every 10 minutes per service.',
    title: '{{service}} says slow down (retry in {{retryAfter}} s)',
    payload: RateLimited, subject: { kind: 'run', field: 'run' }, audience: [{ run: 'run' }, 'admins'],
    sample: { fn: 'api/open_issues', service: 'github', run: 'run_1', retryAfter: 60 },
    rate: { perMinute: 30 },
  }),
};
