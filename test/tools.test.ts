import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decodeCursor, encodeCursor, htmlToText } from '../src/tools/common.ts';
import { connect, fakeSonar, reply } from './helpers.ts';

describe('tool registry', () => {
  it('exposes the default toolsets without analysis or write tools', async () => {
    const s = await connect({ fetch: fakeSonar({}).fetch });
    const { tools } = await s.client.listTools();
    const names = tools.map((t) => t.name);
    assert.equal(names.length, 14);
    for (const hidden of ['sonar_run_analysis', 'sonar_change_issue_status', 'sonar_review_hotspot']) assert.ok(!names.includes(hidden), hidden);
    for (const t of tools) {
      assert.ok(t.description && t.description.length > 30, `${t.name} needs a useful description`);
      assert.ok(t.annotations?.title, `${t.name} needs a title`);
      assert.equal(typeof t.annotations?.readOnlyHint, 'boolean', `${t.name} needs readOnlyHint`);
    }
    await s.close();
  });

  it('registers write tools only with SONARQUBE_ENABLE_WRITES=true', async () => {
    const s = await connect({ fetch: fakeSonar({}).fetch, env: { SONARQUBE_ENABLE_WRITES: 'true' } });
    const { tools } = await s.client.listTools();
    assert.equal(tools.length, 16);
    assert.equal(tools.find((t) => t.name === 'sonar_change_issue_status')?.annotations?.readOnlyHint, false);
    await s.close();
    const ro = await connect({ fetch: fakeSonar({}).fetch, env: { SONARQUBE_ENABLE_WRITES: 'true', SONARQUBE_READ_ONLY: 'true' } });
    assert.equal((await ro.client.listTools()).tools.length, 14, 'read-only wins over enable-writes');
    await ro.close();
  });

  it('hides write tools in read-only mode and filters by toolset', async () => {
    const s = await connect({ fetch: fakeSonar({}).fetch, env: { SONARQUBE_READ_ONLY: 'true', SONARQUBE_TOOLSETS: 'issues,hotspots,analysis' } });
    const names = (await s.client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['sonar_get_analysis_status', 'sonar_get_hotspot', 'sonar_get_issue', 'sonar_search_hotspots', 'sonar_search_issues']);
    await s.close();
  });

  it('registers prompts', async () => {
    const s = await connect({ fetch: fakeSonar({}).fetch });
    const { prompts } = await s.client.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name).sort(), ['fix-file-issues', 'fix-quality-gate', 'review-pull-request', 'security-review']);
    const pr = await s.client.getPrompt({ name: 'review-pull-request', arguments: { pullRequest: '42' } });
    assert.match((pr.messages[0]?.content as { text: string }).text, /pullRequest="42"/);
    const p = await s.client.getPrompt({ name: 'fix-quality-gate', arguments: {} });
    assert.match((p.messages[0]?.content as { text: string }).text, /project "demo"/);
    await s.close();
  });
});

