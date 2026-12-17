import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { pathToFileURL } from 'node:url';
import type { ExecFn } from '../src/analysis/scanner.ts';
import { loadConfig } from '../src/config.ts';
import { startServer } from '../src/server.ts';

export interface Call {
  method: string;
  path: string;
  params: URLSearchParams;
  headers: Record<string, string>;
}

export type Route = (params: URLSearchParams, call: Call) => unknown | { status: number; body?: unknown; headers?: Record<string, string> };

export const reply = (status: number, body?: unknown, headers?: Record<string, string>) => ({ __reply: true, status, body, headers });

/** A fake SonarQube Web API: routes are keyed by "METHOD /path" or just "/path" (GET). */
export function fakeSonar(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const params = method === 'POST' ? new URLSearchParams(String(init?.body ?? '')) : url.searchParams;
    const call: Call = { method, path: url.pathname, params, headers: (init?.headers ?? {}) as Record<string, string> };
    calls.push(call);
    const route = routes[`${method} ${url.pathname}`] ?? (method === 'GET' ? routes[url.pathname] : undefined);
    if (!route) return new Response(JSON.stringify({ errors: [{ msg: `no fake for ${method} ${url.pathname}` }] }), { status: 404 });
    const out = route(params, call) as { __reply?: boolean; status: number; body?: unknown; headers?: Record<string, string> };
    if (out && out.__reply) {
      return new Response(out.body === undefined ? '' : JSON.stringify(out.body), { status: out.status, headers: out.headers });
    }
    return new Response(out === undefined ? '' : JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetch: fetchFn, calls, last: (path: string) => calls.filter((c) => c.path === path).at(-1) };
}

export const baseEnv = {
  SONARQUBE_URL: 'http://sonar.test',
  SONARQUBE_TOKEN: 'squ_test',
  SONARQUBE_PROJECT: 'demo',
  SONARQUBE_TIMEOUT_MS: '1000',
};

export async function connect(opts: { env?: Record<string, string>; fetch: typeof fetch; exec?: ExecFn; roots?: string[] }) {
  const config = loadConfig({ ...baseEnv, ...opts.env });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await startServer(config, serverTransport, { fetch: opts.fetch, ...(opts.exec ? { exec: opts.exec } : {}) });
  // A client that shares workspace folders (MCP roots), when the test asks for one.
  let roots = opts.roots;
  const client = new Client({ name: 'test', version: '0' }, roots ? { capabilities: { roots: { listChanged: true } } } : {});
  if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: (roots ?? []).map((r) => ({ uri: pathToFileURL(r).href })) }));
  await client.connect(clientTransport);

  return {
    client,
    config,
    async call<T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      if (res.isError) throw new Error((res.content[0] as { text: string }).text);
      return res.structuredContent as T;
    },
    async callError(name: string, args: Record<string, unknown> = {}): Promise<string> {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      if (!res.isError) throw new Error(`expected ${name} to fail, got ${JSON.stringify(res.structuredContent)}`);
      return (res.content[0] as { text: string }).text;
    },
    async setRoots(next: string[]) {
      roots = next;
      await client.sendRootsListChanged();
    },
    close: () => client.close(),
  };
}
