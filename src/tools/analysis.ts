import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod';
import { DEFAULT_EXCLUSIONS, dockerHostUrl, readReportTask, resolveProjectDir, scannerProperties, tail } from '../analysis/scanner.ts';
import { READ_ONLY, UserError, WRITE, defineTool, list, type CallExtra, type ToolContext } from './common.ts';

interface CeTask {
  task: { status: 'PENDING' | 'IN_PROGRESS' | 'SUCCESS' | 'FAILED' | 'CANCELED'; analysisId?: string; errorMessage?: string };
}

type Phase = 'scanning' | 'processing' | 'done';

/**
 * A running or finished analysis. Analyses outlive a single tool call: MCP clients time out
 * requests after about a minute, while a scan of a real project often takes longer.
 */
interface Job {
  id: string;
  dir: string;
  scanner: 'docker' | 'local' | undefined;
  phase: Phase;
  startedAt: number;
  ceTaskId?: string;
  result?: Record<string, unknown>;
  done: Promise<Record<string, unknown>>;
}

const jobs = new Map<string, Job>();
const MAX_FINISHED_JOBS = 20;

/** How long a call waits for the analysis before answering with a job ID (stays under common 60 s client timeouts). */
const DEFAULT_WAIT_SECONDS = 45;
const CE_TIMEOUT_MS = 30 * 60_000;

function forgetOldJobs() {
  const finished = [...jobs.values()].filter((j) => j.phase === 'done').sort((a, b) => a.startedAt - b.startedAt);
  for (const j of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_JOBS))) jobs.delete(j.id);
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

interface RunArgs {
  projectKey?: string | undefined;
  sources?: string | undefined;
  tests?: string | undefined;
  exclusions?: string[] | undefined;
  properties?: string[] | undefined;
}

function parseProperties(props: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of props ?? []) {
    const i = p.indexOf('=');
    if (i <= 0) throw new UserError(`Property "${p}" must look like key=value, e.g. sonar.javascript.lcov.reportPaths=coverage/lcov.info`);
    out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  }
  return out;
}

async function runJob(job: Job, args: RunArgs, ctx: ToolContext): Promise<Record<string, unknown>> {
  const dir = job.dir;
  const hasProps = existsSync(join(dir, 'sonar-project.properties'));
  const projectKey = args.projectKey ?? (hasProps ? undefined : ctx.config.defaultProject);
  const sources = args.sources ?? (hasProps ? undefined : '.');
  const props: Record<string, string> = {
    ...(projectKey ? { 'sonar.projectKey': projectKey } : {}),
    ...(sources ? { 'sonar.sources': sources } : {}),
    ...(args.tests ? { 'sonar.tests': args.tests } : {}),
    ...(args.exclusions || !hasProps ? { 'sonar.exclusions': (args.exclusions ?? DEFAULT_EXCLUSIONS).join(',') } : {}),
    ...(ctx.config.organization ? { 'sonar.organization': ctx.config.organization } : {}),
    ...parseProperties(args.properties),
  };
  const scannerArgs = scannerProperties(props);

  const scanner = await pickScanner(ctx, dir);
  job.scanner = scanner;
  const env = { ...process.env, SONAR_TOKEN: ctx.config.token, SONAR_HOST_URL: ctx.client.baseUrl };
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
  const scanSeconds = Math.round((Date.now() - job.startedAt) / 1000);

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
    return { success: false, scanner, scanSeconds, exitCode: result.code, ...(hint ? { hint } : {}), output };
  }

  const report = readReportTask(dir);
  report.ceTaskId ??= /api\/ce\/task\?id=([\w-]+)/.exec(result.stdout)?.[1];
  if (!report.ceTaskId) {
    return { success: true, scanner, scanSeconds, processing: 'UNKNOWN', dashboard: report.dashboardUrl ?? null, note: 'No background task ID found in the scanner output.' };
  }
  job.ceTaskId = report.ceTaskId;
  job.phase = 'processing';

  const task = await waitForTask(ctx, report.ceTaskId, CE_TIMEOUT_MS);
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
    scanSeconds,
    totalSeconds: Math.round((Date.now() - job.startedAt) / 1000),
    ceTaskId: report.ceTaskId,
    processing: task.status,
    ...(task.errorMessage ? { error: task.errorMessage } : {}),
    qualityGate,
    dashboard: report.dashboardUrl ?? null,
    ...(task.status === 'SUCCESS' ? { next: 'Call sonar_project_health, or sonar_search_issues with newCodeOnly=true, to see the results.' } : {}),
  };
}

function jobView(job: Job) {
  if (job.result) return { jobId: job.id, status: 'finished', ...job.result };
  return {
    jobId: job.id,
    status: 'running',
    phase: job.phase,
    scanner: job.scanner ?? null,
    elapsedSeconds: Math.round((Date.now() - job.startedAt) / 1000),
    ...(job.ceTaskId ? { ceTaskId: job.ceTaskId } : {}),
    next: `Still running. Call sonar_get_analysis_status with jobId "${job.id}" to wait for the result.`,
  };
}

