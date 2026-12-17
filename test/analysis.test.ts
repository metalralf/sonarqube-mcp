import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { dockerHostUrl, resolveProjectDir, scannerProperties, type ExecFn } from '../src/analysis/scanner.ts';
import { connect, fakeSonar } from './helpers.ts';

const tmp = mkdtempSync(join(tmpdir(), 'sqmcp-'));
const root = join(tmp, 'root');
const project = join(root, 'app');
const outside = join(tmp, 'outside');
mkdirSync(project, { recursive: true });
mkdirSync(outside);
symlinkSync(outside, join(root, 'escape'));
after(() => rmSync(tmp, { recursive: true, force: true }));

describe('analysis safety', () => {
  it('only allows directories inside the roots, following symlinks', () => {
    assert.ok(resolveProjectDir('app', [root]).endsWith(join('root', 'app')));
    assert.throws(() => resolveProjectDir(outside, [root]), /outside the allowed roots/);
    assert.throws(() => resolveProjectDir('../outside', [root]), /outside the allowed roots/);
    assert.throws(() => resolveProjectDir('escape', [root]), /outside the allowed roots/);
    assert.throws(() => resolveProjectDir('missing', [root]), /does not exist/);
  });

  it('refuses credential and host overrides and odd keys', () => {
    assert.deepEqual(scannerProperties({ 'sonar.sources': 'src' }), ['-Dsonar.sources=src']);
    for (const key of ['sonar.token', 'sonar.login', 'sonar.host.url', 'sonar.scanner.proxyHost', 'sonar.working.directory']) {
      assert.throws(() => scannerProperties({ [key]: 'x' }), /cannot be set/);
    }
    assert.throws(() => scannerProperties({ 'evil; rm -rf /': 'x' }), /only sonar\.\* keys/);
    assert.throws(() => scannerProperties({ 'sonar.sources': 'a\nb' }), /line breaks/);
  });

  it('lets containers reach a loopback SonarQube', () => {
    assert.deepEqual(dockerHostUrl('http://localhost:9000', 'linux'), { url: 'http://localhost:9000', extraArgs: ['--network=host'] });
    assert.deepEqual(dockerHostUrl('http://127.0.0.1:9000', 'darwin'), { url: 'http://host.docker.internal:9000', extraArgs: [] });
    assert.deepEqual(dockerHostUrl('https://sonar.example.com', 'linux'), { url: 'https://sonar.example.com', extraArgs: [] });
  });
});