describe('sonar_project_health', () => {
  const routes = {
    '/api/qualitygates/project_status': () => ({
      projectStatus: {
        status: 'ERROR',
        conditions: [
          { status: 'ERROR', metricKey: 'new_coverage', comparator: 'LT', errorThreshold: '80', actualValue: '41.2' },
          { status: 'OK', metricKey: 'new_violations', comparator: 'GT', errorThreshold: '0', actualValue: '0' },
        ],
      },
    }),
    '/api/measures/component': () => ({
      component: { measures: [{ metric: 'coverage', value: '63.1' }, { metric: 'new_coverage', period: { value: '41.2' } }] },
    }),
    '/api/issues/search': () => ({
      total: 7,
      issues: [],
      facets: [
        { property: 'impactSoftwareQualities', values: [{ val: 'MAINTAINABILITY', count: 6 }, { val: 'SECURITY', count: 0 }] },
        { property: 'impactSeverities', values: [{ val: 'HIGH', count: 2 }] },
      ],
    }),
    '/api/hotspots/search': () => reply(403, { errors: [{ msg: 'Insufficient privileges' }] }),
    '/api/project_analyses/search': () => ({ analyses: [{ date: '2026-12-01T10:00:00+0000' }] }),
  };

  it('aggregates gate, metrics, issues and degrades gracefully', async () => {
    const fake = fakeSonar(routes);
    const s = await connect({ fetch: fake.fetch });
    const h = await s.call('sonar_project_health', { branch: 'develop' });
    assert.equal(h.projectKey, 'demo');
    assert.equal(h.qualityGate.status, 'ERROR');
    assert.deepEqual(h.qualityGate.failingConditions.map((c: { metric: string }) => c.metric), ['new_coverage']);
    assert.deepEqual(h.metrics, { coverage: '63.1', new_coverage: '41.2' });
    assert.deepEqual(h.openIssues, { total: 7, bySoftwareQuality: { MAINTAINABILITY: 6 }, bySeverity: { HIGH: 2 } });
    assert.equal(h.hotspotsToReview, null);
    assert.match(h.warnings[0], /hotspots: .*403/);
    assert.equal(h.dashboard, 'http://sonar.test/dashboard?id=demo&branch=develop');
    assert.equal(fake.last('/api/issues/search')?.params.get('branch'), 'develop');
    assert.equal(fake.last('/api/issues/search')?.params.get('issueStatuses'), 'OPEN,CONFIRMED');
    await s.close();
  });

  it('fails clearly when the project does not exist', async () => {
    const fake = fakeSonar({ ...routes, '/api/qualitygates/project_status': () => reply(404, { errors: [{ msg: "Project 'nope' not found" }] }) });
    const s = await connect({ fetch: fake.fetch });
    const msg = await s.callError('sonar_project_health', { projectKey: 'nope' });
    assert.match(msg, /not found[\s\S]*Hint: .*sonar_list_projects/);
    await s.close();
  });

  it('rejects branch + pullRequest together and missing project keys', async () => {
    const s = await connect({ fetch: fakeSonar(routes).fetch, env: { SONARQUBE_PROJECT: '' } });
    assert.match(await s.callError('sonar_project_health', { projectKey: 'p', branch: 'a', pullRequest: '1' }), /either branch or pullRequest/);
    assert.match(await s.callError('sonar_project_health', {}), /projectKey is required/);
    await s.close();
  });
});

describe('sonar_search_issues', () => {
  const issues = Array.from({ length: 2 }, (_, i) => ({
    key: `AX${i}`,
    rule: 'typescript:S1854',
    component: 'demo:src/app.ts',
    line: 10 + i,
    message: 'Remove this useless assignment.',
    impacts: [{ softwareQuality: 'MAINTAINABILITY', severity: 'MEDIUM' }],
    severity: 'MAJOR',
    type: 'CODE_SMELL',
    issueStatus: 'OPEN',
    effort: '1min',
    tags: [],
  }));

  it('maps filters to API params and returns compact issues with a cursor', async () => {
    const fake = fakeSonar({ '/api/issues/search': () => ({ total: 60, paging: { pageIndex: 1, pageSize: 2, total: 60 }, issues }) });
    const s = await connect({ fetch: fake.fetch });
    const r = await s.call('sonar_search_issues', {
      files: ['src/app.ts', 'other:lib/x.ts'],
      severities: ['HIGH', 'BLOCKER'],
      softwareQualities: ['SECURITY'],
      newCodeOnly: true,
      pageSize: 2,
    });
    const p = fake.last('/api/issues/search')!.params;
    assert.equal(p.get('componentKeys'), 'demo:src/app.ts,other:lib/x.ts');
    assert.equal(p.get('impactSeverities'), 'HIGH,BLOCKER');
    assert.equal(p.get('impactSoftwareQualities'), 'SECURITY');
    assert.equal(p.get('issueStatuses'), 'OPEN,CONFIRMED');
    assert.equal(p.get('inNewCodePeriod'), 'true');
    assert.equal(p.get('ps'), '2');
    assert.equal(r.total, 60);
    assert.equal(decodeCursor(r.nextCursor), 2);
    assert.deepEqual(r.issues[0], {
      key: 'AX0',
      rule: 'typescript:S1854',
      file: 'src/app.ts',
      line: 10,
      message: 'Remove this useless assignment.',
      impacts: ['MAINTAINABILITY:MEDIUM'],
      status: 'OPEN',
      effort: '1min',
    });

    await s.call('sonar_search_issues', { cursor: r.nextCursor, pageSize: 2 });
    assert.equal(fake.last('/api/issues/search')!.params.get('p'), '2');
    await s.close();
  });

  it('does not force statuses when fetching issues by key, and can summarise', async () => {
    const fake = fakeSonar({
      '/api/issues/search': () => ({ total: 1, issues: issues.slice(0, 1), facets: [{ property: 'rules', values: [{ val: 'typescript:S1854', count: 1 }] }] }),
    });
    const s = await connect({ fetch: fake.fetch });
    const r = await s.call('sonar_search_issues', { issueKeys: ['AX0'], includeSummary: true });
    assert.equal(fake.last('/api/issues/search')!.params.get('issueStatuses'), null);
    assert.equal(r.nextCursor, undefined);
    assert.deepEqual(r.summary.topRules, { 'typescript:S1854': 1 });
    await s.close();
  });

  it('rejects a tampered cursor', async () => {
    const s = await connect({ fetch: fakeSonar({ '/api/issues/search': () => ({ total: 0, issues: [] }) }).fetch });
    assert.match(await s.callError('sonar_search_issues', { cursor: 'garbage' }), /Invalid cursor/);
    await s.close();
  });
});

