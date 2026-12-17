/**
 * The Machines page, mounted through the SDK's client runtime as the app mounts it, over a fake hub: the picker lists
 * the fleet (`systemInstances`) with whether each machine is online and records; the Metrics tab reads fs's metrics
 * fns quietly on the machine picked (`readFn` with `on`), draws its tiles, charts and drives, and the busiest
 * processes for admins only (sortable); a machine that doesn't record says so, with its config link for admins; the
 * Files tab mounts `MachineFiles`. The charts are stand-ins here (ECharts draws on a canvas jsdom doesn't have).
 * Also the page's logic on its own: points, the live seconds, the heatmap and the numbers in words.
 */
import { PAGE_HOST } from '@fnloom/sdk';
import { ClientRuntime } from '@fnloom/sdk/client';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import fsClient from '../index.ts';
import { FILES_PAGE } from '../../shared/files-page.ts';
import { MACHINES_PAGE } from '../../shared/metrics.ts';
import { fakeHost, fakeHub, type HubAnswer } from './fakes.ts';
import { adaptersOf, fmt, heatCells, keepLive, MetricsReadJson, pointsOf, rangeOf, sortedProcesses, withLive, type SampleJson } from './metrics.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const MACHINE = { hostname: 'studio', platform: 'win32', cpuModel: 'AMD Ryzen 9 7950X', cores: 2, memory: 64e9, uptime: 90_000 };
const SAMPLE = {
  at: new Date(NOW).toISOString(), cpu: { total: 42, cores: [60, 24] }, memory: { used: 20e9, total: 64e9 },
  drives: [{ name: 'C:', total: 1e12, free: 1e11 }], network: [{ adapter: 'Ethernet', rx: 2048, tx: 512 }], disk: { read: 1e6, write: 2e6 },
  gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 4080', source: 'nvidia', use: 37, memUsed: 2e9, memTotal: 16e9, temp: 52, power: 61 }], processes: 312,
};
const START = new Date(NOW - 60_000).toISOString();
const series = (values: (number | null)[], unit = 'percent') => ({ unit, start: START, avg: values, max: values.map((v) => (v === null ? null : v + 10)) });
const READ = {
  step: 60, from: START, to: new Date(NOW).toISOString(),
  series: {
    cpu: series([10, 20]), 'cpu.0': series([30, null]), 'cpu.1': series([5, 6]), memory: series([1e9, 2e9], 'bytes'),
    'net.Ethernet.rx': series([100, 200], 'bytes/s'), 'net.Ethernet.tx': series([1, 2], 'bytes/s'), 'net.Idle.rx': series([0, 0], 'bytes/s'),
    'disk.read': series([5, 5], 'bytes/s'), 'disk.write': series([1, 1], 'bytes/s'),
    'gpu.0.use': series([30, 40]), 'gpu.0.temp': series([50, 52], 'celsius'), 'gpu.0.power': series([60, 61], 'watts'), 'drive.C:.free': series([1e11, 1e11], 'bytes'),
  },
};
const PROCESSES = {
  at: new Date(NOW).toISOString(), count: 312,
  byCpu: [{ pid: 1, name: 'node', cpu: 88, memory: 4e8 }, { pid: 2, name: 'chrome', cpu: 12, memory: 2e9 }],
  byMemory: [{ pid: 2, name: 'chrome', cpu: 12, memory: 2e9 }, { pid: 1, name: 'node', cpu: 88, memory: 4e8 }],
};
const INSTANCES = [{ instance: 'laptop', description: '', online: false, version: '0.2.0' }, { instance: 'studio', description: 'The studio PC', online: true, version: '0.2.0' }];

const ReadAsked = z.object({ fn: z.string(), args: z.record(z.string(), z.unknown()), on: z.string().optional() });

/** The fake hub's answers: the fleet, and each metrics fn read quietly (recording, unless `off`). */
function answers(options: { off?: boolean } = {}): Record<string, HubAnswer> {
  return {
    systemInstances: () => INSTANCES,
    readFn: (body) => {
      const asked = ReadAsked.parse(body);
      switch (asked.fn) {
        case 'fs/metrics_list': return { recording: options.off !== true, machine: MACHINE, syncEvery: 60_000, metrics: [] };
        case 'fs/metrics_read': return options.off === true ? { ...READ, series: {} } : READ;
        case 'fs/machine_now': return { recording: options.off !== true, machine: MACHINE, sample: options.off === true ? null : SAMPLE, recent: [] };
        case 'fs/processes': return PROCESSES;
        default: return new Error(`no ${asked.fn}`);
      }
    },
  };
}

