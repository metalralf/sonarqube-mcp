import { resolve } from 'node:path';
import * as z from 'zod';
import { trimTrailingSlashes } from './text.ts';

export const TOOLSETS = ['projects', 'issues', 'hotspots', 'rules', 'code', 'measures', 'system', 'analysis'] as const;
export type Toolset = (typeof TOOLSETS)[number];

/** Toolsets enabled when SONARQUBE_TOOLSETS is not set. `analysis` runs local processes, so it is opt-in. */
export const DEFAULT_TOOLSETS: readonly Toolset[] = TOOLSETS.filter((t) => t !== 'analysis');

const bool = (name: string) =>
  z
    .enum(['true', 'false', '1', '0', 'yes', 'no', ''])
    .optional()
    .transform((v) => v === 'true' || v === '1' || v === 'yes')
    .describe(name);

const csv = z
  .string()
  .optional()
  .transform((v) =>
    (v ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

const int = (fallback: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === '') return fallback;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) {
        ctx.addIssue({ code: 'custom', message: `must be an integer between ${min} and ${max}` });
        return z.NEVER;
      }
      return n;
    });

const EnvSchema = z.object({
  SONARQUBE_URL: z
    .url({ protocol: /^https?$/ })
    .default('http://localhost:9000')
    .transform(trimTrailingSlashes),
  SONARQUBE_TOKEN: z.string().optional(),
  SONARQUBE_ORG: z.string().optional(),
  SONARQUBE_ORGANIZATION: z.string().optional(),
  SONARQUBE_PROJECT: z.string().optional(),
  SONARQUBE_PROJECT_DIR: z.string().optional(),
  SONARQUBE_ENABLE_ANALYSIS: bool('SONARQUBE_ENABLE_ANALYSIS'),
  SONARQUBE_AUTH_SCHEME: z.enum(['bearer', 'basic']).default('bearer'),
  SONARQUBE_TOOLSETS: csv,
  SONARQUBE_READ_ONLY: bool('SONARQUBE_READ_ONLY'),
  SONARQUBE_ENABLE_WRITES: bool('SONARQUBE_ENABLE_WRITES'),
  SONARQUBE_TIMEOUT_MS: int(30_000, 1_000, 600_000),
  SONARQUBE_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  SONARQUBE_TRANSPORT: z.enum(['stdio', 'http']).default('stdio'),
  SONARQUBE_HTTP_HOST: z.string().default('127.0.0.1'),
  SONARQUBE_HTTP_PORT: int(8080, 0, 65_535),
  SONARQUBE_MCP_AUTH_TOKEN: z.string().optional(),
  SONARQUBE_HTTP_ALLOW_NO_AUTH: bool('SONARQUBE_HTTP_ALLOW_NO_AUTH'),
  SONARQUBE_HTTP_ALLOWED_HOSTS: csv,
  SONARQUBE_HTTP_ALLOWED_ORIGINS: csv,

  SONARQUBE_ANALYSIS_ROOTS: csv,
  SONARQUBE_SCANNER: z.enum(['auto', 'docker', 'local']).default('auto'),
  SONARQUBE_SCANNER_IMAGE: z.string().default('sonarsource/sonar-scanner-cli:11.1'),
  SONARQUBE_SCANNER_TIMEOUT_MS: int(600_000, 10_000, 3_600_000),
});

export interface Config {
  url: string;
  token: string | undefined;
  organization: string | undefined;
  defaultProject: string | undefined;
  /** Folder whose sonar-project.properties names the project when none is configured (default: working directory). */
  projectDir: string;
  authScheme: 'bearer' | 'basic';
  toolsets: ReadonlySet<Toolset>;
  readOnly: boolean;
  /** Opt-in for tools that change SonarQube state (issue status, hotspot review). */
  enableWrites: boolean;
  timeoutMs: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  transport: 'stdio' | 'http';
  http: {
    host: string;
    port: number;
    authToken: string | undefined;
    allowNoAuth: boolean;
    allowedHosts: string[];
    allowedOrigins: string[];
  };
  analysis: {
    roots: string[];
    scanner: 'auto' | 'docker' | 'local';
    image: string;
    timeoutMs: number;
  };
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty strings as "unset" so `FOO=` in a .env file falls back to defaults.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new ConfigError(`Invalid configuration:\n${lines.join('\n')}`);
  }
  const e = parsed.data;

  const unknown = e.SONARQUBE_TOOLSETS.filter((t) => !(TOOLSETS as readonly string[]).includes(t));
  if (unknown.length) {
    throw new ConfigError(`Unknown toolset(s) in SONARQUBE_TOOLSETS: ${unknown.join(', ')}. Valid: ${TOOLSETS.join(', ')}`);
  }
  const toolsets = new Set<Toolset>(e.SONARQUBE_TOOLSETS.length ? (e.SONARQUBE_TOOLSETS as Toolset[]) : DEFAULT_TOOLSETS);
  if (e.SONARQUBE_ENABLE_ANALYSIS) toolsets.add('analysis');

  const http = {
    host: e.SONARQUBE_HTTP_HOST,
    port: e.SONARQUBE_HTTP_PORT,
    authToken: e.SONARQUBE_MCP_AUTH_TOKEN,
    allowNoAuth: e.SONARQUBE_HTTP_ALLOW_NO_AUTH,
    allowedHosts: e.SONARQUBE_HTTP_ALLOWED_HOSTS,
    allowedOrigins: e.SONARQUBE_HTTP_ALLOWED_ORIGINS,
  };

  if (e.SONARQUBE_TRANSPORT === 'http') {
    if (!http.authToken && !http.allowNoAuth) {
      throw new ConfigError(
        'HTTP transport requires SONARQUBE_MCP_AUTH_TOKEN (clients send it as "Authorization: Bearer <token>"). ' +
          'Set SONARQUBE_HTTP_ALLOW_NO_AUTH=true only for loopback-only development.',
      );
    }
    if (http.allowNoAuth && !http.authToken && !LOOPBACK.has(http.host)) {
      throw new ConfigError('SONARQUBE_HTTP_ALLOW_NO_AUTH=true is only allowed when SONARQUBE_HTTP_HOST is a loopback address.');
    }
    if (toolsets.has('analysis')) {
      throw new ConfigError('The "analysis" toolset runs local processes and cannot be enabled with the HTTP transport.');
    }
  }

  const projectDir = resolve(e.SONARQUBE_PROJECT_DIR ?? process.cwd());
  const roots = (e.SONARQUBE_ANALYSIS_ROOTS.length ? e.SONARQUBE_ANALYSIS_ROOTS : [projectDir]).map((r) => resolve(r));

  return {
    url: e.SONARQUBE_URL,
    token: e.SONARQUBE_TOKEN,
    organization: e.SONARQUBE_ORG ?? e.SONARQUBE_ORGANIZATION,
    defaultProject: e.SONARQUBE_PROJECT,
    projectDir,
    authScheme: e.SONARQUBE_AUTH_SCHEME,
    toolsets,
    readOnly: e.SONARQUBE_READ_ONLY,
    enableWrites: e.SONARQUBE_ENABLE_WRITES && !e.SONARQUBE_READ_ONLY,
    timeoutMs: e.SONARQUBE_TIMEOUT_MS,
    logLevel: e.SONARQUBE_LOG_LEVEL,
    transport: e.SONARQUBE_TRANSPORT,
    http,
    analysis: {
      roots,
      scanner: e.SONARQUBE_SCANNER,
      image: e.SONARQUBE_SCANNER_IMAGE,
      timeoutMs: e.SONARQUBE_SCANNER_TIMEOUT_MS,
    },
  };
}
