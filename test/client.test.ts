import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SonarApiError, SonarClient } from '../src/sonar/client.ts';
import { fakeSonar, reply } from './helpers.ts';

describe('SonarClient', () => {
  it('sends bearer auth by default and basic when asked', async () => {
    const fake = fakeSonar({ '/api/x': () => ({ ok: 1 }) });
    await new SonarClient({ url: 'http://s', token: 'tok', fetch: fake.fetch }).get('/api/x');
    assert.equal(fake.calls[0]?.headers.authorization, 'Bearer tok');
    await new SonarClient({ url: 'http://s', token: 'tok', authScheme: 'basic', fetch: fake.fetch }).get('/api/x');
    assert.equal(fake.calls[1]?.headers.authorization, `Basic ${Buffer.from('tok:').toString('base64')}`);
  });

  it('goes anonymous without a token and drops empty params', async () => {
    const fake = fakeSonar({ '/api/x': () => ({}) });
    await new SonarClient({ url: 'http://s/', token: undefined, fetch: fake.fetch }).get('/api/x', { a: 'v', b: undefined, c: '', d: [], e: ['1', '2'] });
    assert.equal(fake.calls[0]?.headers.authorization, undefined);
    assert.equal(fake.calls[0]?.params.toString(), 'a=v&e=1%2C2');
  });

  it('posts form-encoded bodies', async () => {
    const fake = fakeSonar({ 'POST /api/y': () => undefined });
    const res = await new SonarClient({ url: 'http://s', token: 't', fetch: fake.fetch }).post('/api/y', { issue: 'K', transition: 'accept' });
    assert.equal(res, undefined);
    assert.equal(fake.calls[0]?.params.get('transition'), 'accept');
  });

  it('retries GETs on 503 but never POSTs', async () => {
    let n = 0;
    const fake = fakeSonar({
      '/api/x': () => (++n < 3 ? reply(503) : { ok: true }),
      'POST /api/y': () => reply(503),
    });
    const client = new SonarClient({ url: 'http://s', token: 't', fetch: fake.fetch, retries: 2 });
    assert.deepEqual(await client.get('/api/x'), { ok: true });
    assert.equal(n, 3);
    await assert.rejects(client.post('/api/y'), (e: SonarApiError) => e.status === 503);
    assert.equal(fake.calls.filter((c) => c.path === '/api/y').length, 1);
  });

  it('turns API errors into messages with hints', async () => {
    const fake = fakeSonar({
      '/api/hotspots/search': () => reply(403, { errors: [{ msg: 'Insufficient privileges' }] }),
      '/api/issues/search': () => reply(401),
    });
    const client = new SonarClient({ url: 'http://s', token: 't', fetch: fake.fetch });
    await assert.rejects(client.get('/api/hotspots/search'), (e: SonarApiError) => {
      assert.match(e.message, /403.*Insufficient privileges/);
      assert.match(e.hint ?? '', /user token/);
      return true;
    });
    await assert.rejects(client.get('/api/issues/search'), (e: SonarApiError) => /SONARQUBE_TOKEN/.test(e.hint ?? ''));
  });

  it('reports unreachable servers with status 0', async () => {
    const failing = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const client = new SonarClient({ url: 'http://down', token: 't', fetch: failing, retries: 0 });
    await assert.rejects(client.get('/api/x'), (e: SonarApiError) => e.status === 0 && /Cannot reach SonarQube at http:\/\/down/.test(e.message));
  });

  it('falls back from Bearer to Basic for SonarQube before 10.0, and remembers it', async () => {
    const fake = fakeSonar({ '/api/x': (_p, call) => (call.headers.authorization?.startsWith('Basic ') ? { ok: true } : reply(401)) });
    const url = 'http://old-sonar';
    assert.deepEqual(await new SonarClient({ url, token: 'old', fetch: fake.fetch }).get('/api/x'), { ok: true });
    assert.deepEqual(fake.calls.map((c) => c.headers.authorization?.split(' ')[0]), ['Bearer', 'Basic']);
    // A new client for the same server and token (as in HTTP mode) goes straight to Basic.
    await new SonarClient({ url, token: 'old', fetch: fake.fetch }).get('/api/x');
    assert.equal(fake.calls.at(-1)?.headers.authorization?.split(' ')[0], 'Basic');
    assert.equal(fake.calls.length, 3);
  });

  it('reports a bad token once both schemes fail', async () => {
    const fake = fakeSonar({ '/api/x': () => reply(401) });
    await assert.rejects(new SonarClient({ url: 'http://s2', token: 'bad', fetch: fake.fetch }).get('/api/x'), (e: SonarApiError) => e.status === 401);
    assert.equal(fake.calls.length, 2);
  });

  it('recovers after SonarQube restarts', async () => {
    let up = false;
    const flaky = (async (input: string | URL | Request) => {
      if (!up) throw new TypeError('fetch failed: ECONNREFUSED');
      return new Response(JSON.stringify({ ok: String(input) }), { status: 200 });
    }) as typeof fetch;
    const client = new SonarClient({ url: 'http://s3', token: 't', fetch: flaky, retries: 0 });
    await assert.rejects(client.get('/api/x'), /Cannot reach SonarQube/);
    up = true;
    assert.deepEqual(await client.get('/api/x'), { ok: 'http://s3/api/x' });
  });

  it('builds UI links', () => {
    const client = new SonarClient({ url: 'http://s', token: 't' });
    assert.equal(client.link('/dashboard', { id: 'p', branch: undefined }), 'http://s/dashboard?id=p');
  });
});
