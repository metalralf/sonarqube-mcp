import * as z from 'zod';
import { READ_ONLY, UserError, branch, branchParams, codeLineToText, componentKey, defineTool, file, filePath, projectKey, pullRequest } from './common.ts';

interface SourceLine {
  line: number;
  code?: string;
  lineHits?: number;
  conditions?: number;
  coveredConditions?: number;
  scmAuthor?: string;
  scmDate?: string;
  scmRevision?: string;
  isNew?: boolean;
  duplicated?: boolean;
}

const MAX_LINES = 500;

export const getSource = defineTool({
  name: 'sonar_get_source',
  title: 'Read source with coverage',
  toolset: 'code',
  description: `Read source lines of a file as SonarQube analyzed it, with line numbers. Optionally mark coverage (uncovered / partially covered lines) and add git blame (author, date, revision). At most ${MAX_LINES} lines per call.`,
  annotations: READ_ONLY,
  input: {
    projectKey,
    file,
    branch,
    pullRequest,
    from: z.number().int().min(1).default(1),
    to: z.number().int().min(1).optional().describe(`Last line (default from + 199, at most from + ${MAX_LINES - 1}).`),
    coverage: z.boolean().default(false).describe('Report uncovered and partially covered lines.'),
    blame: z.boolean().default(false).describe('Add author, date and revision per line.'),
  },
  async handler(args, ctx) {
    const key = componentKey(args.file, args.projectKey, ctx);
    const to = Math.min(args.to ?? args.from + 199, args.from + MAX_LINES - 1);
    if (to < args.from) throw new UserError('to must be greater than or equal to from.');
    const res = await ctx.client.get<{ sources: SourceLine[] }>('/api/sources/lines', { key, ...branchParams(args), from: args.from, to });
    const lines = res.sources;
    const width = String(lines.at(-1)?.line ?? to).length;

    const uncovered: number[] = [];
    const partial: number[] = [];
    const text = lines
      .map((l) => {
        let mark = ' ';
        if (args.coverage) {
          if (l.lineHits === 0) {
            mark = '✗';
            uncovered.push(l.line);
          } else if (l.conditions && (l.coveredConditions ?? 0) < l.conditions) {
            mark = '◐';
            partial.push(l.line);
          } else if (l.lineHits !== undefined) {
            mark = '✓';
          }
        }
        const blame = args.blame && l.scmAuthor ? ` [${l.scmAuthor} ${l.scmDate?.slice(0, 10) ?? ''} ${l.scmRevision?.slice(0, 8) ?? ''}]` : '';
        return `${String(l.line).padStart(width)}${args.coverage ? ` ${mark}` : ''} | ${codeLineToText(l.code)}${blame}`;
      })
      .join('\n');

    return {
      file: filePath(key),
      from: lines[0]?.line ?? args.from,
      to: lines.at(-1)?.line ?? args.from,
      ...(lines.length === to - args.from + 1 ? { more: true } : {}),
      ...(args.coverage
        ? { legend: '✓ covered, ✗ not covered, ◐ partially covered conditions, blank = not coverable', uncoveredLines: uncovered, partiallyCoveredLines: partial }
        : {}),
      code: text,
    };
  },
});

interface Duplications {
  duplications: { blocks: { from: number; size: number; _ref: string }[] }[];
  files: Record<string, { key: string; name?: string; projectName?: string }>;
}

export const getDuplications = defineTool({
  name: 'sonar_get_duplications',
  title: 'Get duplicated blocks',
  toolset: 'code',
  description: 'List duplicated code blocks in a file and where each block is duplicated (same or other files). Use sonar_find_files with metric duplicated_lines_density to find the worst files first.',
  annotations: READ_ONLY,
  input: { projectKey, file, branch, pullRequest },
  async handler(args, ctx) {
    const key = componentKey(args.file, args.projectKey, ctx);
    const res = await ctx.client.get<Duplications>('/api/duplications/show', { key, ...branchParams(args) });
    return {
      file: filePath(key),
      duplications: res.duplications.map((d) =>
        d.blocks.map((b) => ({ file: filePath(res.files[b._ref]?.key) ?? b._ref, from: b.from, to: b.from + b.size - 1 })),
      ),
    };
  },
});

export const codeTools = [getSource, getDuplications];
