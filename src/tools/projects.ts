import * as z from 'zod';
import { SonarApiError } from '../sonar/client.ts';
import {
  READ_ONLY,
  branch,
  branchParams,
  cursor,
  decodeCursor,
  defineTool,
  facetCounts,
  pageInfo,
  pageSize,
  projectKey,
  pullRequest,
  resolveProject,
  settledValue,
  type ToolContext,
} from './common.ts';

interface SearchProjects {
  paging: { pageIndex: number; pageSize: number; total: number };
  components: { key: string; name: string; qualifier?: string; visibility?: string; isFavorite?: boolean }[];
}

export const listProjects = defineTool({
  name: 'sonar_list_projects',
  title: 'List projects',
  toolset: 'projects',
  description: 'List SonarQube projects the token can browse, optionally filtered by name or key. Use it to find the projectKey other tools need.',
  annotations: READ_ONLY,
  input: {
    query: z.string().min(2).optional().describe('Filter by part of the project name or key (at least 2 characters).'),
    cursor,
    pageSize: pageSize(50, 500),
  },
  async handler({ query, cursor: c, pageSize: ps }, ctx) {
    const p = decodeCursor(c);
    const res = await ctx.client.get<SearchProjects>('/api/components/search_projects', {
      filter: query ? `query = "${query.replace(/"/g, '')}"` : undefined,
      organization: ctx.client.organization,
      p,
      ps,
    });
    return {
      ...pageInfo(res.paging, p, ps),
      projects: res.components.map((x) => ({ key: x.key, name: x.name, ...(x.visibility ? { visibility: x.visibility } : {}) })),
    };
  },
});

const HEALTH_METRICS = [
  'ncloc',
  'coverage',
  'duplicated_lines_density',
  'violations',
  'bugs',
  'vulnerabilities',
  'code_smells',
  'security_hotspots',
  'reliability_rating',
  'security_rating',
  'sqale_rating',
  'new_coverage',
  'new_duplicated_lines_density',
  'new_violations',
];
const MINIMAL_METRICS = ['ncloc', 'coverage', 'duplicated_lines_density', 'violations'];

interface Measure {
  metric: string;
  value?: string;
  period?: { value?: string };
  periods?: { value?: string }[];
}

export async function fetchMeasures(ctx: ToolContext, component: string, metricKeys: string[], bp: object) {
  const res = await ctx.client.get<{ component: { measures: Measure[] } }>('/api/measures/component', {
    component,
    metricKeys,
    ...bp,
  });
  const values: Record<string, string> = {};
  for (const m of res.component.measures) {
    const v = m.value ?? m.period?.value ?? m.periods?.[0]?.value;
    if (v !== undefined) values[m.metric] = v;
  }
  return values;
}

async function healthMeasures(ctx: ToolContext, key: string, bp: object) {
  try {
    return await fetchMeasures(ctx, key, HEALTH_METRICS, bp);
  } catch (err) {
    // Older or MQR-only servers may not know every classic metric; retry with keys every edition has.
    if (err instanceof SonarApiError && (err.status === 404 || err.status === 400) && /metric/i.test(err.message)) {
      return fetchMeasures(ctx, key, MINIMAL_METRICS, bp);
    }
    throw err;
  }
}

interface QualityGateStatus {
  projectStatus: {
    status: string;
    conditions?: { status: string; metricKey: string; comparator: string; errorThreshold?: string; actualValue?: string }[];
  };
}

type Facets = { property: string; values: { val: string; count: number }[] }[];

interface Analysis {
  key: string;
  date: string;
  events?: { category: string; name: string; description?: string }[];
}

/** Metrics compared between the latest and the previous analysis. */
const DELTA_METRICS = ['violations', 'bugs', 'vulnerabilities', 'code_smells', 'security_hotspots', 'coverage', 'duplicated_lines_density', 'ncloc', 'sqale_index'];
/** Metrics where an increase is good news; for every other one an increase is a regression. */
const HIGHER_IS_BETTER = new Set(['coverage']);

function formatChange(metric: string, from: string, to: string) {
  const a = Number(from);
  const b = Number(to);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return undefined;
  const diff = Math.round((b - a) * 10) / 10;
  const better = HIGHER_IS_BETTER.has(metric) ? diff > 0 : diff < 0;
  return { from, to, change: `${diff > 0 ? '+' : ''}${diff}`, trend: metric === 'ncloc' ? 'neutral' : better ? 'better' : 'worse' };
}

/**
 * What changed between the latest and the previous analysis, from SonarQube's own history:
 * metric deltas and the latest analysis's events (quality gate changes, versions, profiles).
 */
async function changesSinceLastAnalysis(ctx: ToolContext, key: string, bp: object, analyses: Analysis[]) {
  const [latest, previous] = analyses;
  if (!latest) return null;
  const events = (latest.events ?? []).map((e) => `${e.category}: ${e.name}${e.description ? ` (${e.description})` : ''}`);
  if (!previous) return { previousAnalysis: null, note: 'This is the first analysis.', ...(events.length ? { events } : {}) };
  const history = await ctx.client.get<{ measures: { metric: string; history: { date: string; value?: string }[] }[] }>('/api/measures/search_history', {
    component: key,
    ...bp,
    metrics: DELTA_METRICS,
    from: previous.date,
    ps: 100,
  });
  const metrics: Record<string, unknown> = {};
  for (const m of history.measures) {
    const before = m.history.find((h) => h.date === previous.date)?.value;
    const after = m.history.find((h) => h.date === latest.date)?.value;
    if (before === undefined || after === undefined) continue;
    const c = formatChange(m.metric, before, after);
    if (c) metrics[m.metric] = c;
  }
  return {
    previousAnalysis: previous.date,
    ...(Object.keys(metrics).length ? { metrics } : { note: 'No metric changed.' }),
    ...(events.length ? { events } : {}),
  };
}

