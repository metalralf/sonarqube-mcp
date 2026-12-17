import { readFileSync } from 'node:fs';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { RootsListChangedNotificationSchema, type CallToolResult, type ServerNotification, type ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { fileURLToPath } from 'node:url';
import { detectFromDirs } from './project.ts';
import * as z from 'zod';
import { execProcess, type ExecFn } from './analysis/scanner.ts';
import type { Config } from './config.ts';
import type { Logger } from './logger.ts';
import { connectServer } from './normalize.ts';
import { silentLogger } from './logger.ts';
import { SonarApiError, SonarClient } from './sonar/client.ts';
import { analysisTools } from './tools/analysis.ts';
import { codeTools } from './tools/code.ts';
import { UserError, type CallExtra, type ToolContext, type ToolDefinition } from './tools/common.ts';
import { hotspotTools } from './tools/hotspots.ts';
import { issueTools } from './tools/issues.ts';
import { measureTools } from './tools/measures.ts';
import { projectHealth, projectTools } from './tools/projects.ts';
import { getRule, ruleTools } from './tools/rules.ts';
import { systemTools } from './tools/system.ts';

export const VERSION: string = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export const ALL_TOOLS: readonly ToolDefinition<any>[] = [
  ...systemTools,
  ...projectTools,
  ...issueTools,
  ...hotspotTools,
  ...ruleTools,
  ...codeTools,
  ...measureTools,
  ...analysisTools,
];

/**
 * Tools to register. Write tools that change SonarQube need SONARQUBE_ENABLE_WRITES=true (agents
 * try to call tools they can see, so disabled tools are not registered at all). The analysis
 * toolset is already an explicit opt-in. SONARQUBE_READ_ONLY=true hides every write tool.
 */
export function enabledTools(config: Pick<Config, 'toolsets' | 'readOnly' | 'enableWrites'>): ToolDefinition<any>[] {
  return ALL_TOOLS.filter((t) => {
    if (!config.toolsets.has(t.toolset)) return false;
    if (!t.write) return true;
    if (config.readOnly) return false;
    return t.toolset === 'analysis' || config.enableWrites;
  });
}

const INSTRUCTIONS = `Tools for SonarQube code quality and security data.
Typical flow: sonar_project_health (quality gate, metrics, issue counts) → sonar_search_issues or sonar_find_files to locate problems → sonar_get_rule for why/how to fix → sonar_get_source to read the code.
Security hotspots need human review: sonar_search_hotspots → sonar_get_hotspot → sonar_review_hotspot.
List tools return a nextCursor when more results exist. If calls fail, run sonar_server_info.`;

export interface ServerDeps {
  logger?: Logger;
  fetch?: typeof fetch;
  exec?: ExecFn;
}

function errorResult(err: unknown): CallToolResult {
  let text: string;
  if (err instanceof SonarApiError) text = err.hint ? `${err.message}\nHint: ${err.hint}` : err.message;
  else if (err instanceof UserError) text = err.message;
  else text = `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
  return { isError: true, content: [{ type: 'text', text }] };
}

/** Create a server and connect it to a transport, repairing loosely-typed tool arguments on the way in. */
export async function startServer(config: Config, transport: Transport, deps: ServerDeps = {}): Promise<McpServer> {
  const server = createServer(config, deps);
  await connectServer(server, transport, enabledTools(config));
  return server;
}

/** The shared context every tool handler gets: SonarQube client, config, logger, process runner. */
export function createContext(config: Config, deps: ServerDeps = {}): ToolContext {
  const logger = deps.logger ?? silentLogger;
  const client = new SonarClient({
    url: config.url,
    token: config.token,
    authScheme: config.authScheme,
    organization: config.organization,
    timeoutMs: config.timeoutMs,
    fetch: deps.fetch,
    logger,
    userAgent: `sonarqube-mcp/${VERSION}`,
  });
  return { client, config, logger, exec: deps.exec ?? execProcess };
}

export function createServer(config: Config, deps: ServerDeps = {}): McpServer {
  const ctx = createContext(config, deps);
  const logger = ctx.logger;
  const server = new McpServer({ name: 'sonarqube-mcp', title: 'SonarQube', version: VERSION }, { instructions: INSTRUCTIONS });
  const ensureProject = projectDetector(server, ctx);

  for (const tool of enabledTools(config)) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        annotations: { title: tool.title, ...tool.annotations },
      },
      async (args: Record<string, unknown>, sdkExtra: RequestHandlerExtra<ServerRequest, ServerNotification>): Promise<CallToolResult> => {
        const started = Date.now();
        const progressToken = sdkExtra._meta?.progressToken;
        const extra: CallExtra = {
          signal: sdkExtra.signal,
          progress: async (progress, message, total) => {
            if (progressToken === undefined) return;
            await sdkExtra
              .sendNotification({ method: 'notifications/progress', params: { progressToken, progress, ...(total ? { total } : {}), ...(message ? { message } : {}) } })
              .catch(() => undefined);
          },
        };
        try {
          await ensureProject();
          const data = await tool.handler(args as never, ctx, extra);
          logger.debug(`${tool.name} ok in ${Date.now() - started} ms`);
          // Serialize once so the text and structured forms are identical and free of undefined fields.
          const text = JSON.stringify(data);
          return { content: [{ type: 'text', text }], structuredContent: JSON.parse(text) as Record<string, unknown> };
        } catch (err) {
          logger.warn(`${tool.name} failed: ${err instanceof Error ? err.message : String(err)}`);
          return errorResult(err);
        }
      },
    );
  }

  registerPrompts(server, config);
  registerResources(server, ctx, ensureProject);
  return server;
}

/**
 * Finds the current project when none is configured: in the client's workspace folders (MCP roots)
 * if it shares them, otherwise in SONARQUBE_PROJECT_DIR / the working directory. The result is
 * cached until the client reports that its roots changed. Off in HTTP mode, where the server's
 * disk is not the user's (clients send X-Sonarqube-Project instead).
 */
function projectDetector(server: McpServer, ctx: ToolContext): () => Promise<void> {
  const { config } = ctx;
  if (config.defaultProject || config.transport === 'http') return async () => {};
  server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    ctx.detection = undefined;
  });
  return async () => {
    if (ctx.detection) return;
    const dirs: string[] = [];
    if (server.server.getClientCapabilities()?.roots) {
      try {
        const { roots } = await server.server.listRoots(undefined, { timeout: 5000 });
        for (const r of roots) if (r.uri.startsWith('file:')) dirs.push(fileURLToPath(r.uri));
      } catch (err) {
        ctx.logger.debug(`roots/list failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!dirs.length) dirs.push(config.projectDir);
    ctx.detection = detectFromDirs(dirs);
    const d = ctx.detection;
    ctx.logger.info('project' in d ? `project ${d.project.key} from ${d.project.source}` : 'ambiguous' in d ? 'several projects open; tools need projectKey' : `no project found in ${d.searched.join(', ')}`);
  };
}

