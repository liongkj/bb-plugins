import { PluginCliError } from '@get-bb/plugin-sdk';
import { z } from 'zod';

/**
 * Minimal Cloudflare REST client for the plugin server. The token lives only in the request
 * header: it is never stored on the error, never echoed in a message, and every string built
 * from a response or a network failure passes through `redact` before it leaves this module.
 * Contracts: Cloudflare's OpenAPI schema and developers.cloudflare.com (see
 * skills/cloudflare-think/references/cloudflare-account.md). UNVERIFIED-LIVE.
 */

export const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';
export const TOKEN_DASHBOARD_URL = 'https://dash.cloudflare.com/profile/api-tokens';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_RETRY_AFTER_MS = 10_000;
const BASE_BACKOFF_MS = 500;
const MAX_MESSAGE_CHARS = 500;
const MAX_ERRORS_KEPT = 5;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** One HTTP exchange with the Cloudflare API, however it travels (directly, or inside the MCP server's execute tool). */
export type TransportRequest = { method: 'GET' | 'POST'; path: string; query: URLSearchParams; body?: unknown; signal: AbortSignal };
export type TransportResponse = { status: number; statusText: string; retryAfter: string | null; text: string };

/**
 * How requests reach api.cloudflare.com. `token`: an API token in the Authorization header (RestTransport).
 * `login`: the OAuth login, whose token is only valid at mcp.cloudflare.com/mcp, so requests run through that
 * server's `execute` tool (mcp-transport.ts). A transport throws CloudflareApiError for its own failures
 * (login expired, missing scope); a plain Error means a network failure and is retried like one.
 */
export interface CloudflareTransport {
  readonly auth: AuthMethod;
  readonly tokenKind: TokenKind;
  send(request: TransportRequest): Promise<TransportResponse>;
  /** Every credential value to scrub from messages (current access and refresh tokens). */
  secrets(): string[];
}

export type AuthMethod = 'token' | 'login';

export type ClientOptions = {
  /** An API token (RestTransport), or a ready transport. */
  token?: string;
  transport?: CloudflareTransport;
  fetch?: FetchLike;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  /** A 429 whose Retry-After exceeds this is not waited out: the global lockout is 5 minutes. */
  maxRetryAfterMs?: number;
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
};

export type TokenKind = 'user' | 'account' | 'global-key' | 'oauth' | 'unknown';

export type CloudflareErrorKind =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'server'
  | 'bad_request'
  | 'api'
  | 'invalid_response'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'invalid_token';

export type CloudflareErrorItem = { code: number | null; message: string };

const CODE_BY_KIND: Record<CloudflareErrorKind, string> = {
  unauthorized: 'cloudflare_unauthorized',
  forbidden: 'cloudflare_forbidden',
  not_found: 'cloudflare_not_found',
  rate_limited: 'cloudflare_rate_limited',
  server: 'cloudflare_unavailable',
  bad_request: 'cloudflare_bad_request',
  api: 'cloudflare_error',
  invalid_response: 'cloudflare_invalid_response',
  network: 'cloudflare_network',
  timeout: 'cloudflare_timeout',
  aborted: 'cloudflare_aborted',
  invalid_token: 'cloudflare_invalid_token',
};

export class CloudflareApiError extends Error {
  readonly kind: CloudflareErrorKind;
  readonly status: number | null;
  readonly codes: number[];
  readonly errors: CloudflareErrorItem[];
  readonly hint: string | undefined;
  readonly retryAfterMs: number | null;
  /** Method and path (no query, no host); safe to show. */
  readonly endpoint: string | null;
  /** Why a login step failed (the OAuth error kind, or `access_denied`); null for API errors. */
  readonly reason: string | null;

  constructor(init: {
    kind: CloudflareErrorKind;
    message: string;
    status?: number | null;
    errors?: CloudflareErrorItem[];
    hint?: string;
    retryAfterMs?: number | null;
    endpoint?: string | null;
    reason?: string | null;
  }) {
    super(init.message);
    this.name = 'CloudflareApiError';
    this.kind = init.kind;
    this.status = init.status ?? null;
    this.errors = init.errors ?? [];
    this.codes = this.errors.map((e) => e.code).filter((c): c is number => c !== null);
    this.hint = init.hint;
    this.retryAfterMs = init.retryAfterMs ?? null;
    this.endpoint = init.endpoint ?? null;
    this.reason = init.reason ?? null;
  }

  get cliCode(): string {
    return CODE_BY_KIND[this.kind];
  }
}

export function toPluginCliError(error: unknown): unknown {
  if (!(error instanceof CloudflareApiError)) return error;
  return new PluginCliError(error.message, { code: error.cliCode, hint: error.hint });
}

// ---------------------------------------------------------------------------------------------
// Envelope

const errorItem = z
  .object({
    code: z.number().optional(),
    message: z.string().optional(),
    detail: z.string().optional(),
  })
  .passthrough();

/** Core, Observability and Agent Memory envelopes differ (no `code`/`result` on Observability errors). */
const envelope = z
  .object({
    success: z.boolean(),
    errors: z.array(errorItem).optional().default([]),
    messages: z.array(z.unknown()).optional().default([]),
    result: z.unknown().optional(),
    result_info: z.unknown().optional(),
  })
  .passthrough();

export type ApiResponse<T, I> = { result: T; resultInfo: I | undefined; status: number };

// ---------------------------------------------------------------------------------------------
// Redaction

const TOKEN_PATTERN = /\b(cfut|cfat|cfk|cfoat)_[A-Za-z0-9_-]{8,}/g;
const BEARER_PATTERN = /Bearer\s+[^\s"',]+/gi;

export function redact(text: string, secrets: string | readonly (string | undefined)[] | undefined): string {
  let out = text;
  for (const secret of typeof secrets === 'string' ? [secrets] : secrets ?? []) {
    if (secret && secret.length >= 4) out = out.split(secret).join('[redacted]');
  }
  return out.replace(BEARER_PATTERN, 'Bearer [redacted]').replace(TOKEN_PATTERN, '[redacted]');
}

export function clipText(text: string, max = MAX_MESSAGE_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Bearer tokens are printable ASCII without spaces; anything else would also break the header. */
export const TOKEN_SHAPE = /^[\x21-\x7e]{20,1024}$/;

export function tokenKindOf(token: string): TokenKind {
  if (token.startsWith('cfut_')) return 'user';
  if (token.startsWith('cfat_')) return 'account';
  if (token.startsWith('cfk_')) return 'global-key';
  if (token.startsWith('cfoat_')) return 'oauth';
  return 'unknown';
}

export const ACCOUNT_ID = /^[0-9a-f]{32}$/i;

export function assertAccountId(accountId: string): string {
  if (!ACCOUNT_ID.test(accountId)) {
    throw new CloudflareApiError({
      kind: 'bad_request',
      message: 'account id must be 32 hex characters',
      hint: 'Copy it from the Cloudflare dashboard URL (dash.cloudflare.com/<account id>) or `bb think connect status`.',
    });
  }
  return accountId.toLowerCase();
}

// ---------------------------------------------------------------------------------------------
// Request plumbing

export type QueryValue = string | number | boolean | undefined | null;

export type RequestOptions<T> = {
  method?: 'GET' | 'POST';
  query?: Record<string, QueryValue>;
  body?: unknown;
  /** zod schema for `result`. */
  schema: z.ZodType<T>;
  signal?: AbortSignal;
  /** Permission names (any one suffices) used to word the 403 hint. */
  permission?: string;
  /** Retry 5xx. 429 is always retried (the request was not processed); 5xx only when safe. */
  idempotent?: boolean;
  /** Extra hint for 403/404 on this endpoint (e.g. private beta access). */
  accessHint?: string;
};

function defaultSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Retry-After is seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (value === null || value.trim() === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

function itemsOf(raw: z.infer<typeof errorItem>[], token: readonly string[]): CloudflareErrorItem[] {
  return raw.slice(0, MAX_ERRORS_KEPT).map((item) => ({
    code: typeof item.code === 'number' ? item.code : null,
    message: clipText(redact([item.message, item.detail].filter(Boolean).join(': ') || 'unknown error', token)),
  }));
}

function describe(items: CloudflareErrorItem[]): string {
  return items.map((item) => (item.code === null ? item.message : `${item.message} (code ${item.code})`)).join('; ');
}

export const LOGIN_COMMAND = 'bb think login';

function hintFor(status: number, items: CloudflareErrorItem[], options: { permission?: string; accessHint?: string }, auth: AuthMethod): string | undefined {
  if (auth === 'login') {
    if (status === 401) return `Cloudflare rejected the login for this call (expired or revoked at Cloudflare). Run \`${LOGIN_COMMAND}\` again.`;
    if (status === 403) {
      const need = options.permission ? `The login lacks the permission for this call; it needs one of: ${options.permission}. ` : 'The login lacks the permission for this call. ';
      return `${need}${options.accessHint ? `${options.accessHint} ` : ''}Run \`${LOGIN_COMMAND}\` again (add --memory for Agent Memory) and keep that permission selected on Cloudflare's consent page; \`bb think connect status\` shows what the login can do.`;
    }
  }
  if (status === 401) {
    const wrongType = items.some((item) => item.code === 1000);
    return wrongType
      ? 'Cloudflare rejected the token for this endpoint (code 1000): it is the wrong token type (user vs account token) for this check, expired, or revoked. '
        + `Create a new token at ${TOKEN_DASHBOARD_URL} and run \`bb think connect --token-stdin\` again.`
      : `The token is invalid, expired or revoked. Create a new one at ${TOKEN_DASHBOARD_URL} and reconnect with \`printf '%s' "$CF_API_TOKEN" | bb think connect --token-stdin\`.`;
  }
  if (status === 403) {
    const need = options.permission ? `The token lacks the permission for this call; grant one of: ${options.permission}. ` : 'The token lacks the permission for this call. ';
    return `${need}${options.accessHint ? `${options.accessHint} ` : ''}Edit the token at ${TOKEN_DASHBOARD_URL}; \`bb think connect status\` shows what it can do.`;
  }
  if (status === 404) return options.accessHint;
  if (status === 429) return auth === 'login'
    ? 'Cloudflare rate limit reached for this login. Wait and retry.'
    : 'Cloudflare rate limit reached (1200 requests per 5 minutes per token, then a 5-minute block). Wait and retry.';
  return undefined;
}

function kindFor(status: number): CloudflareErrorKind {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server';
  if (status >= 400) return 'bad_request';
  return 'api';
}

/** Sends requests with an API token in the Authorization header straight to api.cloudflare.com. */
export class RestTransport implements CloudflareTransport {
  readonly auth = 'token' as const;
  readonly #token: string;
  readonly #fetch: FetchLike;
  readonly #baseUrl: string;

  constructor(options: { token: string; fetch?: FetchLike; baseUrl?: string }) {
    const token = options.token.trim();
    if (!TOKEN_SHAPE.test(token)) {
      throw new CloudflareApiError({
        kind: 'invalid_token',
        message: 'the Cloudflare API token is malformed (expected 20+ printable characters without spaces)',
        hint: `Copy the token value shown once at creation (${TOKEN_DASHBOARD_URL}) and pipe it: printf '%s' "$CF_API_TOKEN" | bb think connect --token-stdin`,
      });
    }
    this.#token = token;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#baseUrl = (options.baseUrl ?? CLOUDFLARE_API_BASE).replace(/\/+$/, '');
  }

  get tokenKind(): TokenKind {
    return tokenKindOf(this.#token);
  }

  secrets(): string[] {
    return [this.#token];
  }

  async send(request: TransportRequest): Promise<TransportResponse> {
    const url = new URL(`${this.#baseUrl}${request.path}`);
    url.search = request.query.toString();
    const response = await this.#fetch(url.toString(), {
      method: request.method,
      headers: {
        Authorization: `Bearer ${this.#token}`,
        Accept: 'application/json',
        ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal: request.signal,
    });
    const retryAfter = response.headers.get('retry-after');
    let text = '';
    try {
      text = await response.text();
    } catch {
      if (request.signal.aborted) throw request.signal.reason;
    }
    return { status: response.status, statusText: response.statusText, retryAfter, text };
  }

  toJSON(): { auth: 'token' } {
    return { auth: 'token' };
  }
}

export class CloudflareClient {
  readonly #transport: CloudflareTransport;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #maxRetryAfterMs: number;
  readonly #sleep: (ms: number, signal: AbortSignal | undefined) => Promise<void>;

  constructor(options: ClientOptions) {
    if (options.transport) this.#transport = options.transport;
    else this.#transport = new RestTransport({ token: options.token ?? '', fetch: options.fetch, baseUrl: options.baseUrl });
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.#maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  get tokenKind(): TokenKind {
    return this.#transport.tokenKind;
  }

  get auth(): AuthMethod {
    return this.#transport.auth;
  }

  get transport(): CloudflareTransport {
    return this.#transport;
  }

  /** Never serialize the client (and with it the token). */
  toJSON(): { tokenKind: TokenKind; auth: AuthMethod } {
    return { tokenKind: this.tokenKind, auth: this.auth };
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `CloudflareClient { auth: '${this.auth}', tokenKind: '${this.tokenKind}' }`;
  }

  #secrets(): string[] {
    return this.#transport.secrets();
  }

  async request<T, I = unknown>(path: string, options: RequestOptions<T>): Promise<ApiResponse<T, I>> {
    const method = options.method ?? 'GET';
    const endpoint = `${method} ${path}`;
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== null) query.set(key, String(value));
    }
    const idempotent = options.idempotent ?? method === 'GET';
    const outer = options.signal;
    const via = this.auth === 'login' ? 'mcp.cloudflare.com (the Cloudflare MCP server)' : 'api.cloudflare.com';

    for (let attempt = 0; ; attempt++) {
      if (outer?.aborted) throw this.#aborted(endpoint);
      const timeout = AbortSignal.timeout(this.#timeoutMs);
      const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
      let response: TransportResponse;
      try {
        response = await this.#transport.send({ method, path, query, body: options.body, signal });
      } catch (error) {
        if (outer?.aborted) throw this.#aborted(endpoint);
        if (error instanceof CloudflareApiError) throw error;
        if (timeout.aborted) {
          if (idempotent && attempt < this.#maxRetries) {
            await this.#backoff(attempt, null, outer, endpoint);
            continue;
          }
          throw new CloudflareApiError({
            kind: 'timeout',
            message: `Cloudflare API ${endpoint} timed out after ${this.#timeoutMs}ms`,
            endpoint,
            hint: `Check network access to ${via} from the bb server, then retry.`,
          });
        }
        if (idempotent && attempt < this.#maxRetries) {
          await this.#backoff(attempt, null, outer, endpoint);
          continue;
        }
        const reason = error instanceof Error ? `${error.message}${error.cause instanceof Error ? ` (${error.cause.message})` : ''}` : String(error);
        throw new CloudflareApiError({
          kind: 'network',
          message: `Cloudflare API ${endpoint} failed: ${clipText(redact(reason, this.#secrets()))}`,
          endpoint,
          hint: `Check network access to ${via} from the bb server (proxy, DNS, firewall).`,
        });
      }

      const status = response.status;
      if (RETRYABLE_STATUS.has(status) && attempt < this.#maxRetries && (status === 429 || idempotent)) {
        const retryAfter = parseRetryAfter(response.retryAfter);
        if (status !== 429 || retryAfter === null || retryAfter <= this.#maxRetryAfterMs) {
          await this.#backoff(attempt, retryAfter, outer, endpoint);
          continue;
        }
      }
      return this.#parse<T, I>(response, endpoint, options);
    }
  }

  async #backoff(attempt: number, retryAfterMs: number | null, signal: AbortSignal | undefined, endpoint: string): Promise<void> {
    const wait = retryAfterMs ?? BASE_BACKOFF_MS * 2 ** attempt;
    try {
      await this.#sleep(Math.min(wait, this.#maxRetryAfterMs), signal);
    } catch {
      throw this.#aborted(endpoint);
    }
  }

  #aborted(endpoint: string): CloudflareApiError {
    return new CloudflareApiError({ kind: 'aborted', message: `Cloudflare API ${endpoint} was cancelled`, endpoint });
  }

  #parse<T, I>(response: TransportResponse, endpoint: string, options: RequestOptions<T>): ApiResponse<T, I> {
    const status = response.status;
    const ok = status >= 200 && status < 300;
    const text = response.text;
    const secrets = this.#secrets();
    let raw: unknown;
    try {
      raw = text === '' ? undefined : JSON.parse(text);
    } catch {
      raw = undefined;
    }
    const parsed = envelope.safeParse(raw);
    const items = parsed.success ? itemsOf(parsed.data.errors, secrets) : [];
    const failed = !ok || (parsed.success && !parsed.data.success);

    if (failed) {
      const kind = ok ? 'api' : kindFor(status);
      const detail = items.length > 0 ? describe(items) : clipText(redact(text || response.statusText || 'no body', secrets), 200);
      const retryAfterMs = status === 429 ? parseRetryAfter(response.retryAfter) : null;
      const wait = retryAfterMs !== null ? ` (retry after ${Math.ceil(retryAfterMs / 1000)}s)` : '';
      throw new CloudflareApiError({
        kind,
        status,
        errors: items,
        endpoint,
        retryAfterMs,
        message: `Cloudflare API ${endpoint} returned HTTP ${status}: ${detail}${wait}`,
        hint: hintFor(status, items, options, this.auth),
      });
    }
    if (!parsed.success) {
      throw new CloudflareApiError({
        kind: 'invalid_response',
        status,
        endpoint,
        message: `Cloudflare API ${endpoint} returned a body that is not a Cloudflare envelope (HTTP ${status})`,
      });
    }
    const result = options.schema.safeParse(parsed.data.result);
    if (!result.success) {
      const issue = result.error.issues[0];
      const where = issue ? `${issue.path.join('.') || '(result)'}: ${issue.message}` : 'unknown';
      throw new CloudflareApiError({
        kind: 'invalid_response',
        status,
        endpoint,
        message: `Cloudflare API ${endpoint} returned an unexpected result shape (${clipText(redact(where, secrets), 200)})`,
        hint: 'The API may have changed since this plugin was written; please report it with the plugin version.',
      });
    }
    return { result: result.data, resultInfo: parsed.data.result_info as I | undefined, status };
  }
}