const runtime = new ClientRuntime({
  online: () => true, act: () => Promise.reject(new Error('no actions here')), invoke: () => Promise.reject(new Error('no runs here')),
  submit: () => Promise.reject(new Error('no forms here')), follow: () => Promise.reject(new Error('no deliveries here')),
});
runtime.register(fsClient);

function mountPage(made: ReturnType<typeof fakeHost>, segment = MACHINES_PAGE) {
  const found = runtime.pageView('fs', segment, { path: [], host: made.host });
  if (found === undefined) { throw new Error(`the fs build has no ${segment} page`); }
  return mount(found.component, { props: found.props, global: { provide: { [PAGE_HOST]: made.host }, stubs: { TimeChart: true, CoreHeatmap: true } }, attachTo: document.body });
}

afterEach(() => { document.body.innerHTML = ''; });

describe('the Machines page', () => {
  it('picks the first online machine, says it records, and draws its tiles, charts and drives from quiet reads on it', async () => {
    const { hub, calls } = fakeHub(answers());
    const view = mountPage(fakeHost({ hub }));
    await flushPromises();
    expect(calls[0]).toEqual({ name: 'systemInstances', body: { system: 'fs' } });
    const reads = calls.filter((call) => call.name === 'readFn').map((call) => ReadAsked.parse(call.body));
    // whether each online machine records, then the machine picked
    expect(reads.every((read) => read.on === 'studio')).toBe(true);
    expect(reads.map((read) => read.fn)).toEqual(expect.arrayContaining(['fs/metrics_list', 'fs/metrics_read', 'fs/machine_now']));
    expect(reads.find((read) => read.fn === 'fs/metrics_read')?.args).toEqual({ metrics: ['cpu', 'cpu.*', 'memory', 'net.*', 'disk.*', 'gpu.*', 'drive.*'], last: '1d' });
    expect(reads.find((read) => read.fn === 'fs/machine_now')?.args).toMatchObject({ watch: true });
    const select = view.get('[data-testid="machines-select"]');
    expect(select.attributes('data-value')).toBe('"studio"');
    expect(view.text()).toContain('Recording');
    expect(view.text()).toContain('The studio PC');
    expect(view.get('[data-testid="metrics-tiles"]').text()).toContain('42%');
    expect(view.find('[data-testid="metrics-tiles"] [title="NVIDIA GeForce RTX 4080"]').exists()).toBe(true);
    for (const card of ['cpu', 'cores', 'memory', 'gpu', 'gpu-heat', 'net', 'disk', 'drives']) { expect(view.find(`[data-testid="card-${card}"]`).exists()).toBe(true); }
    expect(view.get('[data-testid="card-drives"]').text()).toContain('93 GB free');
    // members never see the processes, nor is fs/processes asked
    expect(view.find('[data-testid="card-processes"]').exists()).toBe(false);
    expect(reads.some((read) => read.fn === 'fs/processes')).toBe(false);
    view.unmount();
  });

  it('shows admins the busiest processes, sortable by each column', async () => {
    const { hub } = fakeHub(answers());
    const view = mountPage(fakeHost({ hub, role: 'admin' }));
    await flushPromises();
    const names = () => view.findAll('[data-testid="card-processes"] tbody td.name').map((cell) => cell.text());
    expect(names()).toEqual(['node', 'chrome']);
    await view.get('[data-testid="sort-memory"]').trigger('click');
    expect(names()).toEqual(['chrome', 'node']);
    await view.get('[data-testid="sort-memory"]').trigger('click');
    expect(names()).toEqual(['node', 'chrome']);
    view.unmount();
  });

  it('says a machine doesn\'t record, with a link to its config for admins', async () => {
    const { hub } = fakeHub(answers({ off: true }));
    const view = mountPage(fakeHost({ hub, role: 'admin', query: { on: 'studio' } }));
    await flushPromises();
    const banner = view.get('[data-testid="metrics-off"]');
    expect(banner.text()).toContain('doesn\'t record its metrics');
    expect(view.get('[data-testid="metrics-config"]').attributes('href')).toBe('/admin/systems/fs/instances/studio/config');
    expect(view.text()).toContain('Not recording');
    view.unmount();
    const member = mountPage(fakeHost({ hub, query: { on: 'studio' } }));
    await flushPromises();
    expect(member.find('[data-testid="metrics-config"]').exists()).toBe(false);
    expect(member.get('[data-testid="metrics-off"]').text()).toContain('An admin can turn it on');
    member.unmount();
  });

  it('keeps the machine, the range and the tab in the URL, and mounts the Files tab', async () => {
    const { hub, calls } = fakeHub(answers());
    const made = fakeHost({ hub });
    const view = mountPage(made);
    await flushPromises();
    const sixHours = view.findAll('[data-testid="metrics-ranges"] button').find((button) => button.text() === '6h');
    await sixHours?.trigger('click');
    expect(made.query['range']).toBe('6h');
    await flushPromises();
    const last = calls.filter((call) => call.name === 'readFn').map((call) => ReadAsked.parse(call.body)).filter((read) => read.fn === 'fs/metrics_read').at(-1);
    expect(last?.args['last']).toBe('6h');
    const files = view.findAll('[role="tab"]').find((tab) => tab.text() === 'Files');
    await files?.trigger('click');
    expect(made.query['tab']).toBe('files');
    await flushPromises();
    expect(view.find('[data-testid="machine-files"]').exists()).toBe(true);
    expect(view.find('[data-testid="machine-metrics"]').exists()).toBe(false);
    view.unmount();
  });

  it('says so when there are no machines', async () => {
    const { hub } = fakeHub({ systemInstances: () => [] });
    const view = mountPage(fakeHost({ hub }));
    await flushPromises();
    expect(view.find('[data-part="Empty"]').attributes('title')).toBe('No machines yet');
    view.unmount();
  });
});

