import * as z from 'zod';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { Config, Toolset } from '../config.ts';
import type { ExecFn } from '../analysis/scanner.ts';
import type { Detection } from '../project.ts';
import type { Logger } from '../logger.ts';
import type { SonarClient } from '../sonar/client.ts';
import { stripTags, trimLineEnds } from '../text.ts';

export interface ToolContext {
  client: SonarClient;
  config: Config;
  logger: Logger;
  /** Process runner for the analysis toolset; replaceable in tests. */
  exec: ExecFn;
  /** The project found in the workspace (sonar-project.properties etc.) when none is configured. */
  detection?: Detection;
}

/** Per-call facilities from the MCP request: cancellation and progress reporting. */
export interface CallExtra {
  signal: AbortSignal;
  /** Sends a progress notification if the client asked for them (no-op otherwise). */
  progress(progress: number, message?: string, total?: number): Promise<void>;
}

export const NO_EXTRA: CallExtra = { signal: new AbortController().signal, progress: async () => {} };

export interface ToolDefinition<Shape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  toolset: Toolset;
  /**
   * Tools that change state. SonarQube-changing tools need SONARQUBE_ENABLE_WRITES=true;
   * every write tool is hidden when SONARQUBE_READ_ONLY=true.
   */
  write?: boolean;
  annotations?: ToolAnnotations;
  input: Shape;
  handler: (args: z.output<z.ZodObject<Shape>>, ctx: ToolContext, extra: CallExtra) => Promise<Record<string, unknown>>;
}

/** Identity helper that keeps the handler's argument type tied to its input shape. */
export function defineTool<Shape extends z.ZodRawShape>(def: ToolDefinition<Shape>): ToolDefinition<Shape> {
  return def;
}

export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
export const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

// ---------------------------------------------------------------------------
// Shared input fields
// ---------------------------------------------------------------------------

export const projectKey = z
  .string()
  .min(1)
  .optional()
  .describe("Project key. Omit to use the current project (SONARQUBE_PROJECT, or sonar.projectKey in the workspace's sonar-project.properties). sonar_list_projects lists keys.");

export const branch = z.string().min(1).optional().describe('Branch name. Omit for the main branch. Not combinable with pullRequest.');
export const pullRequest = z.string().min(1).optional().describe('Pull request ID. Not combinable with branch.');

/**
 * An array parameter. Arrays sent as JSON-encoded strings are repaired before validation
 * (see normalizeArguments in server.ts), so the published schema stays a plain array.
 */
export function list<T extends z.ZodType>(item: T, bounds: { min?: number; max?: number } = {}) {
  let arr = z.array(item);
  if (bounds.min !== undefined) arr = arr.min(bounds.min);
  if (bounds.max !== undefined) arr = arr.max(bounds.max);
  return arr;
}

export const cursor = z.string().optional().describe('Opaque cursor from a previous response (nextCursor) to fetch the next page.');
export const pageSize = (def: number, max = 100) =>
  z.number().int().min(1).max(max).default(def).describe(`Results per page (default ${def}, max ${max}).`);

export const file = z
  .string()
  .min(1)
  .describe('File path relative to the project root (e.g. "src/app.ts"), or a full component key ("my_project:src/app.ts").');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function resolveProject(key: string | undefined, ctx: ToolContext): string {
  const d = ctx.detection;
  const resolved = key ?? ctx.config.defaultProject ?? (d && 'project' in d ? d.project.key : undefined);
  if (resolved) return resolved;
  if (d && 'ambiguous' in d) {
    throw new UserError(
      `Several projects are open: ${d.ambiguous.map((p) => `${p.key} (${p.source})`).join(', ')}. Pass projectKey to pick one.`,
    );
  }
  const searched = d && 'searched' in d && d.searched.length ? ` (looked in ${d.searched.join(', ')})` : '';
  throw new UserError(
    `projectKey is required: pass it, set SONARQUBE_PROJECT, or add sonar.projectKey to the project's sonar-project.properties${searched}. sonar_list_projects lists the keys.`,
  );
}

export function componentKey(fileOrKey: string, project: string | undefined, ctx: ToolContext): string {
  if (fileOrKey.includes(':')) return fileOrKey;
  return `${resolveProject(project, ctx)}:${fileOrKey.replace(/^\.?\//, '')}`;
}

/** Strip the "project:" prefix from a component key. */
export function filePath(component: string | undefined): string | undefined {
  if (!component) return undefined;
  const i = component.indexOf(':');
  return i === -1 ? component : component.slice(i + 1);
}

export function branchParams(args: { branch?: string | undefined; pullRequest?: string | undefined }) {
  if (args.branch && args.pullRequest) throw new UserError('Pass either branch or pullRequest, not both.');
  return { branch: args.branch, pullRequest: args.pullRequest };
}

/** Errors caused by bad tool input; reported to the model as-is. */
export class UserError extends Error {
  override name = 'UserError';
}

export function decodeCursor(c: string | undefined): number {
  if (!c) return 1;
  try {
    const { p } = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as { p?: unknown };
    if (typeof p === 'number' && Number.isInteger(p) && p >= 1) return p;
  } catch {
    /* fall through */
  }
  throw new UserError('Invalid cursor. Use the nextCursor value from the previous response unchanged.');
}

export function encodeCursor(page: number): string {
  return Buffer.from(JSON.stringify({ p: page }), 'utf8').toString('base64url');
}

export interface Paging {
  pageIndex?: number;
  pageSize?: number;
  total?: number;
}

/** SonarQube's Elasticsearch-backed endpoints refuse to page past 10 000 results. */
const ES_WINDOW = 10_000;

export function pageInfo(paging: Paging | undefined, page: number, ps: number, fallbackTotal = 0) {
  const total = paging?.total ?? fallbackTotal;
  const hasMore = page * ps < total && (page + 1) * ps <= ES_WINDOW;
  return { total, ...(hasMore ? { nextCursor: encodeCursor(page + 1) } : {}) };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Turn SonarQube's HTML (rule descriptions, highlighted source) into plain text. */
export function htmlToText(html: string | undefined): string {
  if (!html) return '';
  // Bounded patterns only: tag attributes are capped so matching stays linear.
  const marked = html
    .replace(/<br ?\/?>/gi, '\n')
    .replace(/<\/(?:p|div|h[1-6]|li|pre|tr)>/gi, '\n')
    .replace(/<li\b[^>]{0,200}>/gi, '- ')
    .replace(/<h([1-6])\b[^>]{0,200}>/gi, (_m, n: string) => `${'#'.repeat(Number(n))} `);
  return collapseBlankLines(trimLineEnds(decodeEntities(stripTags(marked)))).trim();
}

/** Collapse runs of blank lines into a single blank line. */
function collapseBlankLines(s: string): string {
  const out: string[] = [];
  for (const line of s.split('\n')) {
    if (line === '' && out.at(-1) === '') continue;
    out.push(line);
  }
  return out.join('\n');
}

/** Strip highlighting markup from one line of source code, preserving whitespace. */
export function codeLineToText(html: string | undefined): string {
  return html ? decodeEntities(stripTags(html)) : '';
}

export function facetCounts(facets: { property: string; values: { val: string; count: number }[] }[] | undefined, property: string) {
  const f = facets?.find((x) => x.property === property);
  if (!f) return undefined;
  return Object.fromEntries(f.values.filter((v) => v.count > 0).map((v) => [v.val, v.count]));
}

export function settledValue<T>(r: PromiseSettledResult<T>, label: string, warnings: string[]): T | undefined {
  if (r.status === 'fulfilled') return r.value;
  warnings.push(`${label}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
  return undefined;
}
