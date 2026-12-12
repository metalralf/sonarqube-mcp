import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, DEFAULT_TOOLSETS, loadConfig } from '../src/config.ts';

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig({});
    assert.equal(c.url, 'http://localhost:9000');
    assert.equal(c.transport, 'stdio');
    assert.equal(c.authScheme, 'bearer');
    assert.equal(c.readOnly, false);
    assert.deepEqual([...c.toolsets], [...DEFAULT_TOOLSETS]);
    assert.equal(c.toolsets.has('analysis'), false, 'analysis is opt-in');
  });

  it('treats empty strings as unset and trims the URL', () => {
    const c = loadConfig({ SONARQUBE_URL: 'https://sonar.example.com///', SONARQUBE_PROJECT: '', SONARQUBE_TOOLSETS: '' });
    assert.equal(c.url, 'https://sonar.example.com');
    assert.equal(c.defaultProject, undefined);
  });

  it('parses toolsets, read-only and organization aliases', () => {
    const c = loadConfig({ SONARQUBE_TOOLSETS: 'issues, rules', SONARQUBE_READ_ONLY: 'true', SONARQUBE_ORGANIZATION: 'acme' });
    assert.deepEqual([...c.toolsets], ['issues', 'rules']);
    assert.equal(c.readOnly, true);
    assert.equal(c.organization, 'acme');
    assert.equal(loadConfig({ SONARQUBE_ORG: 'new', SONARQUBE_ORGANIZATION: 'old' }).organization, 'new');
  });

  it('rejects unknown toolsets, bad URLs and bad numbers', () => {
    assert.throws(() => loadConfig({ SONARQUBE_TOOLSETS: 'issues,nope' }), /Unknown toolset.*nope/);
    assert.throws(() => loadConfig({ SONARQUBE_URL: 'not a url' }), ConfigError);
    assert.throws(() => loadConfig({ SONARQUBE_URL: 'ftp://x' }), ConfigError);
    assert.throws(() => loadConfig({ SONARQUBE_TIMEOUT_MS: 'abc' }), /SONARQUBE_TIMEOUT_MS/);
  });

  it('requires an auth token for HTTP unless explicitly allowed on loopback', () => {
    assert.throws(() => loadConfig({ SONARQUBE_TRANSPORT: 'http' }), /SONARQUBE_MCP_AUTH_TOKEN/);
    assert.equal(loadConfig({ SONARQUBE_TRANSPORT: 'http', SONARQUBE_MCP_AUTH_TOKEN: 's3cret' }).http.authToken, 's3cret');
    assert.equal(loadConfig({ SONARQUBE_TRANSPORT: 'http', SONARQUBE_HTTP_ALLOW_NO_AUTH: 'true' }).http.allowNoAuth, true);
    assert.throws(
      () => loadConfig({ SONARQUBE_TRANSPORT: 'http', SONARQUBE_HTTP_ALLOW_NO_AUTH: 'true', SONARQUBE_HTTP_HOST: '0.0.0.0' }),
      /loopback/,
    );
  });

  it('refuses the analysis toolset over HTTP', () => {
    assert.throws(
      () => loadConfig({ SONARQUBE_TRANSPORT: 'http', SONARQUBE_MCP_AUTH_TOKEN: 'x', SONARQUBE_TOOLSETS: 'analysis' }),
      /analysis.*HTTP/,
    );
  });
});