describe('the metrics logic', () => {
  const read = MetricsReadJson.parse(READ);
  const live = (at: number, total: number): SampleJson => ({ at, cpu: { total, cores: [total] }, memory: { used: 1, total: 2 }, drives: [], network: [], disk: null, gpus: [], processes: null });

  it('turns a read into points a step apart, gaps as null', () => {
    expect(pointsOf(read, 'cpu.0')).toEqual([[NOW - 60_000, 30], [NOW, null]]);
    expect(pointsOf(read, 'cpu', 'max')).toEqual([[NOW - 60_000, 20], [NOW, 30]]);
    expect(pointsOf(read, 'nope')).toEqual([]);
  });

  it('adds the live seconds after the last stored point, each once', () => {
    const kept = keepLive([live(NOW + 1_000, 1)], [live(NOW + 1_000, 1), live(NOW + 2_000, 2), live(NOW - 7_200_000, 9)], NOW + 2_000, 3_600_000);
    expect(kept.map((s) => s.at)).toEqual([NOW + 1_000, NOW + 2_000]);
    expect(withLive(pointsOf(read, 'cpu'), kept, 'cpu')).toEqual([[NOW - 60_000, 10], [NOW, 20], [NOW + 1_000, 1], [NOW + 2_000, 2]]);
  });

  it('buckets each core into the heatmap\'s columns', () => {
    expect(heatCells(read, [0, 1], NOW - 60_000, NOW + 60_000, 2)).toEqual([[0, 0, 30], [1, 0, null], [0, 1, 5], [1, 1, 6]]);
  });

  it('leaves out adapters that carried nothing, sorts processes, and writes numbers', () => {
    expect(adaptersOf(read)).toEqual(['Ethernet']);
    expect(sortedProcesses(undefined, { by: 'cpu', down: true })).toEqual([]);
    expect(rangeOf('7d')).toBe('7d');
    expect(rangeOf('2y')).toBe('1d');
    expect(fmt.bytes(1536)).toBe('1.5 KB');
    expect(fmt.pct(4.25)).toBe('4.3%');
    expect(fmt.rate(2048)).toBe('2.0 KB/s');
    expect(fmt.uptime(90_000)).toBe('1d 1h');
  });
});

describe('the Files page', () => {
  it('shows the files of the machine asked for, with a picker when there are several', async () => {
    const { hub, calls } = fakeHub({ ...answers(), readFn: (body) => { const asked = ReadAsked.parse(body); return asked.fn === 'fs/files_folder' ? { path: '', root: '', entries: [{ name: 'work', path: 'work', uri: 'file:///work', type: 'folder', size: 0, modifiedAt: NOW, comments: 0 }], hidden: 0, truncated: false, repo: false } : new Error(`no ${asked.fn}`); } });
    const made = fakeHost({ hub, query: { on: 'studio' } });
    const view = mountPage(made, FILES_PAGE);
    await flushPromises();
    await flushPromises();
    expect(view.get('[data-testid="files-machine-select"]').attributes('data-value')).toBe('"studio"');
    expect(view.find('[data-testid="machine-files"]').exists()).toBe(true);
    const reads = calls.filter((call) => call.name === 'readFn').map((call) => ReadAsked.parse(call.body));
    expect(reads.find((read) => read.fn === 'fs/files_folder')).toEqual({ fn: 'fs/files_folder', args: { path: '' }, on: 'studio' });
    view.unmount();
  });
});
