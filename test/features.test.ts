import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EXIT, runCli } from '../src/cli.ts';
import { baseEnv, connect, fakeSonar, reply } from './helpers.ts';

const PREV = '2026-12-01T10:00:00+0000';
const LATEST = '2026-12-02T10:00:00+0000';

function sonarWithHistory(gate = 'ERROR') {
  return fakeSonar({
    '/api/qualitygates/project_status': () => ({
      projectStatus: { status: gate, conditions: gate === 'OK' ? [] : [{ status: 'ERROR', metricKey: 'new_coverage', comparator: 'LT', errorThreshold: '80', actualValue: '41.2' }] },
    }),
    '/api/measures/component': () => ({ component: { measures: [{ metric: 'coverage', value: '63.1' }, { metric: 'ncloc', value: '1200' }] } }),
    '/api/issues/search': (p) =>
      p.get('facets')
        ? { total: 7, issues: [], facets: [{ property: 'impactSoftwareQualities', values: [{ val: 'MAINTAINABILITY', count: 7 }] }] }
        : {
            total: 2,
            paging: { pageIndex: 1, pageSize: 50, total: 2 },
            issues: [{ key: 'I1', rule: 'ts:S1', component: 'demo:src/a.ts', line: 3, message: 'Fix me', impacts: [{ softwareQuality: 'RELIABILITY', severity: 'HIGH' }], issueStatus: 'OPEN' }],
          },
    '/api/hotspots/search': () => ({ paging: { total: 1 }, hotspots: [] }),
    '/api/project_analyses/search': () => ({
      analyses: [
        { key: 'A2', date: LATEST, events: [{ category: 'QUALITY_GATE', name: 'Failed', description: 'New Coverage on New Code < 80' }] },
        { key: 'A1', date: PREV, events: [] },
      ],
    }),
    '/api/measures/search_history': () => ({
      measures: [
        { metric: 'violations', history: [{ date: PREV, value: '12' }, { date: LATEST, value: '15' }] },
        { metric: 'coverage', history: [{ date: PREV, value: '60.0' }, { date: LATEST, value: '63.1' }] },
        { metric: 'ncloc', history: [{ date: PREV, value: '1200' }, { date: LATEST, value: '1200' }] },
        { metric: 'bugs', history: [{ date: LATEST, value: '1' }] },
      ],
    }),
  });
}

describe('changes since the previous analysis', () => {
  it('reports metric deltas with direction, and the latest events', async () => {
    const fake = sonarWithHistory();
    const s = await connect({ fetch: fake.fetch });
    const h = await s.call('sonar_project_health');
    assert.deepEqual(h.sinceLastAnalysis, {
      previousAnalysis: PREV,
      metrics: {
        violations: { from: '12', to: '15', change: '+3', trend: 'worse' },
        coverage: { from: '60.0', to: '63.1', change: '+3.1', trend: 'better' },
      },
      events: ['QUALITY_GATE: Failed (New Coverage on New Code < 80)'],
    });
    assert.equal(fake.last('/api/measures/search_history')!.params.get('from'), PREV);
    assert.equal(h.lastAnalysis, LATEST);
    await s.close();
  });

  it('says so on the first analysis', async () => {
    const fake = fakeSonar({
      '/api/qualitygates/project_status': () => ({ projectStatus: { status: 'OK' } }),
      '/api/measures/component': () => ({ component: { measures: [] } }),
      '/api/issues/search': () => ({ total: 0, issues: [], facets: [] }),
      '/api/hotspots/search': () => ({ paging: { total: 0 }, hotspots: [] }),
      '/api/project_analyses/search': () => ({ analyses: [{ key: 'A1', date: PREV }] }),
    });
    const s = await connect({ fetch: fake.fetch });
    const h = await s.call('sonar_project_health');
    assert.deepEqual(h.sinceLastAnalysis, { previousAnalysis: null, note: 'This is the first analysis.' });
    assert.equal(fake.last('/api/measures/search_history'), undefined);
    await s.close();
  });
});

