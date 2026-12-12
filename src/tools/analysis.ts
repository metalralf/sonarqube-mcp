import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod';
import { DEFAULT_EXCLUSIONS, dockerHostUrl, readReportTask, resolveProjectDir, scannerProperties, tail } from '../analysis/scanner.ts';
import { UserError, WRITE, defineTool, type ToolContext } from './common.ts';

interface CeTask {
  task: { status: 'PENDING' | 'IN_PROGRESS' | 'SUCCESS' | 'FAILED' | 'CANCELED'; analysisId?: string; errorMessage?: string };
}

async function pickScanner(ctx: ToolContext, dir: string): Promise<'docker' | 'local'> {
  const pref = ctx.config.analysis.scanner;
  if (pref !== 'auto') return pref;
  const docker = await ctx.exec('docker', ['version', '--format', '{{.Server.Version}}'], { cwd: dir, env: process.env, timeoutMs: 10_000 });
  return docker.code === 0 ? 'docker' : 'local';
}

async function waitForTask(ctx: ToolContext, id: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { task } = await ctx.client.get<CeTask>('/api/ce/task', { id });
    if (task.status !== 'PENDING' && task.status !== 'IN_PROGRESS') return task;
    if (Date.now() > deadline) return { ...task, status: 'TIMEOUT' as const };
    await new Promise((r) => setTimeout(r, 2000));
  }
}