/** Wait up to `seconds` for the job, sending progress notifications so clients that reset their timeout on progress keep waiting. */
async function waitFor(job: Job, seconds: number, extra: CallExtra) {
  if (job.result || seconds <= 0) return jobView(job);
  let tick = 0;
  const timer = setInterval(() => {
    tick++;
    void extra.progress(tick, `${job.phase === 'scanning' ? 'Scanning' : 'SonarQube is processing the report'} (${Math.round((Date.now() - job.startedAt) / 1000)} s)`);
  }, 5000);
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      job.done,
      new Promise((r) => {
        timeout = setTimeout(r, seconds * 1000);
      }),
      new Promise((r) => extra.signal.addEventListener('abort', r, { once: true })),
    ]);
  } finally {
    clearInterval(timer);
    clearTimeout(timeout);
  }
  return jobView(job);
}

const waitSeconds = z
  .number()
  .int()
  .min(0)
  .max(55)
  .default(DEFAULT_WAIT_SECONDS)
  .describe(`How long to wait in this call before returning a jobId to poll (default ${DEFAULT_WAIT_SECONDS}, max 55: most clients time out a call at 60 s).`);

export const runAnalysis = defineTool({
  name: 'sonar_run_analysis',
  title: 'Run a SonarQube analysis',
  toolset: 'analysis',
  write: true,
  description:
    'Analyze a local project directory with SonarScanner (Docker image or sonar-scanner on PATH), wait for SonarQube to process it, and return the quality gate. Analyses of real projects often outlast one call: if it is still running you get a jobId; call sonar_get_analysis_status with it. Uses sonar-project.properties when present. Build compiled languages (Java, C#, C++) and generate coverage reports first. Only directories under SONARQUBE_ANALYSIS_ROOTS are allowed.',
  annotations: { ...WRITE, idempotentHint: true },
  input: {
    projectDir: z.string().min(1).optional().describe('Project directory: absolute, or relative to the first analysis root. Defaults to the current project folder.'),
    projectKey: z.string().min(1).optional().describe('Defaults to sonar-project.properties, then SONARQUBE_PROJECT.'),
    sources: z.string().optional().describe('Comma-separated source directories (default from sonar-project.properties, else ".").'),
    tests: z.string().optional().describe('Comma-separated test directories.'),
    exclusions: list(z.string()).optional().describe('Glob patterns to exclude. Defaults exclude node_modules, dist, build, target, vendor, coverage.'),
    properties: list(z.string(), { max: 50 })
      .optional()
      .describe('Extra analysis properties as key=value, e.g. ["sonar.javascript.lcov.reportPaths=coverage/lcov.info"]. Credentials and host cannot be set.'),
    waitSeconds,
  },
  async handler(args, ctx, extra) {
    if (!ctx.client.hasToken) throw new UserError('SONARQUBE_TOKEN is required to run an analysis.');
    const dir = resolveProjectDir(args.projectDir ?? ctx.config.analysis.roots[0] ?? ctx.config.projectDir, ctx.config.analysis.roots);
    const hasProps = existsSync(join(dir, 'sonar-project.properties'));
    if (!args.projectKey && !hasProps && !ctx.config.defaultProject) {
      throw new UserError('projectKey is required: pass it, add sonar-project.properties, or set SONARQUBE_PROJECT.');
    }
    // Validate properties before starting anything.
    scannerProperties(parseProperties(args.properties));

    // Two scanners in one directory would fight over .scannerwork: join the running job instead.
    const running = [...jobs.values()].find((j) => j.dir === dir && !j.result);
    if (running) return { ...(await waitFor(running, args.waitSeconds, extra)), note: 'An analysis of this directory was already running; this is its status.' };

    const job: Job = { id: randomUUID().slice(0, 8), dir, scanner: undefined, phase: 'scanning', startedAt: Date.now(), done: Promise.resolve({}) };
    job.done = runJob(job, args, ctx)
      .catch((err: unknown) => ({ success: false, error: err instanceof Error ? err.message : String(err) }))
      .then((result) => {
        job.result = result;
        job.phase = 'done';
        forgetOldJobs();
        return result;
      });
    jobs.set(job.id, job);
    return waitFor(job, args.waitSeconds, extra);
  },
});

export const analysisStatus = defineTool({
  name: 'sonar_get_analysis_status',
  title: 'Analysis status',
  toolset: 'analysis',
  description:
    'Check on, or wait for, an analysis started with sonar_run_analysis. Returns the final result (success, quality gate, errors) once finished; otherwise the current phase. Omit jobId to list recent analyses.',
  annotations: READ_ONLY,
  input: {
    jobId: z.string().optional().describe('The jobId returned by sonar_run_analysis.'),
    waitSeconds,
  },
  async handler(args, _ctx, extra) {
    if (!args.jobId) {
      return {
        analyses: [...jobs.values()]
          .sort((a, b) => b.startedAt - a.startedAt)
          .map((j) => ({ jobId: j.id, dir: j.dir, status: j.result ? 'finished' : 'running', phase: j.phase, startedAt: new Date(j.startedAt).toISOString() })),
      };
    }
    const job = jobs.get(args.jobId);
    if (!job) throw new UserError(`Unknown jobId "${args.jobId}". Analyses are kept in memory and are lost when the server restarts.`);
    return waitFor(job, args.waitSeconds, extra);
  },
});

export const analysisTools = [runAnalysis, analysisStatus];