describe('CLI', () => {
  const run = async (argv: string[], fake = sonarWithHistory(), env: Record<string, string> = {}) => {
    let out = '';
    let err = '';
    const code = await runCli(argv, { out: (s) => (out += s), err: (s) => (err += s) }, { ...baseEnv, ...env }, { fetch: fake.fetch });
    return { code, out, err };
  };

  it('prints a readable health report and fails the gate on request', async () => {
    const r = await run(['health', '--branch', 'develop']);
    assert.equal(r.code, EXIT.ok);
    assert.match(r.out, /Quality gate: ✗ FAILED {2}\(demo, branch develop\)/);
    assert.match(r.out, /✗ new_coverage: 41\.2 \(needs ≥ 80\)/);
    assert.match(r.out, /▲ violations 12 → 15 \(\+3, worse\)/);
    assert.match(r.out, /▼ coverage 60\.0 → 63\.1 \(\+3\.1, better\)/);
    assert.equal((await run(['health', '--fail-on-gate'])).code, EXIT.failed);
    assert.equal((await run(['health', '--fail-on-gate'], sonarWithHistory('OK'))).code, EXIT.ok);
  });

  it('emits versioned JSON', async () => {
    const r = await run(['health', '--json']);
    const j = JSON.parse(r.out);
    assert.equal(j.schemaVersion, 1);
    assert.equal(j.command, 'health');
    assert.equal(j.result.qualityGate.status, 'ERROR');
    const issues = JSON.parse((await run(['issues', '--json', '--new-code', '--severity', 'high,blocker', '--limit', '5'])).out);
    assert.equal(issues.result.issues[0].key, 'I1');
  });

  it('lists issues and can fail when any match', async () => {
    const fake = sonarWithHistory();
    const r = await run(['issues', '--new-code', '--quality', 'reliability', '--fail-on-issues'], fake);
    assert.equal(r.code, EXIT.failed);
    assert.match(r.out, /src\/a\.ts:3 {2}RELIABILITY:HIGH {2}ts:S1/);
    assert.match(r.out, /and 1 more/);
    const p = fake.last('/api/issues/search')!.params;
    assert.equal(p.get('inNewCodePeriod'), 'true');
    assert.equal(p.get('impactSoftwareQualities'), 'RELIABILITY');
  });

  it('separates usage errors from SonarQube errors', async () => {
    assert.equal((await run(['nope'])).code, EXIT.usage);
    assert.equal((await run(['issues', '--limit', '0'])).code, EXIT.usage);
    assert.equal((await run(['health', '--bogus'])).code, EXIT.usage);
    assert.equal((await run(['health'], sonarWithHistory(), { SONARQUBE_URL: 'not a url' })).code, EXIT.usage);
    const down = fakeSonar({ '/api/qualitygates/project_status': () => reply(404, { errors: [{ msg: 'Project not found' }] }) });
    const r = await run(['health', '-p', 'missing'], down);
    assert.equal(r.code, EXIT.sonar);
    assert.match(r.err, /Project not found[\s\S]*Hint/);
    assert.match((await run(['--help'])).out, /sonarqube-mcp health/);
  });
});

describe('resources', () => {
  it('lists the default project and reads rule and health resources', async () => {
    const fake = sonarWithHistory();
    const s = await connect({
      fetch: ((input: string | URL | Request, init?: RequestInit) =>
        String(input).includes('/api/rules/show')
          ? Promise.resolve(new Response(JSON.stringify({ rule: { key: 'ts:S1', name: 'Rule one', langName: 'TypeScript', htmlDesc: '<p>Do <b>this</b>.</p>' } })))
          : fake.fetch(input, init)) as typeof fetch,
    });
    const { resources } = await s.client.listResources();
    assert.deepEqual(resources.map((r) => r.uri), ['sonarqube://projects/demo/health']);
    const { resourceTemplates } = await s.client.listResourceTemplates();
    assert.deepEqual(resourceTemplates.map((t) => t.uriTemplate).sort(), ['sonarqube://projects/{projectKey}/health', 'sonarqube://rules/{ruleKey}']);

    const rule = await s.client.readResource({ uri: 'sonarqube://rules/ts:S1' });
    assert.equal((rule.contents[0] as { text: string }).text, '# Rule one (ts:S1)\n\nTypeScript\n\nDo this.\n');
    const health = await s.client.readResource({ uri: 'sonarqube://projects/demo/health' });
    assert.equal(JSON.parse((health.contents[0] as { text: string }).text).qualityGate.status, 'ERROR');
    await s.close();
  });
});
