import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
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
import { projectTools } from './tools/projects.ts';
import { ruleTools } from './tools/rules.ts';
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

export function createServer(config: Config, deps: ServerDeps = {}): McpServer {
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
  const ctx: ToolContext = { client, config, logger, exec: deps.exec ?? execProcess };

  const server = new McpServer({ name: 'sonarqube-mcp', title: 'SonarQube', version: VERSION }, { instructions: INSTRUCTIONS });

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
  return server;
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