// ---------------------------------------------------------------------------------------------
// Pagination

const pageInfo = z
  .object({
    page: z.number().optional(),
    per_page: z.number().optional(),
    count: z.number().optional(),
    total_count: z.number().optional(),
    total_pages: z.number().optional(),
  })
  .passthrough();

export type Paged<T> = { items: T[]; truncated: boolean; total: number | null };

/** page/per_page pagination, bounded by `maxItems` and `maxPages`. */
export async function collectPages<T>(
  client: CloudflareClient,
  path: string,
  options: Omit<RequestOptions<T[]>, 'query'> & { query?: Record<string, QueryValue>; perPage: number; maxItems: number; maxPages?: number },
): Promise<Paged<T>> {
  const items: T[] = [];
  const maxPages = options.maxPages ?? 20;
  let total: number | null = null;
  for (let page = 1; page <= maxPages; page++) {
    const response = await client.request<T[]>(path, { ...options, query: { ...options.query, page, per_page: options.perPage } });
    const info = pageInfo.safeParse(response.resultInfo ?? {});
    const meta = info.success ? info.data : {};
    total = meta.total_count ?? total;
    items.push(...response.result);
    if (items.length >= options.maxItems) {
      return { items: items.slice(0, options.maxItems), truncated: items.length > options.maxItems || hasMorePages(meta, page, response.result.length, options.perPage), total };
    }
    if (!hasMorePages(meta, page, response.result.length, options.perPage)) return { items, truncated: false, total };
  }
  return { items, truncated: true, total };
}