export const projectHealth = defineTool({
  name: 'sonar_project_health',
  title: 'Project health',
  toolset: 'projects',
  description:
    'One-call overview of a project: quality gate status with failing conditions, key metrics (overall and new code), open issue counts by software quality and severity, hotspots to review, and what changed since the previous analysis (metric deltas marked better/worse, quality gate events). Start here before drilling down.',
  annotations: READ_ONLY,
  input: { projectKey, branch, pullRequest },
  async handler(args, ctx) {
    const key = resolveProject(args.projectKey, ctx);
    const bp = branchParams(args);
    const warnings: string[] = [];

    const [qg, measures, issues, hotspots, analyses] = await Promise.allSettled([
      ctx.client.get<QualityGateStatus>('/api/qualitygates/project_status', { projectKey: key, ...bp }),
      healthMeasures(ctx, key, bp),
      ctx.client.get<{ total: number; facets: Facets }>('/api/issues/search', {
        componentKeys: key,
        ...bp,
        issueStatuses: ['OPEN', 'CONFIRMED'],
        facets: ['impactSoftwareQualities', 'impactSeverities'],
        ps: 1,
      }),
      ctx.client.get<{ paging: { total: number } }>('/api/hotspots/search', { project: key, ...bp, status: 'TO_REVIEW', ps: 1 }),
      ctx.client.get<{ analyses: Analysis[] }>('/api/project_analyses/search', { project: key, ...bp, ps: 2 }),
    ]);

    // A missing project fails every call; surface that as an error instead of an empty report.
    if (qg.status === 'rejected' && qg.reason instanceof SonarApiError && qg.reason.status === 404) throw qg.reason;

    const gate = settledValue(qg, 'quality gate', warnings)?.projectStatus;
    const recent = settledValue(analyses, 'analyses', warnings)?.analyses ?? [];
    const changes = await changesSinceLastAnalysis(ctx, key, bp, recent).catch((err: unknown) => {
      warnings.push(`changes since last analysis: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    const issueData = settledValue(issues, 'issues', warnings);
    return {
      projectKey: key,
      ...bp,
      qualityGate: gate
        ? {
            status: gate.status,
            failingConditions: (gate.conditions ?? [])
              .filter((c) => c.status !== 'OK')
              .map((c) => ({ metric: c.metricKey, actual: c.actualValue, comparator: c.comparator, threshold: c.errorThreshold, status: c.status })),
          }
        : null,
      metrics: settledValue(measures, 'measures', warnings) ?? null,
      openIssues: issueData
        ? {
            total: issueData.total,
            bySoftwareQuality: facetCounts(issueData.facets, 'impactSoftwareQualities') ?? {},
            bySeverity: facetCounts(issueData.facets, 'impactSeverities') ?? {},
          }
        : null,
      hotspotsToReview: settledValue(hotspots, 'hotspots', warnings)?.paging.total ?? null,
      lastAnalysis: recent[0]?.date ?? null,
      sinceLastAnalysis: changes,
      dashboard: ctx.client.link('/dashboard', { id: key, ...bp }),
      ...(warnings.length ? { warnings } : {}),
    };
  },
});

interface Branches {
  branches: { name: string; isMain: boolean; type?: string; analysisDate?: string; status?: { qualityGateStatus?: string } }[];
}
interface PullRequests {
  pullRequests: { key: string; title: string; branch: string; base?: string; analysisDate?: string; status?: { qualityGateStatus?: string }; url?: string }[];
}

export const listBranches = defineTool({
  name: 'sonar_list_branches',
  title: 'List branches and pull requests',
  toolset: 'projects',
  description:
    'List analyzed branches and pull requests of a project with their quality gate status. Community Build only analyzes the main branch.',
  annotations: READ_ONLY,
  input: { projectKey },
  async handler(args, ctx) {
    const key = resolveProject(args.projectKey, ctx);
    const warnings: string[] = [];
    const [b, prs] = await Promise.allSettled([
      ctx.client.get<Branches>('/api/project_branches/list', { project: key }),
      ctx.client.get<PullRequests>('/api/project_pull_requests/list', { project: key }),
    ]);
    if (b.status === 'rejected') throw b.reason;
    let pullRequests: PullRequests['pullRequests'] = [];
    if (prs.status === 'fulfilled') pullRequests = prs.value.pullRequests;
    else if (!(prs.reason instanceof SonarApiError && [400, 404].includes(prs.reason.status))) settledValue(prs, 'pull requests', warnings);
    return {
      projectKey: key,
      branches: b.value.branches.map((x) => ({
        name: x.name,
        isMain: x.isMain,
        qualityGate: x.status?.qualityGateStatus ?? null,
        analysisDate: x.analysisDate ?? null,
      })),
      pullRequests: pullRequests.map((x) => ({
        key: x.key,
        title: x.title,
        branch: x.branch,
        base: x.base,
        qualityGate: x.status?.qualityGateStatus ?? null,
        analysisDate: x.analysisDate ?? null,
      })),
      ...(warnings.length ? { warnings } : {}),
    };
  },
});

export const projectTools = [listProjects, projectHealth, listBranches];