const NO_CALL_EXTRA: CallExtra = { signal: new AbortController().signal, progress: async () => {} };

/**
 * Read-only views as MCP resources, so clients that browse resources (resource pickers, mcpfs
 * mounts) can attach a rule explanation or a project's health without a tool call.
 */
function registerResources(server: McpServer, ctx: ToolContext, ensureProject: () => Promise<void>) {
  const { config } = ctx;
  const asText = async (uri: URL, run: () => Promise<Record<string, unknown>>, render: (d: Record<string, unknown>) => string, mimeType: string) => {
    try {
      return { contents: [{ uri: uri.href, mimeType, text: render(await run()) }] };
    } catch (err) {
      const r = errorResult(err);
      throw new Error((r.content[0] as { text: string }).text);
    }
  };

  if (config.toolsets.has('rules')) {
    server.registerResource(
      'rule',
      new ResourceTemplate('sonarqube://rules/{ruleKey}', { list: undefined }),
      { title: 'SonarQube rule', description: 'Why a rule matters and how to fix it, e.g. sonarqube://rules/typescript:S1854', mimeType: 'text/markdown' },
      (uri, vars) =>
        asText(
          uri,
          () => getRule.handler({ ruleKey: decodeURIComponent(String(vars.ruleKey)) }, ctx, NO_CALL_EXTRA),
          (r) => `# ${r.name} (${r.key})\n\n${[r.language, ...((r.impacts as string[] | undefined) ?? [])].filter(Boolean).join(' · ')}\n\n${r.description}\n`,
          'text/markdown',
        ),
    );
  }

  if (config.toolsets.has('projects')) {
    const readHealth = (uri: URL, projectKey: string) =>
      asText(uri, () => projectHealth.handler({ projectKey }, ctx, NO_CALL_EXTRA), (d) => JSON.stringify(d, null, 2), 'application/json');
    server.registerResource(
      'project-health',
      new ResourceTemplate('sonarqube://projects/{projectKey}/health', {
        // Listing the default project makes the resource discoverable without knowing a key.
        list: async () => {
          await ensureProject();
          const d = ctx.detection;
          const key = config.defaultProject ?? (d && 'project' in d ? d.project.key : undefined);
          return {
            resources: key ? [{ uri: `sonarqube://projects/${encodeURIComponent(key)}/health`, name: `${key} health`, mimeType: 'application/json' }] : [],
          };
        },
      }),
      { title: 'Project health', description: 'Quality gate, metrics, open issues and changes since the previous analysis', mimeType: 'application/json' },
      (uri, vars) => readHealth(uri, decodeURIComponent(String(vars.projectKey))),
    );
  }
}