export const runAnalysis = defineTool({
  name: 'sonar_run_analysis',
  title: 'Run a SonarQube analysis',
  toolset: 'analysis',
  write: true,
  description:
    'Analyze a local project directory with SonarScanner (Docker image or a local sonar-scanner on PATH), wait for SonarQube to process the report, and return the quality gate result. Uses sonar-project.properties when present. Build compiled languages (Java, C#, C++) and generate coverage reports first. Only directories under SONARQUBE_ANALYSIS_ROOTS are allowed.',
  annotations: { ...WRITE, idempotentHint: true },
  input: {
    projectDir: z.string().min(1).describe('Project directory: absolute, or relative to the first analysis root.'),
    projectKey: z.string().min(1).optional().describe('Defaults to sonar-project.properties, then SONARQUBE_PROJECT.'),
    sources: z.string().optional().describe('Comma-separated source directories (default from sonar-project.properties, else ".").'),
    tests: z.string().optional().describe('Comma-separated test directories.'),
    exclusions: z.array(z.string()).optional().describe('Glob patterns to exclude. Defaults exclude node_modules, dist, build, target, vendor, coverage.'),
    properties: z
      .record(z.string(), z.string())
      .optional()
      .describe('Extra sonar.* analysis properties, e.g. {"sonar.javascript.lcov.reportPaths": "coverage/lcov.info"}. Credentials and host cannot be set.'),
    wait: z.boolean().default(true).describe('Wait for server-side processing and return the quality gate (up to 5 minutes).'),
  },
  async handler(args, ctx) {
    if (!ctx.client.hasToken) throw new UserError('SONARQUBE_TOKEN is required to run an analysis.');
    const dir = resolveProjectDir(args.projectDir, ctx.config.analysis.roots);
    const hasProps = existsSync(join(dir, 'sonar-project.properties'));
    const projectKey = args.projectKey ?? (hasProps ? undefined : ctx.config.defaultProject);
    if (!projectKey && !hasProps) throw new UserError('projectKey is required: pass it, add sonar-project.properties, or set SONARQUBE_PROJECT.');

    const sources = args.sources ?? (hasProps ? undefined : '.');
    const props: Record<string, string> = {
      ...(projectKey ? { 'sonar.projectKey': projectKey } : {}),
      ...(sources ? { 'sonar.sources': sources } : {}),
      ...(args.tests ? { 'sonar.tests': args.tests } : {}),
      ...(args.exclusions || !hasProps ? { 'sonar.exclusions': (args.exclusions ?? DEFAULT_EXCLUSIONS).join(',') } : {}),
      ...(ctx.config.organization ? { 'sonar.organization': ctx.config.organization } : {}),
      ...args.properties,
    };
    const scannerArgs = scannerProperties(props);

    const scanner = await pickScanner(ctx, dir);
    const env = { ...process.env, SONAR_TOKEN: ctx.config.token, SONAR_HOST_URL: ctx.client.baseUrl };
    const started = Date.now();
    let result;
    if (scanner === 'docker') {
      const { url, extraArgs } = dockerHostUrl(ctx.client.baseUrl);
      env.SONAR_HOST_URL = url;
      // The token is passed by name (-e SONAR_TOKEN) so it never appears on a command line.
      result = await ctx.exec(
        'docker',
        [
          'run', '--rm', ...extraArgs,
          // Run as the host user so the scanner can write to the mounted project and files stay owned by them.
          ...(process.getuid && process.getgid ? ['--user', `${process.getuid()}:${process.getgid()}`, '-e', 'SONAR_USER_HOME=/tmp/.sonar'] : []),
          '-e', 'SONAR_TOKEN', '-e', 'SONAR_HOST_URL',
          '-v', `${dir}:/usr/src`, '-w', '/usr/src',
          ctx.config.analysis.image,
          // The image's default working directory is outside the mount; keep report-task.txt where we can read it.
          '-Dsonar.working.directory=/usr/src/.scannerwork',
          ...scannerArgs,
        ],
        { cwd: dir, env, timeoutMs: ctx.config.analysis.timeoutMs },
      );
    } else {
      result = await ctx.exec(process.platform === 'win32' ? 'sonar-scanner.bat' : 'sonar-scanner', scannerArgs, {
        cwd: dir,
        env,
        timeoutMs: ctx.config.analysis.timeoutMs,
      });
    }
    const durationSec = Math.round((Date.now() - started) / 1000);

    if (result.code !== 0) {
      const output = tail(`${result.stdout}\n${result.stderr}`);
      const hint =
        result.code === 127
          ? scanner === 'docker'
            ? 'Docker is not available. Install Docker or set SONARQUBE_SCANNER=local with sonar-scanner on PATH.'
            : 'sonar-scanner was not found on PATH. Install it (e.g. npm i -g @sonar/scan) or set SONARQUBE_SCANNER=docker.'
          : result.timedOut
            ? `The scanner exceeded SONARQUBE_SCANNER_TIMEOUT_MS (${ctx.config.analysis.timeoutMs} ms).`
            : undefined;
      return { success: false, scanner, durationSec, exitCode: result.code, ...(hint ? { hint } : {}), output };
    }

    const report = readReportTask(dir);
    report.ceTaskId ??= /api\/ce\/task\?id=([\w-]+)/.exec(result.stdout)?.[1];
    if (!args.wait || !report.ceTaskId) {
      return { success: true, scanner, durationSec, ceTaskId: report.ceTaskId ?? null, dashboard: report.dashboardUrl ?? null };
    }
    const task = await waitForTask(ctx, report.ceTaskId, 300_000);
    let qualityGate: string | null = null;
    if (task.status === 'SUCCESS' && task.analysisId) {
      const qg = await ctx.client
        .get<{ projectStatus: { status: string } }>('/api/qualitygates/project_status', { analysisId: task.analysisId })
        .catch(() => undefined);
      qualityGate = qg?.projectStatus.status ?? null;
    }
    return {
      success: task.status === 'SUCCESS',
      scanner,
      durationSec,
      ceTaskId: report.ceTaskId,
      processing: task.status,
      ...(task.errorMessage ? { error: task.errorMessage } : {}),
      qualityGate,
      dashboard: report.dashboardUrl ?? null,
      next: task.status === 'SUCCESS' ? 'Call sonar_project_health or sonar_search_issues with newCodeOnly to see the results.' : undefined,
    };
  },
});

export const analysisTools = [runAnalysis];
