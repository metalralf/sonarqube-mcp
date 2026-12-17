import * as z from 'zod';
import {
  READ_ONLY,
  branch,
  branchParams,
  componentKey,
  cursor,
  decodeCursor,
  defineTool,
  filePath,
  pageInfo,
  pageSize,
  projectKey,
  pullRequest,
  resolveProject,
  list,
} from './common.ts';
import { fetchMeasures } from './projects.ts';

const metricKey = z.string().regex(/^[a-z0-9_]+$/, 'metric keys are lowercase, e.g. "coverage"');

const COMMON_METRICS =
  'Common keys: coverage, line_coverage, branch_coverage, uncovered_lines, duplicated_lines_density, ncloc, complexity, cognitive_complexity, violations, bugs, vulnerabilities, code_smells, sqale_index (tech debt, minutes), reliability_rating, security_rating, sqale_rating; prefix new_ for new code (new_coverage, new_violations).';

export const getMeasures = defineTool({
  name: 'sonar_get_measures',
  title: 'Get measures',
  toolset: 'measures',
  description: `Get metric values for a project or a single file. ${COMMON_METRICS}`,
  annotations: READ_ONLY,
  input: {
    projectKey,
    file: z.string().optional().describe('File path or component key. Omit for the whole project.'),
    metrics: list(metricKey, { min: 1, max: 75 }).default(['ncloc', 'coverage', 'duplicated_lines_density', 'violations', 'cognitive_complexity']),
    branch,
    pullRequest,
  },
  async handler(args, ctx) {
    const component = args.file ? componentKey(args.file, args.projectKey, ctx) : resolveProject(args.projectKey, ctx);
    const values = await fetchMeasures(ctx, component, args.metrics, branchParams(args));
    return { component: args.file ? filePath(component) : component, measures: values };
  },
});

/** Metrics where a lower value is worse; every other supported metric is worse when higher. */
const LOWER_IS_WORSE = new Set(['coverage', 'line_coverage', 'branch_coverage', 'new_coverage', 'tests', 'test_success_density']);

interface ComponentTree {
  paging: { pageIndex: number; pageSize: number; total: number };
  components: { key: string; path?: string; measures: { metric: string; value?: string; period?: { value?: string } }[] }[];
}

export const findFiles = defineTool({
  name: 'sonar_find_files',
  title: 'Find worst files by metric',
  toolset: 'measures',
  description: `Rank a project's files by a metric, worst first, to decide what to fix: lowest coverage, most duplication, highest cognitive complexity, most issues, most uncovered lines, and so on. ${COMMON_METRICS}`,
  annotations: READ_ONLY,
  input: {
    projectKey,
    metric: metricKey.default('uncovered_lines').describe('Metric to rank by (default uncovered_lines).'),
    extraMetrics: list(metricKey, { max: 10 }).optional().describe('Additional metrics to return per file.'),
    order: z.enum(['worst', 'best']).default('worst'),
    branch,
    pullRequest,
    cursor,
    pageSize: pageSize(20),
  },
  async handler(args, ctx) {
    const project = resolveProject(args.projectKey, ctx);
    const p = decodeCursor(args.cursor);
    const worstAscending = LOWER_IS_WORSE.has(args.metric);
    const asc = args.order === 'worst' ? worstAscending : !worstAscending;
    const metrics = [...new Set([args.metric, ...(args.extraMetrics ?? [])])];
    const res = await ctx.client.get<ComponentTree>('/api/measures/component_tree', {
      component: project,
      ...branchParams(args),
      qualifiers: 'FIL',
      strategy: 'leaves',
      metricKeys: metrics,
      // new_* metrics only have a value for the new code period, so they sort on that period.
      ...(args.metric.startsWith('new_') ? { s: 'metricPeriod', metricPeriodSort: 1 } : { s: 'metric' }),
      metricSort: args.metric,
      metricSortFilter: 'withMeasuresOnly',
      asc,
      p,
      ps: args.pageSize,
    });
    return {
      metric: args.metric,
      order: args.order,
      ...pageInfo(res.paging, p, args.pageSize),
      files: res.components.map((c) => ({
        file: c.path ?? filePath(c.key),
        ...Object.fromEntries(c.measures.map((m) => [m.metric, m.value ?? m.period?.value ?? null])),
      })),
    };
  },
});

interface History {
  measures: { metric: string; history: { date: string; value?: string }[] }[];
}

export const metricsHistory = defineTool({
  name: 'sonar_metrics_history',
  title: 'Metric history',
  toolset: 'measures',
  description: 'Get how metrics changed across past analyses (e.g. coverage trend over the last 30 days). Returns one [date, value] pair per analysis.',
  annotations: READ_ONLY,
  input: {
    projectKey,
    metrics: list(metricKey, { min: 1, max: 15 }).default(['coverage', 'violations']),
    days: z.number().int().min(1).max(3650).default(30).describe('How far back to look.'),
    branch,
    pullRequest,
  },
  async handler(args, ctx) {
    const project = resolveProject(args.projectKey, ctx);
    const from = new Date(Date.now() - args.days * 86_400_000).toISOString().slice(0, 10);
    const res = await ctx.client.get<History>('/api/measures/search_history', {
      component: project,
      ...branchParams(args),
      metrics: args.metrics,
      from,
      ps: 1000,
    });
    return {
      projectKey: project,
      from,
      history: Object.fromEntries(
        res.measures.map((m) => [m.metric, m.history.filter((h) => h.value !== undefined).map((h) => [h.date.slice(0, 10), h.value])]),
      ),
    };
  },
});

export const measureTools = [getMeasures, findFiles, metricsHistory];