describe('issue flows and details', () => {
  const taint = {
    key: 'T1',
    rule: 'jssecurity:S3649',
    component: 'demo:src/db.ts',
    line: 40,
    message: 'Change this code to not construct SQL queries directly from user-controlled data.',
    impacts: [{ softwareQuality: 'SECURITY', severity: 'BLOCKER' }],
    issueStatus: 'OPEN',
    flows: [
      {
        type: 'DATA',
        locations: [
          { component: 'demo:src/db.ts', textRange: { startLine: 40 }, msg: 'sink: query' },
          { component: 'demo:src/routes.ts', textRange: { startLine: 12 }, msg: 'source: req.query.id' },
        ],
      },
      { locations: [] },
    ],
    comments: [{ login: 'ana', markdown: 'needs a prepared statement', createdAt: '2026-12-01' }],
  };

  it('returns data-flow steps with search results, so agents see where the data comes from', async () => {
    const s = await connect({ fetch: fakeSonar({ '/api/issues/search': () => ({ total: 1, issues: [taint] }) }).fetch });
    const r = await s.call('sonar_search_issues');
    assert.deepEqual(r.issues[0].flows, [
      { type: 'DATA', steps: [{ file: 'src/db.ts', line: 40, message: 'sink: query' }, { file: 'src/routes.ts', line: 12, message: 'source: req.query.id' }] },
    ]);
    await s.close();
  });

  it('sonar_get_issue adds comments and status history', async () => {
    const fake = fakeSonar({
      '/api/issues/search': () => ({ total: 1, issues: [taint] }),
      '/api/issues/changelog': () => ({ changelog: [{ user: 'bob', creationDate: '2026-12-02', diffs: [{ key: 'status', oldValue: 'OPEN', newValue: 'CONFIRMED' }] }] }),
    });
    const s = await connect({ fetch: fake.fetch });
    const r = await s.call('sonar_get_issue', { issueKey: 'T1', pullRequest: 42 });
    assert.equal(fake.last('/api/issues/search')!.params.get('pullRequest'), '42', 'numeric PR ids are accepted');
    assert.equal(fake.last('/api/issues/search')!.params.get('additionalFields'), 'comments');
    assert.equal(r.flows[0].steps[1].file, 'src/routes.ts');
    assert.deepEqual(r.comments, [{ by: 'ana', at: '2026-12-01', text: 'needs a prepared statement' }]);
    assert.deepEqual(r.history, [{ at: '2026-12-02', by: 'bob', changes: ['status: OPEN → CONFIRMED'] }]);
    await s.close();
  });

  it('reports a missing issue clearly', async () => {
    const s = await connect({ fetch: fakeSonar({ '/api/issues/search': () => ({ total: 0, issues: [] }), '/api/issues/changelog': () => ({ changelog: [] }) }).fetch });
    assert.match(await s.callError('sonar_get_issue', { issueKey: 'NOPE' }), /Issue NOPE not found/);
    await s.close();
  });
});

