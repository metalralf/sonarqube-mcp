import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs a program without a shell. Arguments are passed as an array, so nothing is ever interpreted by a shell. */
export type ExecFn = (file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<ExecResult>;

export const execProcess: ExecFn = (file, args, { cwd, env, timeoutMs }) =>
  new Promise((done) => {
    execFile(file, args, { cwd, env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      done({
        code: e ? (typeof e.code === 'number' ? e.code : 127) : 0,
        stdout: String(stdout),
        stderr: e && typeof e.code === 'string' ? `${e.message}\n${String(stderr)}` : String(stderr),
        timedOut: Boolean(e?.killed),
      });
    });
  });

/**
 * Resolve a project directory and make sure it is inside one of the allowed roots,
 * following symlinks so a link cannot point outside them.
 */
export function resolveProjectDir(input: string, roots: readonly string[]): string {
  const base = roots[0] ?? process.cwd();
  const candidate = isAbsolute(input) ? input : resolve(base, input);
  if (!existsSync(candidate)) throw new Error(`Project directory does not exist: ${candidate}`);
  const real = realpathSync(candidate);
  const inside = roots.some((r) => {
    const root = existsSync(r) ? realpathSync(r) : r;
    const rel = relative(root, real);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  });
  if (!inside) {
    throw new Error(`Project directory ${real} is outside the allowed roots (${roots.join(', ')}). Set SONARQUBE_ANALYSIS_ROOTS to allow it.`);
  }
  return real;
}

/** Properties the agent may not set: credentials and the target server come from this server's own configuration. */
const FORBIDDEN_PROPERTIES = /^sonar\.(token|login|password|host\.url|scanner\.(proxy|truststore|keystore)[a-zA-Z.]*|ws\.timeout|working\.directory)$/;
const PROPERTY_KEY = /^sonar\.[A-Za-z0-9_.-]+$/;

export function scannerProperties(props: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(props)) {
    if (!PROPERTY_KEY.test(k)) throw new Error(`Invalid property "${k}": only sonar.* keys are accepted.`);
    if (FORBIDDEN_PROPERTIES.test(k)) throw new Error(`Property "${k}" cannot be set from a tool call; it comes from the server configuration.`);
    if (/[\r\n]/.test(v)) throw new Error(`Property "${k}" must not contain line breaks.`);
    out.push(`-D${k}=${v}`);
  }
  return out;
}

export function readReportTask(dir: string): { ceTaskId?: string; dashboardUrl?: string } {
  const file = join(dir, '.scannerwork', 'report-task.txt');
  if (!existsSync(file)) return {};
  const entries = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.split('=', 2) as [string, string | undefined])
    .filter(([, v]) => v !== undefined);
  const map = new Map(entries.map(([k, v]) => [k.trim(), (v ?? '').trim()]));
  return { ceTaskId: map.get('ceTaskId'), dashboardUrl: map.get('dashboardUrl') };
}

export const DEFAULT_EXCLUSIONS = ['**/node_modules/**', '**/dist/**', '**/build/**', '**/target/**', '**/vendor/**', '**/.git/**', '**/coverage/**', '**/bin/**', '**/obj/**'];

export function tail(text: string, lines = 60): string {
  const all = text.trimEnd().split('\n');
  return all.slice(-lines).join('\n');
}

/** Rewrite a loopback SonarQube URL so a container can reach the host. */
export function dockerHostUrl(url: string, platform: NodeJS.Platform = process.platform): { url: string; extraArgs: string[] } {
  const u = new URL(url);
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  if (!loopback) return { url, extraArgs: [] };
  if (platform === 'linux') return { url, extraArgs: ['--network=host'] };
  u.hostname = 'host.docker.internal';
  return { url: u.toString().replace(/\/$/, ''), extraArgs: [] };
}
