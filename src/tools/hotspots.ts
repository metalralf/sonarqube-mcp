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
  file,
  filePath,
  pageInfo,
  pageSize,
  projectKey,
  pullRequest,
  resolveProject,
  list,
} from './common.ts';

interface ApiHotspot {
  key: string;
  component: string;
  line?: number;
  message: string;
  status: string;
  resolution?: string;
  vulnerabilityProbability?: string;
  securityCategory?: string;
  ruleKey?: string;
  creationDate?: string;
}

export const searchHotspots = defineTool({
  name: 'sonar_search_hotspots',
  title: 'Search security hotspots',
  toolset: 'hotspots',
  description:
    'Search security hotspots: security-sensitive code that a human must review. Defaults to TO_REVIEW. Needs a user token (squ_...); analysis tokens get 403.',
  annotations: READ_ONLY,
  input: {
    projectKey,
    branch,
    pullRequest,
    status: z.enum(['TO_REVIEW', 'REVIEWED']).default('TO_REVIEW'),
    resolution: z.enum(['FIXED', 'SAFE', 'ACKNOWLEDGED']).optional().describe('Only with status REVIEWED.'),
    files: list(file, { max: 50 }).optional(),
    newCodeOnly: z.boolean().optional(),
    cursor,
    pageSize: pageSize(25),
  },
  async handler(args, ctx) {
    const project = resolveProject(args.projectKey, ctx);
    if (args.resolution && args.status !== 'REVIEWED') throw new UserError('resolution requires status REVIEWED.');
    const p = decodeCursor(args.cursor);
    const res = await ctx.client.get<{ paging: { total: number }; hotspots: ApiHotspot[] }>('/api/hotspots/search', {
      project,
      ...branchParams(args),
      status: args.status,
      resolution: args.resolution,
      files: args.files?.map((f) => filePath(componentKey(f, project, ctx))) as string[] | undefined,
      inNewCodePeriod: args.newCodeOnly || undefined,
      p,
      ps: args.pageSize,
    });
    return {
      ...pageInfo(res.paging, p, args.pageSize),
      hotspots: res.hotspots.map((h) => ({
        key: h.key,
        file: filePath(h.component),
        line: h.line,
        message: h.message,
        probability: h.vulnerabilityProbability,
        category: h.securityCategory,
        rule: h.ruleKey,
        status: h.status,
        ...(h.resolution ? { resolution: h.resolution } : {}),
      })),
    };
  },
});

interface HotspotShow {
  key: string;
  message: string;
  line?: number;
  status: string;
  resolution?: string;
  component: { key: string; path?: string };
  rule: { key: string; name: string; securityCategory?: string; vulnerabilityProbability?: string };
  comment?: { login?: string; markdown?: string; htmlText?: string; createdAt?: string }[];
  flows?: { locations: { component: string; textRange?: { startLine: number }; msg?: string }[] }[];
  canChangeStatus?: boolean;
}

export const getHotspot = defineTool({
  name: 'sonar_get_hotspot',
  title: 'Get hotspot details',
  toolset: 'hotspots',
  description:
    'Get one security hotspot: location, rule, data-flow locations and review comments. For the risk explanation and fix guidance, call sonar_get_rule with the returned rule key.',
  annotations: READ_ONLY,
  input: { hotspotKey: z.string().min(1) },
  async handler({ hotspotKey }, ctx) {
    const h = await ctx.client.get<HotspotShow>('/api/hotspots/show', { hotspot: hotspotKey });
    return {
      key: h.key,
      file: h.component.path ?? filePath(h.component.key),
      line: h.line,
      message: h.message,
      status: h.status,
      resolution: h.resolution ?? null,
      rule: { key: h.rule.key, name: h.rule.name, category: h.rule.securityCategory, probability: h.rule.vulnerabilityProbability },
      flows: (h.flows ?? [])
        .map((f) => f.locations.map((l) => ({ file: filePath(l.component), line: l.textRange?.startLine, message: l.msg })))
        .filter((f) => f.length),
      comments: (h.comment ?? []).map((c) => ({ by: c.login, at: c.createdAt, text: c.markdown ?? c.htmlText })),
      canChangeStatus: h.canChangeStatus,
    };
  },
});

export const reviewHotspot = defineTool({
  name: 'sonar_review_hotspot',
  title: 'Review a hotspot',
  toolset: 'hotspots',
  write: true,
  description:
    'Record a review decision on a security hotspot: REVIEWED with FIXED, SAFE or ACKNOWLEDGED, or back to TO_REVIEW. Add a comment explaining the decision. Requires the Administer Security Hotspots permission.',
  annotations: { ...WRITE, idempotentHint: true },
  input: {
    hotspotKey: z.string().min(1),
    status: z.enum(['TO_REVIEW', 'REVIEWED']),
    resolution: z.enum(['FIXED', 'SAFE', 'ACKNOWLEDGED']).optional().describe('Required when status is REVIEWED.'),
    comment: z.string().min(1).max(4000).optional(),
  },
  async handler({ hotspotKey, status, resolution, comment }, ctx) {
    if (status === 'REVIEWED' && !resolution) throw new UserError('resolution is required when status is REVIEWED.');
    if (status === 'TO_REVIEW' && resolution) throw new UserError('resolution must be omitted when status is TO_REVIEW.');
    await ctx.client.post('/api/hotspots/change_status', { hotspot: hotspotKey, status, resolution, comment });
    return { hotspotKey, status, resolution: resolution ?? null, commented: Boolean(comment) };
  },
});

export const hotspotTools = [searchHotspots, getHotspot, reviewHotspot];