describe('input tolerance', () => {
  it('accepts arrays sent as JSON strings', async () => {
    const fake = fakeSonar({ '/api/issues/search': () => ({ total: 0, issues: [] }) });
    const s = await connect({ fetch: fake.fetch });
    await s.call('sonar_search_issues', { severities: '["HIGH","BLOCKER"]', files: '["src/a.ts"]' });
    const p = fake.last('/api/issues/search')!.params;
    assert.equal(p.get('impactSeverities'), 'HIGH,BLOCKER');
    assert.equal(p.get('componentKeys'), 'demo:src/a.ts');
    assert.match(await s.callError('sonar_search_issues', { severities: '["NOPE"]' }), /severities/);
    await s.close();
  });
});

describe('sonar_change_issue_status', () => {
  it('transitions and comments each issue and reports failures', async () => {
    const fake = fakeSonar({
      'POST /api/issues/do_transition': (p) => (p.get('issue') === 'BAD' ? reply(400, { errors: [{ msg: 'Transition not allowed' }] }) : { issue: {} }),
      'POST /api/issues/add_comment': () => ({ issue: {} }),
    });
    const s = await connect({ fetch: fake.fetch, env: { SONARQUBE_ENABLE_WRITES: 'true' } });
    const r = await s.call('sonar_change_issue_status', { issueKeys: ['A', 'BAD'], transition: 'accept', comment: 'Intentional: legacy API' });
    assert.equal(r.succeeded, 1);
    assert.equal(r.failed, 1);
    assert.match(r.failures[0].error, /Transition not allowed/);
    const comments = fake.calls.filter((c) => c.path === '/api/issues/add_comment');
    assert.deepEqual(comments.map((c) => c.params.get('issue')), ['A']);
    assert.equal(comments[0]?.params.get('text'), 'Intentional: legacy API');
    assert.match(await s.callError('sonar_change_issue_status', { issueKeys: ['A'] }), /transition, a comment, or both/);
    await s.close();
  });
});

describe('hotspots', () => {
  it('searches, shows and validates reviews', async () => {
    const fake = fakeSonar({
      '/api/hotspots/search': () => ({
        paging: { pageIndex: 1, pageSize: 25, total: 1 },
        hotspots: [{ key: 'H1', component: 'demo:src/db.ts', line: 4, message: 'Make sure this is safe', status: 'TO_REVIEW', vulnerabilityProbability: 'HIGH', securityCategory: 'sql-injection', ruleKey: 'typescript:S2077' }],
      }),
      '/api/hotspots/show': () => ({
        key: 'H1',
        message: 'Make sure this is safe',
        line: 4,
        status: 'TO_REVIEW',
        component: { key: 'demo:src/db.ts', path: 'src/db.ts' },
        rule: { key: 'typescript:S2077', name: 'SQL queries', securityCategory: 'sql-injection', vulnerabilityProbability: 'HIGH' },
        flows: [],
        comment: [{ login: 'ana', markdown: 'looking', createdAt: '2026-01-01' }],
        canChangeStatus: true,
      }),
      'POST /api/hotspots/change_status': () => undefined,
    });
    const s = await connect({ fetch: fake.fetch, env: { SONARQUBE_ENABLE_WRITES: 'true' } });
    const list = await s.call('sonar_search_hotspots', { files: ['src/db.ts'] });
    assert.equal(fake.last('/api/hotspots/search')!.params.get('files'), 'src/db.ts');
    assert.equal(list.hotspots[0].category, 'sql-injection');
    const h = await s.call('sonar_get_hotspot', { hotspotKey: 'H1' });
    assert.equal(h.file, 'src/db.ts');
    assert.deepEqual(h.comments, [{ by: 'ana', at: '2026-01-01', text: 'looking' }]);

    assert.match(await s.callError('sonar_review_hotspot', { hotspotKey: 'H1', status: 'REVIEWED' }), /resolution is required/);
    const r = await s.call('sonar_review_hotspot', { hotspotKey: 'H1', status: 'REVIEWED', resolution: 'SAFE', comment: 'Parameterised' });
    assert.equal(r.resolution, 'SAFE');
    assert.equal(fake.last('/api/hotspots/change_status')!.params.get('comment'), 'Parameterised');
    await s.close();
  });
});

