import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { runCli } from '../src/cli.ts';
import { loadConfig } from '../src/config.ts';
import { detectFromDirs, detectProject, parseProperties } from '../src/project.ts';
import { narrowConfig } from '../src/transports/http.ts';
import { baseEnv, connect, fakeSonar } from './helpers.ts';

const tmp = mkdtempSync(join(tmpdir(), 'sqmcp-proj-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** Creates a git repo folder with optional sonar-project.properties / connected-mode file. */
function repo(name: string, files: Record<string, string>) {
  const dir = join(tmp, name);
  mkdirSync(join(dir, '.git'), { recursive: true });
  for (const [f, content] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), content);
  }
  return dir;
}

const shop = repo('shop', { 'sonar-project.properties': '# comment\nsonar.projectKey = acme:shop\nsonar.organization: acme\nsonar.sources=src\n', 'src/deep/x.ts': '' });
const api = repo('api', { '.sonarlint/connectedMode.json': JSON.stringify({ sonarCloudOrganization: 'acme', projectKey: 'acme_api' }) });
const bare = repo('bare', {});

describe('project detection', () => {
  it('reads Java properties', () => {
    const p = parseProperties('a=1\n b : two \n!skip\n#skip\nnoValue\nc=x=y\n');
    assert.deepEqual([...p], [['a', '1'], ['b', 'two'], ['c', 'x=y']]);
  });

  it('finds the key in sonar-project.properties, from a subfolder too', () => {
    assert.deepEqual(detectProject(join(shop, 'src', 'deep')), { key: 'acme:shop', source: join(shop, 'sonar-project.properties'), organization: 'acme' });
  });

  it('finds the key in SonarLint connected mode', () => {
    assert.deepEqual(detectProject(api), { key: 'acme_api', source: join(api, '.sonarlint', 'connectedMode.json'), organization: 'acme' });
  });

  it('stops at the repository root and reports several projects as ambiguous', () => {
    assert.equal(detectProject(bare), undefined);
    const d = detectFromDirs([shop, api]);
    assert.ok('ambiguous' in d && d.ambiguous.map((p) => p.key).join() === 'acme:shop,acme_api');
    const same = detectFromDirs([shop, join(shop, 'src')]);
    assert.ok('project' in same && same.project.key === 'acme:shop');
  });
});

const noDefault = { SONARQUBE_PROJECT: '' };
const issuesFake = () => fakeSonar({ '/api/issues/search': () => ({ total: 0, issues: [] }), '/api/system/status': () => ({ status: 'UP' }), '/api/authentication/validate': () => ({ valid: true }), '/api/navigation/global': () => ({}) });

describe('one configuration for many projects', () => {
  it('uses the project of SONARQUBE_PROJECT_DIR when no key is configured', async () => {
    const fake = issuesFake();
    const s = await connect({ fetch: fake.fetch, env: { ...noDefault, SONARQUBE_PROJECT_DIR: shop } });
    await s.call('sonar_search_issues');
    assert.equal(fake.last('/api/issues/search')!.params.get('componentKeys'), 'acme:shop');
    const info = await s.call('sonar_server_info');
    assert.deepEqual(info.project, { key: 'acme:shop', source: join(shop, 'sonar-project.properties') });
    await s.close();
  });

  it("prefers the client's workspace folders (roots) and follows changes to them", async () => {
    const fake = issuesFake();
    const s = await connect({ fetch: fake.fetch, env: { ...noDefault, SONARQUBE_PROJECT_DIR: bare }, roots: [api] });
    await s.call('sonar_search_issues');
    assert.equal(fake.last('/api/issues/search')!.params.get('componentKeys'), 'acme_api');

    await s.setRoots([shop, api]);
    await new Promise((r) => setTimeout(r, 20));
    assert.match(await s.callError('sonar_search_issues'), /Several projects are open: acme:shop .*acme_api/);
    await s.call('sonar_search_issues', { projectKey: 'acme_api' }); // explicit key always works

    await s.setRoots([shop]);
    await new Promise((r) => setTimeout(r, 20));
    await s.call('sonar_search_issues');
    assert.equal(fake.last('/api/issues/search')!.params.get('componentKeys'), 'acme:shop');
    await s.close();
  });

  it('explains where it looked when nothing is found', async () => {
    const s = await connect({ fetch: issuesFake().fetch, env: { ...noDefault, SONARQUBE_PROJECT_DIR: bare } });
    assert.match(await s.callError('sonar_search_issues'), new RegExp(`sonar-project\\.properties \\(looked in ${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));
    assert.deepEqual((await s.client.listResources()).resources, []);
    await s.close();
  });

  it('lists the detected project as a resource', async () => {
    const s = await connect({ fetch: issuesFake().fetch, env: { ...noDefault, SONARQUBE_PROJECT_DIR: shop } });
    assert.deepEqual((await s.client.listResources()).resources.map((r) => r.uri), ['sonarqube://projects/acme%3Ashop/health']);
    await s.close();
  });

  it('lets HTTP clients name their project with X-Sonarqube-Project', () => {
    const config = loadConfig({ ...baseEnv, ...noDefault });
    assert.equal(narrowConfig(config, undefined, undefined, 'acme:shop').defaultProject, 'acme:shop');
    assert.throws(() => narrowConfig(config, undefined, undefined, 'bad key; rm'), /project key/);
  });

  it('CLI picks the project from the folder it runs in', async () => {
    const fake = issuesFake();
    let out = '';
    const code = await runCli(['issues', '--json'], { out: (s) => (out += s), err: () => {} }, { ...baseEnv, ...noDefault, SONARQUBE_PROJECT_DIR: api }, { fetch: fake.fetch });
    assert.equal(code, 0);
    assert.equal(fake.last('/api/issues/search')!.params.get('componentKeys'), 'acme_api');
    assert.equal(JSON.parse(out).result.total, 0);
  });

  it('SONARQUBE_ENABLE_ANALYSIS adds the analysis toolset, rooted at the project folder', () => {
    const c = loadConfig({ SONARQUBE_ENABLE_ANALYSIS: 'true', SONARQUBE_PROJECT_DIR: shop });
    assert.ok(c.toolsets.has('analysis') && c.toolsets.has('issues'));
    assert.deepEqual(c.analysis.roots, [shop]);
  });
});
