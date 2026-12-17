import { parseArgs } from 'node:util';
import * as z from 'zod';
import { loadConfig, type Config } from './config.ts';
import { createLogger } from './logger.ts';
import { VERSION, createContext, type ServerDeps } from './server.ts';
import { SonarApiError } from './sonar/client.ts';
import { UserError, type ToolDefinition } from './tools/common.ts';
import { searchIssues } from './tools/issues.ts';
import { detectFromDirs } from './project.ts';
import { projectHealth } from './tools/projects.ts';

/**
 * Command-line use of the same tools, for CI pipelines and people:
 *   sonarqube-mcp health [--json] [--fail-on-gate]
 *   sonarqube-mcp issues [--new-code] [--json] [--fail-on-issues]
 * The --json output is a versioned contract (schemaVersion); the text output is for humans.
 */

export const CLI_SCHEMA_VERSION = 1;

export const EXIT = { ok: 0, failed: 1, usage: 2, sonar: 3 } as const;

export interface CliIO {
  out: (s: string) => void;
  err: (s: string) => void;
}

const COMMON = {
  project: { type: 'string', short: 'p' },
  branch: { type: 'string', short: 'b' },
  'pull-request': { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

const HELP = `sonarqube-mcp ${VERSION}

Usage:
  sonarqube-mcp                     Start the MCP server (stdio, or HTTP with SONARQUBE_TRANSPORT=http)
  sonarqube-mcp health [options]    Quality gate, key metrics and changes since the previous analysis
  sonarqube-mcp issues [options]    Open issues, most severe first

Options:
  -p, --project <key>       Project key (default: SONARQUBE_PROJECT, then sonar.projectKey in ./sonar-project.properties)
  -b, --branch <name>       Branch
      --pull-request <id>   Pull request
      --json                Machine-readable output (versioned, see schemaVersion)
  health:
      --fail-on-gate        Exit 1 when the quality gate is not OK
  issues:
      --new-code            Only issues in the new code period
      --severity <list>     Impact severities, e.g. BLOCKER,HIGH
      --quality <list>      Software qualities, e.g. SECURITY,RELIABILITY
      --limit <n>           Maximum issues to list (default 50, max 100)
      --fail-on-issues      Exit 1 when any issue matches

Configuration comes from the same environment variables as the server (SONARQUBE_URL, SONARQUBE_TOKEN, ...).
Exit codes: 0 ok, 1 check failed, 2 usage or configuration error, 3 SonarQube error.
`;

async function runTool(tool: ToolDefinition<any>, args: Record<string, unknown>, config: Config, deps: ServerDeps) {
  const parsed = z.object(tool.input).safeParse(args);
  if (!parsed.success) throw new UserError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const ctx = createContext(config, deps);
  if (!config.defaultProject) ctx.detection = detectFromDirs([config.projectDir]);
  return tool.handler(parsed.data, ctx, { signal: new AbortController().signal, progress: async () => {} });
}

const scope = (v: { project?: string; branch?: string; 'pull-request'?: string }) => ({
  ...(v.project ? { projectKey: v.project } : {}),
  ...(v.branch ? { branch: v.branch } : {}),
  ...(v['pull-request'] ? { pullRequest: v['pull-request'] } : {}),
});

const list = (v: string | undefined) => (v ? v.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) : undefined);

function comparatorText(comparator: string, threshold: string | undefined) {
  if (threshold === undefined) return '';
  return comparator === 'LT' ? `needs ≥ ${threshold}` : comparator === 'GT' ? `needs ≤ ${threshold}` : `threshold ${threshold}`;
}

function renderHealth(h: any): string {
  const lines: string[] = [];
  const where = [h.projectKey, h.branch && `branch ${h.branch}`, h.pullRequest && `PR ${h.pullRequest}`].filter(Boolean).join(', ');
  const gate = h.qualityGate?.status ?? 'UNKNOWN';
  lines.push(`Quality gate: ${gate === 'OK' ? '✓ OK' : gate === 'ERROR' ? '✗ FAILED' : gate}  (${where})`);
  for (const c of h.qualityGate?.failingConditions ?? []) lines.push(`  ✗ ${c.metric}: ${c.actual ?? '?'} (${comparatorText(c.comparator, c.threshold)})`);
  if (h.metrics) {
    const m = h.metrics as Record<string, string>;
    const parts = [
      m.coverage !== undefined && `coverage ${m.coverage}%`,
      m.duplicated_lines_density !== undefined && `duplication ${m.duplicated_lines_density}%`,
      m.ncloc !== undefined && `${m.ncloc} lines`,
      m.new_coverage !== undefined && `new-code coverage ${m.new_coverage}%`,
    ].filter(Boolean);
    if (parts.length) lines.push(`Metrics: ${parts.join(' · ')}`);
  }
  if (h.openIssues) {
    const byQ = Object.entries(h.openIssues.bySoftwareQuality ?? {}).map(([k, v]) => `${k.toLowerCase()} ${v}`);
    lines.push(`Open issues: ${h.openIssues.total}${byQ.length ? ` (${byQ.join(', ')})` : ''}`);
  }
  if (h.hotspotsToReview !== null && h.hotspotsToReview !== undefined) lines.push(`Hotspots to review: ${h.hotspotsToReview}`);
  const s = h.sinceLastAnalysis;
  if (s?.previousAnalysis) {
    lines.push(`Since previous analysis (${String(s.previousAnalysis).slice(0, 10)}):`);
    for (const [metric, c] of Object.entries((s.metrics ?? {}) as Record<string, { from: string; to: string; change: string; trend: string }>)) {
      lines.push(`  ${c.trend === 'worse' ? '▲' : c.trend === 'better' ? '▼' : '•'} ${metric} ${c.from} → ${c.to} (${c.change}, ${c.trend})`);
    }
    if (!s.metrics) lines.push('  no metric changed');
  }
  for (const e of s?.events ?? []) lines.push(`Event: ${e}`);
  if (h.lastAnalysis) lines.push(`Last analysis: ${h.lastAnalysis}`);
  lines.push(`Dashboard: ${h.dashboard}`);
  for (const w of h.warnings ?? []) lines.push(`Warning: ${w}`);
  return `${lines.join('\n')}\n`;
}

function renderIssues(r: any): string {
  if (!r.issues.length) return 'No matching issues.\n';
  const lines = r.issues.map(
    (i: any) => `${i.file}:${i.line ?? '-'}  ${(i.impacts ?? [i.severity]).join(',')}  ${i.rule}\n    ${i.message}`,
  );
  const more = r.total > r.issues.length ? `\n… and ${r.total - r.issues.length} more (use --limit or --json)` : '';
  return `${r.total} issue(s):\n${lines.join('\n')}${more}\n`;
}

/** Runs a CLI command and returns the process exit code. */
export async function runCli(argv: string[], io: CliIO, env: NodeJS.ProcessEnv = process.env, deps: ServerDeps = {}): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    io.out(HELP);
    return EXIT.ok;
  }

  let config: Config;
  try {
    config = loadConfig(env);
  } catch (err) {
    io.err(`${(err as Error).message}\n`);
    return EXIT.usage;
  }
  const logger = createLogger(config.logLevel === 'info' ? 'warn' : config.logLevel, (l) => io.err(l));
  const d = { ...deps, logger };

  try {
    if (command === 'health') {
      const { values } = parseArgs({ args: rest, options: { ...COMMON, 'fail-on-gate': { type: 'boolean' } }, strict: true });
      if (values.help) return (io.out(HELP), EXIT.ok);
      const h = await runTool(projectHealth, scope(values), config, d);
      io.out(values.json ? `${JSON.stringify({ schemaVersion: CLI_SCHEMA_VERSION, command: 'health', version: VERSION, result: h }, null, 2)}\n` : renderHealth(h));
      const status = (h.qualityGate as { status?: string } | null)?.status;
      return values['fail-on-gate'] && status !== 'OK' ? EXIT.failed : EXIT.ok;
    }
    if (command === 'issues') {
      const { values } = parseArgs({
        args: rest,
        options: {
          ...COMMON,
          'new-code': { type: 'boolean' },
          severity: { type: 'string' },
          quality: { type: 'string' },
          limit: { type: 'string' },
          'fail-on-issues': { type: 'boolean' },
        },
        strict: true,
      });
      if (values.help) return (io.out(HELP), EXIT.ok);
      const limit = values.limit === undefined ? 50 : Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new UserError('--limit must be an integer from 1 to 100.');
      const r = await runTool(
        searchIssues,
        {
          ...scope(values),
          ...(values['new-code'] ? { newCodeOnly: true } : {}),
          ...(values.severity ? { severities: list(values.severity) } : {}),
          ...(values.quality ? { softwareQualities: list(values.quality) } : {}),
          sortBy: 'SEVERITY',
          pageSize: limit,
        },
        config,
        d,
      );
      io.out(values.json ? `${JSON.stringify({ schemaVersion: CLI_SCHEMA_VERSION, command: 'issues', version: VERSION, result: r }, null, 2)}\n` : renderIssues(r));
      return values['fail-on-issues'] && (r.total as number) > 0 ? EXIT.failed : EXIT.ok;
    }
    io.err(`Unknown command "${command}". Run "sonarqube-mcp --help".\n`);
    return EXIT.usage;
  } catch (err) {
    if (err instanceof SonarApiError) {
      io.err(`${err.message}${err.hint ? `\nHint: ${err.hint}` : ''}\n`);
      return EXIT.sonar;
    }
    if (err instanceof UserError || (err as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
      io.err(`${(err as Error).message}\n`);
      return EXIT.usage;
    }
    throw err;
  }
}