describe('sonar_get_rule', () => {
  it('renders description sections as text in a sensible order', async () => {
    const fake = fakeSonar({
      '/api/rules/show': () => ({
        rule: {
          key: 'java:S2259',
          name: 'Null pointers should not be dereferenced',
          langName: 'Java',
          impacts: [{ softwareQuality: 'RELIABILITY', severity: 'HIGH' }],
          descriptionSections: [
            { key: 'how_to_fix', content: '<p>Check for <code>null</code>.</p>', context: { key: 'spring', displayName: 'Spring' } },
            { key: 'how_to_fix', content: '<p>Other way</p>', context: { key: 'jee', displayName: 'JEE' } },
            { key: 'root_cause', content: '<p>A &lt;null&gt; deref <strong>crashes</strong>.</p><ul><li>one</li></ul>' },
          ],
        },
      }),
    });
    const s = await connect({ fetch: fake.fetch });
    const r = await s.call('sonar_get_rule', { ruleKey: 'java:S2259', context: 'spring' });
    assert.deepEqual(r.impacts, ['RELIABILITY:HIGH']);
    assert.deepEqual(r.contexts, [{ key: 'spring', name: 'Spring' }, { key: 'jee', name: 'JEE' }]);
    assert.ok(r.description.indexOf('Why is this an issue?') < r.description.indexOf('How to fix it (Spring)'));
    assert.match(r.description, /A <null> deref crashes\./);
    assert.match(r.description, /- one/);
    assert.doesNotMatch(r.description, /Other way/);
    await s.close();
  });
});

describe('code tools', () => {
  it('renders source with coverage marks and blame', async () => {
    const fake = fakeSonar({
      '/api/sources/lines': () => ({
        sources: [
          { line: 9, code: '<span class="k">const</span> a = 1;', lineHits: 1, scmAuthor: 'ana', scmDate: '2026-02-03T00:00:00', scmRevision: 'abcdef1234' },
          { line: 10, code: 'if (a &amp;&amp; b) {', lineHits: 1, conditions: 2, coveredConditions: 1 },
          { line: 11, code: '  run();', lineHits: 0 },
          { line: 12, code: '}' },
        ],
      }),
    });
    const s = await connect({ fetch: fake.fetch });
    const r = await s.call('sonar_get_source', { file: 'src/a.ts', from: 9, to: 12, coverage: true, blame: true });
    assert.equal(fake.last('/api/sources/lines')!.params.get('key'), 'demo:src/a.ts');
    assert.deepEqual(r.uncoveredLines, [11]);
    assert.deepEqual(r.partiallyCoveredLines, [10]);
    assert.equal(
      r.code,
      [' 9 ✓ | const a = 1; [ana 2026-02-03 abcdef12]', '10 ◐ | if (a && b) {', '11 ✗ |   run();', '12   | }'].join('\n'),
    );
    await s.close();
  });

  it('groups duplication blocks by file path', async () => {
    const fake = fakeSonar({
      '/api/duplications/show': () => ({
        duplications: [{ blocks: [{ from: 1, size: 10, _ref: '1' }, { from: 20, size: 10, _ref: '2' }] }],
        files: { '1': { key: 'demo:src/a.ts' }, '2': { key: 'demo:src/b.ts' } },
      }),
    });
    const s = await connect({ fetch: fake.fetch });
    const r = await s.call('sonar_get_duplications', { file: 'src/a.ts' });
    assert.deepEqual(r.duplications, [[{ file: 'src/a.ts', from: 1, to: 10 }, { file: 'src/b.ts', from: 20, to: 29 }]]);
    await s.close();
  });
});

