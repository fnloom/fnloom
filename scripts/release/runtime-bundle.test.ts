import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bundleName, packRuntime } from '../../packages/desktop/scripts/runtime-bundle.mjs';
import { unpackTarGz } from '../../packages/hub/src/updates/tar.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('runtime bundles', () => {
  it('packs a runtime folder the hub unpacks: runtime.json added, long names, exec bits, no links', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bundle-'));
    roots.push(root);
    const src = join(root, 'runtime');
    const deep = join(src, 'fnloom', 'node_modules', 'a-rather-long-package-name-to-pass-a-hundred-bytes', 'lib', 'nested', 'folders', 'here');
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'index.js'), 'module.exports = 1;\n');
    mkdirSync(join(src, 'node', 'bin'), { recursive: true });
    writeFileSync(join(src, 'node', 'bin', 'node'), '#!/bin/sh\necho node\n');
    chmodSync(join(src, 'node', 'bin', 'node'), 0o755);
    mkdirSync(join(src, 'fnloom', 'packages', 'core'), { recursive: true });
    writeFileSync(join(src, 'fnloom', 'packages', 'core', 'package.json'), '{"name":"@fnloom/core"}');
    mkdirSync(join(src, 'fnloom', 'node_modules', '@fnloom'), { recursive: true });
    symlinkSync(join(src, 'fnloom', 'packages', 'core'), join(src, 'fnloom', 'node_modules', '@fnloom', 'core'), 'junction');
    const file = join(root, bundleName('1.2.3', 'linux', 'x64'));
    const files = await packRuntime(src, file, { version: '1.2.3' });
    expect(file.endsWith('fnloom-runtime-1.2.3-linux-x64.tar.gz')).toBe(true);
    const out = join(root, 'out');
    expect(unpackTarGz(readFileSync(file), out)).toBe(files);
    expect(JSON.parse(readFileSync(join(out, 'runtime.json'), 'utf8'))).toEqual({ format: 1, version: '1.2.3' });
    expect(readFileSync(join(out, 'fnloom', 'node_modules', 'a-rather-long-package-name-to-pass-a-hundred-bytes', 'lib', 'nested', 'folders', 'here', 'index.js'), 'utf8')).toContain('module.exports');
    // the link is left out (the hub makes it again), the package it pointed at is there once
    expect(existsSync(join(out, 'fnloom', 'node_modules', '@fnloom', 'core'))).toBe(false);
    expect(existsSync(join(out, 'fnloom', 'packages', 'core', 'package.json'))).toBe(true);
    if (process.platform !== 'win32') expect(statSync(join(out, 'node', 'bin', 'node')).mode & 0o111).not.toBe(0);
  });
});

describe('runtime bundles in the manifest', () => {
  it('lists each bundle of this version with its platform, arch, node, address and hashes', async () => {
    const { runtimeArtifacts, bundledNode } = await import('./manifest.ts');
    const dir = mkdtempSync(join(tmpdir(), 'bundles-'));
    roots.push(dir);
    writeFileSync(join(dir, 'fnloom-runtime-1.2.3-win32-x64.tar.gz'), 'win');
    writeFileSync(join(dir, 'fnloom-runtime-1.2.3-darwin-arm64.tar.gz'), 'mac');
    writeFileSync(join(dir, 'notes.txt'), 'not a bundle');
    const found = runtimeArtifacts(dir, '1.2.3', 'https://example.com/releases/download/v1.2.3');
    expect(found.map((a) => a.id)).toEqual(['runtime-darwin-arm64', 'runtime-win32-x64']);
    expect(found[1]).toMatchObject({ name: 'fnloom-runtime-1.2.3-win32-x64.tar.gz', url: 'https://example.com/releases/download/v1.2.3/fnloom-runtime-1.2.3-win32-x64.tar.gz', platform: 'win32', arch: 'x64', node: bundledNode(), size: 3 });
    expect(found[1]?.sha512).toMatch(/=$/);
    expect(runtimeArtifacts(join(dir, 'none'), '1.2.3', 'x')).toEqual([]);
    writeFileSync(join(dir, 'fnloom-runtime-1.2.2-linux-x64.tar.gz'), 'old');
    expect(() => runtimeArtifacts(dir, '1.2.3', 'x')).toThrow(/not 1\.2\.3/);
  });
});
