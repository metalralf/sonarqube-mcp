import * as z from 'zod';
import {
  READ_ONLY,
  WRITE,
  UserError,
  branch,
  branchParams,
  componentKey,
  cursor,
  decodeCursor,
  defineTool,
  facetCounts,
  file,
  filePath,
  pageInfo,
  pageSize,
  projectKey,
  pullRequest,
  resolveProject,
  list,
} from './common.ts';

const SOFTWARE_QUALITIES = ['MAINTAINABILITY', 'RELIABILITY', 'SECURITY'] as const;
const IMPACT_SEVERITIES = ['BLOCKER', 'HIGH', 'MEDIUM', 'LOW', 'INFO'] as const;
const ISSUE_STATUSES = ['OPEN', 'CONFIRMED', 'FALSE_POSITIVE', 'ACCEPTED', 'FIXED'] as const;

interface ApiIssue {
  key: string;
  rule: string;
  component: string;
  line?: number;
  message: string;
  impacts?: { softwareQuality: string; severity: string }[];
  severity?: string;
  type?: string;
  issueStatus?: string;
  status?: string;
  effort?: string;
  tags?: string[];
  creationDate?: string;
  cleanCodeAttribute?: string;
  textRange?: { startLine: number; endLine: number };
  author?: string;
  flows?: ApiFlow[];
  comments?: { login?: string; markdown?: string; htmlText?: string; createdAt?: string }[];
}

interface ApiFlow {
  type?: string;
  description?: string;
  locations?: { component?: string; textRange?: { startLine: number }; msg?: string }[];
}

const MAX_FLOWS = 5;
const MAX_LOCATIONS = 20;

/**
 * Secondary locations of an issue. For taint analysis and symbolic execution the issue line
 * is only the sink; the flow shows where the data comes from, which agents need to fix it.
 */
export function compactFlows(flows: ApiFlow[] | undefined) {
  const out = (flows ?? [])
    .map((f) => ({
      ...(f.type ? { type: f.type } : {}),
      ...(f.description ? { description: f.description } : {}),
      steps: (f.locations ?? []).slice(0, MAX_LOCATIONS).map((l) => ({ file: filePath(l.component), line: l.textRange?.startLine, message: l.msg || undefined })),
    }))
    .filter((f) => f.steps.length)
    .slice(0, MAX_FLOWS);
  return out.length ? out : undefined;
}

interface IssueSearch {
  total: number;
  paging?: { pageIndex: number; pageSize: number; total: number };
  issues: ApiIssue[];
  facets?: { property: string; values: { val: string; count: number }[] }[];
}

const compactIssue = (i: ApiIssue) => ({
  key: i.key,
  rule: i.rule,
  file: filePath(i.component),
  line: i.line ?? i.textRange?.startLine,
  ...(i.textRange && i.textRange.endLine !== i.textRange.startLine ? { endLine: i.textRange.endLine } : {}),
  message: i.message,
  impacts: i.impacts?.length ? i.impacts.map((x) => `${x.softwareQuality}:${x.severity}`) : undefined,
  // Legacy fields, kept for servers before 10.2 that have no impacts.
  ...(i.impacts?.length ? {} : { severity: i.severity, type: i.type }),
  status: i.issueStatus ?? i.status,
  effort: i.effort,
  ...(i.tags?.length ? { tags: i.tags } : {}),
  created: i.creationDate,
  flows: compactFlows(i.flows),
});

