/**
 * The e2e suite's tunables. By default it boots its own stack (hub, fs, input, widgets, code, the database fleet, claude, the web
 * system when `TAVILY_API_KEY` is set, and the ollama system offering EmbeddingGemma when an Ollama answers at `FNLOOM_E2E_OLLAMA`) on `FNLOOM_E2E_PORT` with a fresh data folder and its own admin account; set
 * `FNLOOM_E2E_URL` to test a stack that is already running instead (then `FNLOOM_E2E_EMAIL` /
 * `FNLOOM_E2E_PASSWORD` must be that hub's admin).
 */
import { env } from '@ayepi/env';
import { z } from 'zod';

export const e2eEnv = env({
  FNLOOM_E2E_URL: z.string().optional(),
  FNLOOM_E2E_PORT: z.number().int().min(4301).max(65535).default(4330),
  FNLOOM_E2E_DATA: z.string().default('.harness-test/e2e'),
  /** The port of the hub the restart test starts for itself, which installs and supervises fs. */
  FNLOOM_E2E_RESTART_PORT: z.number().int().min(4301).max(65535).default(4331),
  /** The first of two ports the build 9 suite serves its local MCP server and JSON service on. */
  FNLOOM_E2E_SERVICE_PORT: z.number().int().min(4301).max(65534).default(4332),
  /** Run the claude suite, which starts one real Claude Code session (on Haiku) with this machine's Claude login. */
  FNLOOM_E2E_CLAUDE: z.boolean().default(false),
  FNLOOM_E2E_EMAIL: z.email().default('e2e@harness.local'),
  FNLOOM_E2E_PASSWORD: z.string().min(10).default('e2e-admin-password'),
  /** How long the stack may take to start each part (the hub alone takes about 45s from source on a busy machine). */
  FNLOOM_E2E_START_TIMEOUT: z.number().int().min(10_000).default(180_000),
  /** How long one agent turn may take with a free model. */
  FNLOOM_E2E_TURN_TIMEOUT: z.number().int().min(10_000).default(240_000),
  /** The Tavily key: with it the stack runs the web system and the web suite runs; without, that suite is skipped. */
  TAVILY_API_KEY: z.string().min(1).optional(),
  /**
   * The local Ollama: when it answers, the stack runs the ollama system on it offering `embeddinggemma` (search by
   * meaning, once that model is pulled there), and the graph contextor suite uses it (skipped when it doesn't answer).
   */
  FNLOOM_E2E_OLLAMA: z.string().default('http://127.0.0.1:11434'),
  /** The Ollama models the graph suite tries, first one present wins: a small tool-capable one first. */
  FNLOOM_E2E_OLLAMA_MODELS: z.string().default('qwen2.5:3b,llama3.2:3b,deepseek-r1:7b'),
  /** How long one local-model turn may take (qwen2.5:3b answers in seconds; a reasoning model like deepseek-r1:7b can take over 7 minutes on a two-step turn). */
  FNLOOM_E2E_LOCAL_TURN_TIMEOUT: z.number().int().min(10_000).default(900_000),
});

/** The parsed e2e settings. */
export type E2eSettings = ReturnType<typeof e2eEnv.parse>;