describe('measure tools', () => {
  it('ranks worst files: ascending for coverage, descending otherwise, period sort for new_ metrics', async () => {
    const fake = fakeSonar({
      '/api/measures/component_tree': () => ({
        paging: { pageIndex: 1, pageSize: 20, total: 1 },
        components: [{ key: 'demo:src/a.ts', path: 'src/a.ts', measures: [{ metric: 'coverage', value: '12.5' }, { metric: 'ncloc', value: '300' }] }],
      }),
    });
    const s = await connect({ fetch: fake.fetch });
    const r = await s.call('sonar_find_files', { metric: 'coverage', extraMetrics: ['ncloc'] });
    let p = fake.last('/api/measures/component_tree')!.params;
    assert.equal(p.get('asc'), 'true');
    assert.equal(p.get('metricKeys'), 'coverage,ncloc');
    assert.equal(p.get('qualifiers'), 'FIL');
    assert.deepEqual(r.files, [{ file: 'src/a.ts', coverage: '12.5', ncloc: '300' }]);

    await s.call('sonar_find_files', { metric: 'cognitive_complexity' });
    assert.equal(fake.last('/api/measures/component_tree')!.params.get('asc'), 'false');

    await s.call('sonar_find_files', { metric: 'new_violations' });
    p = fake.last('/api/measures/component_tree')!.params;
    assert.equal(p.get('s'), 'metricPeriod');
    assert.equal(p.get('metricPeriodSort'), '1');
    await s.close();
  });

  it('returns measures for a file and compact history', async () => {
    const fake = fakeSonar({
      '/api/measures/component': () => ({ component: { measures: [{ metric: 'ncloc', value: '42' }] } }),
      '/api/measures/search_history': () => ({
        measures: [{ metric: 'coverage', history: [{ date: '2026-11-01T10:00:00+0000', value: '50.0' }, { date: '2026-11-02T10:00:00+0000' }] }],
      }),
    });
    const s = await connect({ fetch: fake.fetch });
    const m = await s.call('sonar_get_measures', { file: 'src/a.ts', metrics: ['ncloc'] });
    assert.deepEqual(m, { component: 'src/a.ts', measures: { ncloc: '42' } });
    const h = await s.call('sonar_metrics_history', { metrics: ['coverage'], days: 7 });
    assert.deepEqual(h.history, { coverage: [['2026-11-01', '50.0']] });
    assert.match(await s.callError('sonar_get_measures', { metrics: ['Bad Key'] }), /lowercase/);
    await s.close();
  });
});

describe('projects and system', () => {
  it('lists projects with a query filter', async () => {
    const fake = fakeSonar({
      '/api/components/search_projects': () => ({ paging: { pageIndex: 1, pageSize: 50, total: 1 }, components: [{ key: 'demo', name: 'Demo' }] }),
    });
    const s = await connect({ fetch: fake.fetch, env: { SONARQUBE_ORG: 'acme' } });
    const r = await s.call('sonar_list_projects', { query: 'de"mo' });
    assert.equal(fake.last('/api/components/search_projects')!.params.get('filter'), 'query = "demo"');
    assert.equal(fake.last('/api/components/search_projects')!.params.get('organization'), 'acme');
    assert.deepEqual(r, { total: 1, projects: [{ key: 'demo', name: 'Demo' }] });
    await s.close();
  });

  it('lists branches and tolerates editions without pull requests', async () => {
    const fake = fakeSonar({
      '/api/project_branches/list': () => ({ branches: [{ name: 'main', isMain: true, analysisDate: '2026-12-01', status: { qualityGateStatus: 'OK' } }] }),
      '/api/project_pull_requests/list': () => reply(400, { errors: [{ msg: 'not supported' }] }),
    });
    const s = await connect({ fetch: fake.fetch });
    const r = await s.call('sonar_list_branches');
    assert.deepEqual(r, { projectKey: 'demo', branches: [{ name: 'main', isMain: true, qualityGate: 'OK', analysisDate: '2026-12-01' }], pullRequests: [] });
    await s.close();
  });

  it('reports server status without needing auth for the status call', async () => {
    const fake = fakeSonar({
      '/api/system/status': () => ({ status: 'UP', version: '2025.1.0' }),
      '/api/authentication/validate': () => ({ valid: true }),
      '/api/navigation/global': () => ({ edition: 'community' }),
    });
    const s = await connect({ fetch: fake.fetch });
    const r = await s.call('sonar_server_info');
    assert.equal(r.status, 'UP');
    assert.equal(r.edition, 'community');
    assert.equal(r.tokenValid, true);
    assert.equal(fake.last('/api/system/status')!.headers.authorization, undefined);
    await s.close();
  });
});

describe('helpers', () => {
  it('round-trips cursors and converts HTML', () => {
    assert.equal(decodeCursor(encodeCursor(7)), 7);
    assert.equal(decodeCursor(undefined), 1);
    assert.equal(htmlToText('<h2>Title</h2><p>a&nbsp;&#x3C;b&#62;</p>'), '## Title\na <b>');
  });
});