function registerPrompts(server: McpServer, config: Config) {
  const project = z.string().optional().describe('Project key (defaults to SONARQUBE_PROJECT)');
  const target = (p?: string) => (p ? `project "${p}"` : config.defaultProject ? `project "${config.defaultProject}"` : 'the project');
  const user = (text: string) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] });

  if (config.toolsets.has('projects') && config.toolsets.has('issues')) {
    server.registerPrompt(
      'fix-quality-gate',
      { title: 'Fix a failing quality gate', description: 'Find out why the quality gate fails and fix the code until it passes.', argsSchema: { projectKey: project } },
      ({ projectKey }) =>
        user(
          `Get ${target(projectKey)} to pass its SonarQube quality gate.\n` +
            '1. Call sonar_project_health and list the failing conditions.\n' +
            '2. For each condition, find the cause: new issues (sonar_search_issues with newCodeOnly=true), coverage (sonar_find_files metric=uncovered_lines) or duplication (sonar_find_files metric=duplicated_lines_density).\n' +
            '3. Fix the code, starting with the highest-severity issues. Read each rule with sonar_get_rule before changing code.\n' +
            '4. Summarise what you changed and which conditions it should fix.',
        ),
    );
    server.registerPrompt(
      'fix-file-issues',
      {
        title: 'Fix the issues in a file',
        description: 'Fix SonarQube issues in one file, explaining each fix.',
        argsSchema: { file: z.string().describe('File path relative to the project root'), projectKey: project },
      },
      ({ file, projectKey }) =>
        user(
          `Fix the open SonarQube issues in ${file} (${target(projectKey)}).\n` +
            'Call sonar_search_issues with files=[the file], then sonar_get_rule for each distinct rule. Fix the issues in the local source, one rule at a time. If an issue is a false positive, say so and explain why instead of changing the code.',
        ),
    );
  }
  if (config.toolsets.has('issues')) {
    server.registerPrompt(
      'review-pull-request',
      {
        title: 'Review a pull request with SonarQube',
        description: "Review a pull request using SonarQube's findings for it, placed on the changed lines.",
        argsSchema: { pullRequest: z.string().describe('Pull request ID as SonarQube knows it'), projectKey: project },
      },
      ({ pullRequest, projectKey }) =>
        user(
          `Review pull request ${pullRequest} of ${target(projectKey)} using SonarQube.\n` +
            `1. Call sonar_project_health with pullRequest="${pullRequest}" for the quality gate and failing conditions.\n` +
            `2. Call sonar_search_issues with pullRequest="${pullRequest}" and includeSummary=true; for security issues with data flow, call sonar_get_issue.\n` +
            '3. Read the diff locally (git diff against the base branch) and place each finding on its changed line. Read the rule with sonar_get_rule before judging it.\n' +
            '4. Report as a review: blocking findings first (quality gate conditions, BLOCKER/HIGH), then the rest grouped by file, each with a concrete fix. Note findings that look like false positives and why.\n' +
            'Do not change issue statuses; this is a review.',
        ),
    );
  }
  if (config.toolsets.has('hotspots')) {
    server.registerPrompt(
      'security-review',
      { title: 'Review security hotspots', description: 'Walk through the hotspots to review and assess each one.', argsSchema: { projectKey: project } },
      ({ projectKey }) =>
        user(
          `Review the security hotspots of ${target(projectKey)}.\n` +
            'Call sonar_search_hotspots, then for each: sonar_get_hotspot, sonar_get_rule for the risk and fix guidance, and sonar_get_source around the line. ' +
            'Classify each as SAFE, needing a FIX, or ACKNOWLEDGED risk, with reasoning. Do not change a hotspot status until I confirm.',
        ),
    );
  }
}
