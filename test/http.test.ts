import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { silentLogger } from '../src/logger.ts';
import { startHttpServer, type HttpServerHandle } from '../src/transports/http.ts';
import { baseEnv, fakeSonar } from './helpers.ts';

const TOKEN = 'mcp-secret-token';
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } };

describe('Streamable HTTP transport', () => {
  let http: HttpServerHandle;
  const fake = fakeSonar({ '/api/system/status': () => ({ status: 'UP', version: '2025.1' }), '/api/authentication/validate': () => ({ valid: true }) });

  before(async () => {
    const config = loadConfig({ ...baseEnv, SONARQUBE_TRANSPORT: 'http', SONARQUBE_HTTP_PORT: '0', SONARQUBE_MCP_AUTH_TOKEN: TOKEN });
    http = await startHttpServer(config, silentLogger, { fetch: fake.fetch });
  });
  after(() => http.close());

  const post = (body: unknown, extra: Record<string, string> = {}) =>
    fetch(http.url, { method: 'POST', headers: { ...headers, authorization: `Bearer ${TOKEN}`, ...extra }, body: JSON.stringify(body) });

  it('serves a health check without auth', async () => {
    const res = await fetch(http.url.replace('/mcp', '/healthz'));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { status: string }).status, 'ok');
  });

  it('rejects missing or wrong bearer tokens', async () => {
    const none = await fetch(http.url, { method: 'POST', headers, body: JSON.stringify(init) });
    assert.equal(none.status, 401);
    assert.match(none.headers.get('www-authenticate') ?? '', /Bearer/);
    const wrong = await post(init, { authorization: 'Bearer nope' });
    assert.equal(wrong.status, 401);
  });

  it('rejects foreign origins and hosts (DNS rebinding protection)', async () => {
    assert.equal((await post(init, { origin: 'https://evil.example' })).status, 403);
    const localOrigin = await post(init, { origin: 'http://localhost:6274' });
    assert.equal(localOrigin.status, 200);
    assert.equal(localOrigin.headers.get('access-control-allow-origin'), 'http://localhost:6274');
    // fetch() ignores a custom Host header, so use node:http to simulate a rebinding attack.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(http.url, { method: 'POST', headers: { ...headers, authorization: `Bearer ${TOKEN}`, host: 'attacker.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end(JSON.stringify(init));
    });
    assert.equal(status, 403);
  });

  it('speaks MCP: initialize, list tools and call one', async () => {
    const initRes = await post(init);
    assert.equal(initRes.status, 200);
    const initBody = (await initRes.json()) as { result: { serverInfo: { name: string } } };
    assert.equal(initBody.result.serverInfo.name, 'sonarqube-mcp');

    const proto = { 'mcp-protocol-version': '2025-06-18' };
    const list = (await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, proto)).json()) as { result: { tools: { name: string }[] } };
    assert.ok(list.result.tools.some((t) => t.name === 'sonar_search_issues'));

    const call = (await (
      await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'sonar_server_info', arguments: {} } }, proto)
    ).json()) as { result: { structuredContent: { status: string } } };
    assert.equal(call.result.structuredContent.status, 'UP');
  });

  it('returns 405 for GET (stateless server) and 404 elsewhere', async () => {
    assert.equal((await fetch(http.url, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
    assert.equal((await fetch(http.url.replace('/mcp', '/tools'))).status, 404);
  });

  it('rejects malformed JSON', async () => {
    const res = await fetch(http.url, { method: 'POST', headers: { ...headers, authorization: `Bearer ${TOKEN}` }, body: '{oops' });
    assert.equal(res.status, 400);
  });
});