function hasMorePages(meta: z.infer<typeof pageInfo>, page: number, got: number, perPage: number): boolean {
  if (meta.total_pages !== undefined) return page < meta.total_pages;
  if (meta.total_count !== undefined) return page * (meta.per_page ?? perPage) < meta.total_count;
  return got >= perPage && got > 0;
}

/** Cursor pagination; `nextCursor` reads the cursor out of `result_info` (shape varies per API). */
export async function collectCursor<T>(
  client: CloudflareClient,
  path: string,
  options: Omit<RequestOptions<T[]>, 'query'> & {
    query?: Record<string, QueryValue>;
    maxItems: number;
    maxPages?: number;
    nextCursor: (resultInfo: unknown) => string | null;
  },
): Promise<Paged<T> & { cursor: string | null }> {
  const items: T[] = [];
  const maxPages = options.maxPages ?? 20;
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const response: ApiResponse<T[], unknown> = await client.request<T[]>(path, { ...options, query: { ...options.query, cursor: cursor ?? undefined } });
    items.push(...response.result);
    const next = options.nextCursor(response.resultInfo);
    if (items.length >= options.maxItems) {
      return { items: items.slice(0, options.maxItems), truncated: items.length > options.maxItems || next !== null, total: null, cursor: next };
    }
    if (next === null || next === cursor) return { items, truncated: false, total: null, cursor: null };
    cursor = next;
  }
  return { items, truncated: true, total: null, cursor };
}
