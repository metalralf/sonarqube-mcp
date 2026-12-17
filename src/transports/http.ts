import { timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { TOOLSETS, type Config, type Toolset } from '../config.ts';
import type { Logger } from '../logger.ts';
import { bearerToken, requestPath } from '../text.ts';
import { VERSION, startServer, type ServerDeps } from '../server.ts';

const MAX_BODY = 1024 * 1024;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];
const CORS_HEADERS = 'content-type, authorization, mcp-session-id, mcp-protocol-version, last-event-id, x-sonarqube-toolsets, x-sonarqube-read-only, x-sonarqube-project';

export interface HttpServerHandle {
  server: Server;
  url: string;
  close(): Promise<void>;
}

function hostnameOf(hostHeader: string | undefined): string | undefined {
  if (!hostHeader) return undefined;
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return undefined;
  }
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function rpcError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) {
  json(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null }, headers);
}

/**
 * Lets a client ask for fewer tools than the server offers, per request:
 * X-Sonarqube-Toolsets: issues,rules  and/or  X-Sonarqube-Read-Only: true.
 * Headers can only narrow the server's configuration, never widen it.
 */
export function narrowConfig(
  config: Config,
  toolsetsHeader: string | string[] | undefined,
  readOnlyHeader: string | string[] | undefined,
  projectHeader?: string | string[] | undefined,
): Config {
  const ts = Array.isArray(toolsetsHeader) ? toolsetsHeader.join(',') : toolsetsHeader;
  const ro = Array.isArray(readOnlyHeader) ? readOnlyHeader[0] : readOnlyHeader;
  const project = (Array.isArray(projectHeader) ? projectHeader[0] : projectHeader)?.trim();
  if (project !== undefined && !/^[\w.:-]{1,400}$/.test(project)) throw new Error('X-Sonarqube-Project must be a project key (letters, digits, - _ . :).');
  if (project) config = { ...config, defaultProject: project };
  if (!ts && !ro) return config;
  let toolsets = config.toolsets;
  if (ts) {
    const wanted = ts.split(',').map((t) => t.trim()).filter(Boolean);
    const unknown = wanted.filter((t) => !(TOOLSETS as readonly string[]).includes(t));
    if (unknown.length) throw new Error(`Unknown toolset(s) in X-Sonarqube-Toolsets: ${unknown.join(', ')}. Valid: ${TOOLSETS.join(', ')}`);
    toolsets = new Set(wanted.filter((t): t is Toolset => config.toolsets.has(t as Toolset)));
  }
  const readOnly = config.readOnly || /^(true|1|yes)$/i.test(ro ?? '');
  return { ...config, toolsets, readOnly, enableWrites: config.enableWrites && !readOnly };
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Parse error: body must be JSON'), { status: 400 });
  }
}

/**
 * Streamable HTTP transport (MCP 2025-03-26+), stateless: every POST gets a fresh server instance,
 * which keeps the server horizontally scalable and free of session bookkeeping.
 */
export async function startHttpServer(config: Config, logger: Logger, deps: ServerDeps = {}): Promise<HttpServerHandle> {
  const { host, port, authToken, allowedOrigins } = config.http;
  const loopbackBind = LOOPBACK_HOSTS.includes(host);
  // DNS-rebinding protection: on a loopback bind, only accept loopback Host headers unless told otherwise.
  const allowedHosts = config.http.allowedHosts.length ? config.http.allowedHosts : loopbackBind ? LOOPBACK_HOSTS : [];

  const isLoopbackOrigin = (origin: string) => {
    const h = hostnameOf(origin.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''));
    return h !== undefined && LOOPBACK_HOSTS.includes(h);
  };
  /**
   * Origin checks stop a web page in the user's browser from driving the server (DNS rebinding).
   * - An explicit allowlist always wins.
   * - Loopback origins are always fine.
   * - On a non-loopback bind with bearer auth and no allowlist, other origins are accepted: the page
   *   would still need the token, and desktop clients (Electron, IDE webviews) send their own origins
   *   (cf. SonarSource/sonarqube-mcp-server#462).
   * - On a loopback bind without an allowlist, only loopback origins are accepted.
   */
  const originAllowed = (origin: string) => {
    if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) return true;
    if (allowedOrigins.length) return false;
    if (isLoopbackOrigin(origin)) return true;
    return !loopbackBind && Boolean(authToken);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const path = requestPath(req.url);

    if (allowedHosts.length) {
      const h = hostnameOf(req.headers.host);
      if (!h || !allowedHosts.includes(h)) return rpcError(res, 403, `Host "${req.headers.host ?? ''}" is not allowed.`);
    }

    const origin = req.headers.origin;
    const cors: Record<string, string> = {};
    if (origin) {
      if (!originAllowed(origin)) return rpcError(res, 403, `Origin "${origin}" is not allowed. Set SONARQUBE_HTTP_ALLOWED_ORIGINS.`);
      Object.assign(cors, {
        'access-control-allow-origin': origin,
        'access-control-allow-headers': CORS_HEADERS,
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-expose-headers': 'mcp-session-id, mcp-protocol-version',
        vary: 'Origin',
      });
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }

    if (path === '/healthz' || path === '/health') {
      return json(res, 200, { status: 'ok', version: VERSION }, cors);
    }
    if (path !== '/mcp') return json(res, 404, { error: 'Not found. The MCP endpoint is /mcp.' }, cors);

    if (authToken) {
      const given = bearerToken(req.headers.authorization);
      if (!given || !sameSecret(given, authToken)) {
        return rpcError(res, 401, 'Unauthorized: send "Authorization: Bearer <SONARQUBE_MCP_AUTH_TOKEN>".', {
          ...cors,
          'www-authenticate': 'Bearer realm="sonarqube-mcp"',
        });
      }
    }

    if (req.method !== 'POST') {
      // Stateless server: no standalone SSE stream and no sessions to delete.
      return rpcError(res, 405, 'Method not allowed. This server is stateless; use POST.', { ...cors, allow: 'POST, OPTIONS' });
    }

    let body: unknown;
    try {
      body = await readBody(req);
    } catch (err) {
      const status = (err as { status?: number }).status ?? 400;
      return json(res, status, { jsonrpc: '2.0', error: { code: -32700, message: (err as Error).message }, id: null }, cors);
    }

    let requestConfig = config;
    try {
      requestConfig = narrowConfig(config, req.headers['x-sonarqube-toolsets'], req.headers['x-sonarqube-read-only'], req.headers['x-sonarqube-project']);
    } catch (err) {
      return json(res, 400, { jsonrpc: '2.0', error: { code: -32602, message: (err as Error).message }, id: null }, cors);
    }

    for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const mcp = await startServer(requestConfig, transport, { ...deps, logger });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    await transport.handleRequest(req, res, body);
  };

  const server = createHttpServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      logger.error(`HTTP request failed: ${err instanceof Error ? err.stack : String(err)}`);
      if (!res.headersSent) rpcError(res, 500, 'Internal server error');
      else res.end();
    });
  });
  server.requestTimeout = 0; // analyses and slow SonarQube calls can take minutes; SonarClient has its own timeout.

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const shownHost = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address;
  const url = `http://${shownHost}:${addr.port}/mcp`;
  logger.info(`Streamable HTTP endpoint listening on ${url}${authToken ? ' (bearer auth on)' : ' (NO AUTH, loopback only)'}`);

  return {
    server,
    url,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
