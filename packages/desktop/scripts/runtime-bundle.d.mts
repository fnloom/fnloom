/** Types for `runtime-bundle.mjs` (plain Node, so the Linux build container runs it as it is). */
export function packRuntime(folder: string, file: string, options: { readonly version: string }): Promise<number>;
export function bundleName(version: string, platform: string, arch: string): string;