describe('sonar_run_analysis', () => {
  it('runs the Docker scanner without exposing the token on the command line, then waits for the CE task', async () => {
    const runs: { file: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const exec: ExecFn = async (file, args, { env, cwd }) => {
      runs.push({ file, args, env });
      if (args[0] === 'run') {
        mkdirSync(join(cwd, '.scannerwork'), { recursive: true });
        writeFileSync(join(cwd, '.scannerwork', 'report-task.txt'), 'ceTaskId=T1\ndashboardUrl=http://sonar.test/dashboard?id=demo\n');
      }
      return { code: 0, stdout: 'EXECUTION SUCCESS', stderr: '', timedOut: false };
    };
    const fake = fakeSonar({
      '/api/ce/task': () => ({ task: { status: 'SUCCESS', analysisId: 'A1' } }),
      '/api/qualitygates/project_status': () => ({ projectStatus: { status: 'OK' } }),
    });
    const s = await connect({ fetch: fake.fetch, exec, env: { SONARQUBE_TOOLSETS: 'analysis', SONARQUBE_ANALYSIS_ROOTS: root } });
    const r = await s.call('sonar_run_analysis', { projectDir: 'app', properties: ['sonar.javascript.lcov.reportPaths=coverage/lcov.info'] });

    assert.equal(r.status, 'finished');
    assert.equal(r.success, true);
    assert.equal(r.qualityGate, 'OK');
    assert.equal(r.scanner, 'docker');
    const run = runs.find((x) => x.args[0] === 'run')!;
    assert.equal(run.file, 'docker');
    assert.ok(!run.args.join(' ').includes('squ_test'), 'token must not be in argv');
    assert.equal(run.env.SONAR_TOKEN, 'squ_test');
    assert.ok(run.args.includes('-Dsonar.projectKey=demo'));
    assert.ok(run.args.includes('-Dsonar.sources=.'));
    assert.ok(run.args.includes('-Dsonar.working.directory=/usr/src/.scannerwork'));
    if (process.getuid) assert.equal(run.args[run.args.indexOf('--user') + 1], `${process.getuid()}:${process.getgid!()}`);
    assert.ok(run.args.includes('-Dsonar.javascript.lcov.reportPaths=coverage/lcov.info'));
    assert.equal(fake.last('/api/qualitygates/project_status')!.params.get('analysisId'), 'A1');
    await s.close();
  });

  it('reports scanner failures with output and a hint', async () => {
    const exec: ExecFn = async () => ({ code: 127, stdout: '', stderr: 'spawn sonar-scanner ENOENT', timedOut: false });
    const s = await connect({ fetch: fakeSonar({}).fetch, exec, env: { SONARQUBE_TOOLSETS: 'analysis', SONARQUBE_ANALYSIS_ROOTS: root, SONARQUBE_SCANNER: 'local' } });
    const r = await s.call('sonar_run_analysis', { projectDir: project });
    assert.equal(r.success, false);
    assert.match(r.hint, /sonar-scanner was not found/);
    assert.match(r.output, /ENOENT/);
    assert.match(await s.callError('sonar_run_analysis', { projectDir: outside }), /outside the allowed roots/);
    assert.match(await s.callError('sonar_run_analysis', { projectDir: project, properties: ['sonar.token=x'] }), /cannot be set/);
    assert.match(await s.callError('sonar_run_analysis', { projectDir: project, properties: ['no-equals'] }), /key=value/);
    await s.close();
  });

  it('answers before the client times out, sends progress, and finishes in the background', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const exec: ExecFn = async (_file, args) => {
      if (args[0] === 'version') return { code: 1, stdout: '', stderr: '', timedOut: false };
      await gate; // a scan that outlasts the first call
      return { code: 0, stdout: 'More about the report processing at http://sonar.test/api/ce/task?id=T9', stderr: '', timedOut: false };
    };
    const fake = fakeSonar({ '/api/ce/task': () => ({ task: { status: 'SUCCESS', analysisId: 'A9' } }), '/api/qualitygates/project_status': () => ({ projectStatus: { status: 'ERROR' } }) });
    const slowDir = join(root, 'slow');
    mkdirSync(slowDir, { recursive: true });
    const s = await connect({ fetch: fake.fetch, exec, env: { SONARQUBE_TOOLSETS: 'analysis', SONARQUBE_ANALYSIS_ROOTS: root } });

    const progress: string[] = [];
    const first = (await s.client.callTool(
      { name: 'sonar_run_analysis', arguments: { projectDir: 'slow', waitSeconds: 6 } },
      undefined,
      { onprogress: (p) => progress.push(p.message ?? '') },
    )) as { structuredContent: any };
    assert.equal(first.structuredContent.status, 'running');
    assert.equal(first.structuredContent.phase, 'scanning');
    assert.match(progress[0] ?? '', /Scanning/);
    const jobId = first.structuredContent.jobId as string;

    const again = await s.call('sonar_run_analysis', { projectDir: 'slow', waitSeconds: 0 });
    assert.equal(again.jobId, jobId, 'a second run of the same directory joins the running job');

    const listed = await s.call('sonar_get_analysis_status');
    assert.ok(listed.analyses.some((a: { jobId: string }) => a.jobId === jobId));

    release();
    const done = await s.call('sonar_get_analysis_status', { jobId, waitSeconds: 10 });
    assert.equal(done.status, 'finished');
    assert.equal(done.qualityGate, 'ERROR');
    assert.equal(done.ceTaskId, 'T9');
    assert.match(await s.callError('sonar_get_analysis_status', { jobId: 'missing' }), /Unknown jobId/);
    await s.close();
  });
});
