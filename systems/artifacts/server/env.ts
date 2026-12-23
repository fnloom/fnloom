/**
 * The artifacts system's tunables, an `@ayepi/env` slice.
 */
import { env } from '@ayepi/env';
import { systemFields, systemState } from '@fnloom/sdk/server';
import { z } from 'zod';

export const artifactsEnv = env({
  ...systemFields(),
  /** The most problems one check lists (errors first). */
  ARTIFACTS_CHECK_PROBLEMS: z.number().int().min(1).max(50).default(6),
  /** The largest source an artifact may have, in characters. */
  ARTIFACTS_MAX_SOURCE: z.number().int().min(1_000).max(5_000_000).default(1_000_000),
  /** The lines `artifacts/read` gives when the caller names no limit. */
  ARTIFACTS_READ_LINES: z.number().int().min(10).max(2_000).default(400),
  /** The width `artifacts/render` draws at when the caller names none, in pixels. */
  ARTIFACTS_RENDER_WIDTH: z.number().int().min(400).max(1_600).default(1_024),
  /** How long one Mermaid check may take, in ms (the first one loads Mermaid). */
  ARTIFACTS_MERMAID_TIMEOUT: z.number().int().min(1_000).default(30_000),
  /** How long the web system's browser may take to draw one diagram, in ms. */
  ARTIFACTS_BROWSER_TIMEOUT: z.number().int().min(1_000).max(60_000).default(20_000),
  /** Draw Mermaid with the web system's browser when the web system answers (else only the pure renderer). */
  ARTIFACTS_USE_BROWSER: z.boolean().default(true),
  /** How long one drawing, picture or Typst compile may take, in ms; one over it is stopped with a plain error. */
  ARTIFACTS_RENDER_TIMEOUT: z.number().int().min(1_000).max(600_000).default(60_000),
  /** Ask the person before model work on a document (reading scanned pages, tidying) estimated over this many dollars; 0 asks every time. */
  ARTIFACTS_ASK_OVER: z.number().min(0).max(1_000).default(0.25),
  /** Render in a worker thread, so the system keeps answering the hub while it renders (off: on the system's own thread). */
  ARTIFACTS_RENDER_WORKER: z.boolean().default(true),
}).add(systemState('artifacts'));

/** The artifacts system's settings, resolved. */
export type ArtifactsSettings = ReturnType<typeof artifactsEnv.parse>;
