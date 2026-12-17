import { createHash } from 'node:crypto';
import type { Logger } from '../logger.ts';
import { trimTrailingSlashes } from '../text.ts';
import { silentLogger } from '../logger.ts';

export type Params = Record<string, string | number | boolean | readonly string[] | undefined | null>;

export interface SonarClientOptions {
  url: string;
  token: string | undefined;
  authScheme?: 'bearer' | 'basic';
  organization?: string | undefined;
  timeoutMs?: number;
  retries?: number;
  fetch?: typeof fetch;
  logger?: Logger;
  userAgent?: string;
}

/** An error returned by the SonarQube Web API, with a hint an agent can act on. */
export class SonarApiError extends Error {
  override name = 'SonarApiError';
  readonly status: number;
  readonly path: string;
  readonly hint: string | undefined;

  constructor(status: number, path: string, message: string, hint?: string) {
    super(message);
    this.status = status;
    this.path = path;
    this.hint = hint;
  }
}

const RETRYABLE = new Set([429, 502, 503, 504]);

/**
 * SonarQube before 10.0 only accepts tokens as the Basic-auth user name. When a Bearer request
 * gets a 401 we retry once with Basic and remember what worked for this server and token, so a
 * client built per HTTP request does not pay the extra round trip again.
 */
const schemeMemory = new Map<string, 'bearer' | 'basic'>();
const memoryKey = (url: string, token: string) => `${url}|${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;

function hintFor(status: number, path: string): string | undefined {
  if (status === 401) return 'The SonarQube token is missing, invalid or expired. Create a user token (My Account → Security) and set SONARQUBE_TOKEN.';
  if (status === 403 && path.startsWith('/api/hotspots'))
    return 'Security hotspots need a user token (squ_...) with Browse permission; analysis tokens (sqp_/sqa_) cannot read them.';
  if (status === 403) return 'The token lacks permission for this operation on this project.';
  if (status === 404) return 'Not found. Check the project/component key (use sonar_list_projects) and branch/pull request.';
  return undefined;
}

function encodeParams(params: Params): URLSearchParams {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      if (v.length) q.set(k, v.join(','));
    } else {
      q.set(k, String(v));
    }
  }
  return q;
}

export class SonarClient {
  readonly baseUrl: string;
  readonly organization: string | undefined;
  readonly #token: string | undefined;
  #scheme: 'bearer' | 'basic';
  readonly #schemeFixed: boolean;
  readonly #timeoutMs: number;
  readonly #retries: number;
  readonly #fetch: typeof fetch;
  readonly #log: Logger;
  readonly #userAgent: string;

  constructor(opts: SonarClientOptions) {
    this.baseUrl = trimTrailingSlashes(opts.url);
    this.organization = opts.organization;
    this.#token = opts.token;
    // "basic" is used as-is; "bearer" (the default) may fall back to basic for old servers.
    this.#schemeFixed = opts.authScheme === 'basic';
    this.#scheme = this.#schemeFixed ? 'basic' : opts.token ? (schemeMemory.get(memoryKey(this.baseUrl, opts.token)) ?? 'bearer') : 'bearer';
    this.#timeoutMs = opts.timeoutMs ?? 30_000;
    this.#retries = opts.retries ?? 2;
    this.#fetch = opts.fetch ?? globalThis.fetch;
    this.#log = opts.logger ?? silentLogger;
    this.#userAgent = opts.userAgent ?? 'sonarqube-mcp';
  }

  get hasToken(): boolean {
    return Boolean(this.#token);
  }

  /** Build a link to the SonarQube UI. */
  link(path: string, params: Params = {}): string {
    const q = encodeParams(params).toString();
    return `${this.baseUrl}${path}${q ? `?${q}` : ''}`;
  }

  async get<T = unknown>(path: string, params: Params = {}, opts: { auth?: boolean } = {}): Promise<T> {
    return this.#request<T>('GET', path, params, opts.auth ?? true);
  }

  async post<T = unknown>(path: string, params: Params = {}): Promise<T> {
    return this.#request<T>('POST', path, params, true);
  }

  #headers(auth: boolean): Record<string, string> {
    const h: Record<string, string> = { accept: 'application/json', 'user-agent': this.#userAgent };
    if (auth && this.#token) {
      h.authorization =
        this.#scheme === 'basic' ? `Basic ${Buffer.from(`${this.#token}:`).toString('base64')}` : `Bearer ${this.#token}`;
    }
    return h;
  }

  async #request<T>(method: 'GET' | 'POST', path: string, params: Params, auth: boolean): Promise<T> {
    // Without a token requests go out anonymously, which is enough for public projects (e.g. on SonarQube Cloud).
    const query = encodeParams(params);
    const url = method === 'GET' && [...query].length ? `${this.baseUrl}${path}?${query}` : `${this.baseUrl}${path}`;
    let headers = this.#headers(auth);
    let body: string | undefined;
    if (method === 'POST') {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = query.toString();
    }

    // Only GETs are retried: a POST transition that timed out may already have been applied.
    const attempts = method === 'GET' ? this.#retries + 1 : 1;
    let lastError: unknown;
    let triedBasic = false;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let res: Response;
      try {
        this.#log.debug(`${method} ${path}${method === 'GET' && [...query].length ? `?${query}` : ''}`);
        res = await this.#fetch(url, { method, headers, body, signal: AbortSignal.timeout(this.#timeoutMs) });
      } catch (err) {
        lastError = err;
        if (attempt < attempts) {
          await sleep(backoff(attempt));
          continue;
        }
        const reason = err instanceof Error ? (err.name === 'TimeoutError' ? `timed out after ${this.#timeoutMs} ms` : err.message) : String(err);
        throw new SonarApiError(0, path, `Cannot reach SonarQube at ${this.baseUrl}: ${reason}`, 'Check SONARQUBE_URL and that the server is running and reachable.');
      }

      if (RETRYABLE.has(res.status) && attempt < attempts) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await res.body?.cancel();
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 10_000) : backoff(attempt));
        continue;
      }

      if (res.status === 401 && auth && this.#token && this.#scheme === 'bearer' && !this.#schemeFixed && !triedBasic) {
        await res.body?.cancel();
        triedBasic = true;
        this.#scheme = 'basic';
        headers = { ...this.#headers(auth), ...(headers['content-type'] ? { 'content-type': headers['content-type'] } : {}) };
        this.#log.info('Bearer token rejected; retrying with Basic auth (SonarQube before 10.0).');
        attempt--; // the fallback does not use up a retry
        continue;
      }
      if (triedBasic && res.ok && this.#token) schemeMemory.set(memoryKey(this.baseUrl, this.#token), 'basic');
      if (triedBasic && res.status === 401) this.#scheme = 'bearer'; // neither worked: the token itself is bad

      const text = await res.text();
      if (!res.ok) {
        throw new SonarApiError(res.status, path, `SonarQube ${res.status} on ${path}: ${extractErrors(text) || res.statusText}`, hintFor(res.status, path));
      }
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        return text as T;
      }
    }
    throw lastError;
  }
}

function extractErrors(text: string): string {
  try {
    const j = JSON.parse(text) as { errors?: { msg?: string }[]; message?: string };
    if (Array.isArray(j.errors)) return j.errors.map((e) => e.msg).filter(Boolean).join('; ');
    if (typeof j.message === 'string') return j.message;
  } catch {
    /* not JSON */
  }
  return text.slice(0, 300);
}

const backoff = (attempt: number) => 250 * 2 ** (attempt - 1);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