export const searchIssues = defineTool({
  name: 'sonar_search_issues',
  title: 'Search issues',
  toolset: 'issues',
  description:
    'Search code issues (bugs, vulnerabilities, code smells) in a project, branch or pull request. Defaults to open issues (OPEN, CONFIRMED). Filter by file, software quality, severity, rule, tag or new code. Returns compact results with file paths, line numbers and data-flow steps where SonarQube has them; use sonar_get_rule to learn how to fix a rule and sonar_get_source to read the code.',
  annotations: READ_ONLY,
  input: {
    projectKey,
    branch,
    pullRequest,
    files: list(file, { max: 50 }).optional().describe('Restrict to these files.'),
    issueKeys: list(z.string(), { max: 100 }).optional().describe('Fetch specific issues by key.'),
    softwareQualities: list(z.enum(SOFTWARE_QUALITIES)).optional(),
    severities: list(z.enum(IMPACT_SEVERITIES)).optional().describe('Impact severities.'),
    statuses: list(z.enum(ISSUE_STATUSES)).optional().describe('Issue statuses (default OPEN, CONFIRMED).'),
    rules: list(z.string()).optional().describe('Rule keys, e.g. "typescript:S1854".'),
    tags: list(z.string()).optional(),
    newCodeOnly: z.boolean().optional().describe('Only issues introduced in the new code period.'),
    sortBy: z.enum(['SEVERITY', 'FILE_LINE', 'CREATION_DATE', 'UPDATE_DATE']).optional(),
    ascending: z.boolean().optional(),
    includeSummary: z.boolean().default(false).describe('Also return counts by software quality, severity and rule for the whole result set.'),
    cursor,
    pageSize: pageSize(25),
  },
  async handler(args, ctx) {
    const project = resolveProject(args.projectKey, ctx);
    const p = decodeCursor(args.cursor);
    const components = args.files?.length ? args.files.map((f) => componentKey(f, project, ctx)) : [project];
    const res = await ctx.client.get<IssueSearch>('/api/issues/search', {
      componentKeys: components,
      ...branchParams(args),
      issues: args.issueKeys,
      impactSoftwareQualities: args.softwareQualities,
      impactSeverities: args.severities,
      issueStatuses: args.issueKeys?.length && !args.statuses ? undefined : (args.statuses ?? ['OPEN', 'CONFIRMED']),
      rules: args.rules,
      tags: args.tags,
      inNewCodePeriod: args.newCodeOnly || undefined,
      s: args.sortBy,
      asc: args.ascending,
      facets: args.includeSummary ? ['impactSoftwareQualities', 'impactSeverities', 'rules'] : undefined,
      p,
      ps: args.pageSize,
    });
    return {
      ...pageInfo(res.paging, p, args.pageSize, res.total),
      ...(args.includeSummary
        ? {
            summary: {
              bySoftwareQuality: facetCounts(res.facets, 'impactSoftwareQualities') ?? {},
              bySeverity: facetCounts(res.facets, 'impactSeverities') ?? {},
              topRules: facetCounts(res.facets, 'rules') ?? {},
            },
          }
        : {}),
      issues: res.issues.map(compactIssue),
    };
  },
});

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export const changeIssueStatus = defineTool({
  name: 'sonar_change_issue_status',
  title: 'Change issue status',
  toolset: 'issues',
  write: true,
  description:
    'Apply a workflow transition to one or more issues, optionally with a comment explaining why. "accept" and "falsepositive" need the Administer Issues permission. Use "accept" (SonarQube 10.4+) instead of the deprecated "wontfix"; "confirm"/"unconfirm" are deprecated too.',
  annotations: WRITE,
  input: {
    issueKeys: list(z.string().min(1), { min: 1, max: 50 }).describe('Issue keys from sonar_search_issues.'),
    transition: z
      .enum(['accept', 'falsepositive', 'reopen', 'resolve', 'confirm', 'unconfirm', 'wontfix'])
      .optional()
      .describe('Workflow transition. Omit to only add a comment.'),
    comment: z.string().min(1).max(4000).optional().describe('Comment to add to every issue (Markdown supported).'),
  },
  async handler({ issueKeys, transition, comment }, ctx) {
    if (!transition && !comment) throw new UserError('Pass a transition, a comment, or both.');
    // Not /api/issues/bulk_change: it silently drops comments unless type or severity also changes.
    const results = await mapLimit(issueKeys, 4, async (issue) => {
      try {
        if (transition) await ctx.client.post('/api/issues/do_transition', { issue, transition });
        if (comment) await ctx.client.post('/api/issues/add_comment', { issue, text: comment });
        return { issue, ok: true as const };
      } catch (err) {
        return { issue, ok: false as const, error: err instanceof Error ? err.message : String(err) };
      }
    });
    const failed = results.filter((r) => !r.ok);
    return {
      transition: transition ?? null,
      commented: Boolean(comment),
      succeeded: results.length - failed.length,
      failed: failed.length,
      ...(failed.length ? { failures: failed } : {}),
    };
  },
});

interface Changelog {
  changelog: { user?: string; creationDate: string; diffs: { key: string; oldValue?: string; newValue?: string }[] }[];
}

export const getIssue = defineTool({
  name: 'sonar_get_issue',
  title: 'Get issue details',
  toolset: 'issues',
  description:
    'Get one issue in full: location, data-flow steps (where tainted or null data comes from), comments and status history. Use it before fixing an issue whose line is only the sink, or to see why an issue was accepted before.',
  annotations: READ_ONLY,
  input: {
    issueKey: z.string().min(1).describe('Issue key from sonar_search_issues.'),
    branch,
    pullRequest,
  },
  async handler(args, ctx) {
    const [search, changelog] = await Promise.all([
      ctx.client.get<IssueSearch>('/api/issues/search', { issues: args.issueKey, ...branchParams(args), additionalFields: 'comments' }),
      ctx.client.get<Changelog>('/api/issues/changelog', { issue: args.issueKey }).catch(() => ({ changelog: [] })),
    ]);
    const issue = search.issues[0];
    if (!issue) throw new UserError(`Issue ${args.issueKey} not found${args.branch || args.pullRequest ? ' on that branch or pull request' : ''}.`);
    return {
      ...compactIssue(issue),
      rule: issue.rule,
      comments: (issue.comments ?? []).map((c) => ({ by: c.login, at: c.createdAt, text: c.markdown ?? c.htmlText })),
      history: changelog.changelog.map((c) => ({
        at: c.creationDate,
        by: c.user,
        changes: c.diffs.map((d) => `${d.key}: ${d.oldValue ?? '∅'} → ${d.newValue ?? '∅'}`),
      })),
    };
  },
});

export const issueTools = [searchIssues, getIssue, changeIssueStatus];
