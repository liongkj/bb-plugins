import { z } from 'zod';
import { clipText, CloudflareApiError, LOGIN_COMMAND, parseRetryAfter, redact, type FetchLike } from './cloudflare.js';
import { READ_SCOPES } from './oauth.js';

/**
 * Minimal MCP client for the Streamable HTTP transport: JSON-RPC over POST, replies as JSON or as an SSE
 * stream, `mcp-session-id` kept when the server issues one. Only what the plugin needs: initialize,
 * notifications/initialized and tools/call. The bb SDK has no MCP client for plugins.
 *
 * mcp.cloudflare.com is stateless today (no session id, JSON replies; github.com/cloudflare/mcp
 * src/mcp-handler.ts), but SSE and sessions are handled so a server change does not break the plugin.
 * Every failure is a CloudflareApiError whose message passed through `redact`.
 */

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_CHARS = 16 * 1024 * 1024;

export type McpAuth = {
  /** A usable access token (refreshed first when it is about to expire). */
  accessToken(signal: AbortSignal | undefined): Promise<string>;
  /** After a 401 with `stale`: a new token, or a CloudflareApiError when the login cannot be renewed. */
  afterUnauthorized(stale: string, signal: AbortSignal | undefined): Promise<string>;
  secrets(): string[];
};

export type McpToolResult = { isError: boolean; text: string; structured: unknown };

const rpcResponse = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
}).passthrough();

const initializeResult = z.object({ protocolVersion: z.string() }).passthrough();

const toolResult = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()).optional().default([]),
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
}).passthrough();

/** Splits an SSE body into the `data:` payloads of its events. */
export function sseData(body: string): string[] {
  const events: string[] = [];
  for (const block of body.replace(/\r\n?/g, '\n').split('\n\n')) {
    const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(line.startsWith('data: ') ? 6 : 5));
    if (data.length > 0) events.push(data.join('\n'));
  }
  return events;
}

/** `WWW-Authenticate: Bearer error="insufficient_scope", scope="a b"` → its parameters. */
export function bearerChallenge(header: string | null): Record<string, string> {
  const params: Record<string, string> = {};
  if (!header) return params;
  for (const match of header.matchAll(/([a-z_]+)="([^"]*)"/gi)) params[match[1]!.toLowerCase()] = match[2]!;
  return params;
}

export class McpClient {
  readonly #url: string;
  readonly #fetch: FetchLike;
  readonly #auth: McpAuth;
  readonly #timeoutMs: number;
  #nextId = 1;
  #sessionId: string | null = null;
  #protocolVersion: string | null = null;
  #initializing: Promise<void> | null = null;

  constructor(options: { url: string; auth: McpAuth; fetch?: FetchLike; timeoutMs?: number }) {
    this.#url = options.url;
    this.#auth = options.auth;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  toJSON(): { url: string } {
    return { url: this.#url };
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult> {
    const endpoint = `MCP tools/call ${name}`;
    const result = await this.#withSession(endpoint, signal, () => this.#request('tools/call', { name, arguments: args }, endpoint, signal));
    const parsed = toolResult.safeParse(result);
    if (!parsed.success) throw this.#invalid(endpoint, 'a tools/call result without content');
    const text = parsed.data.content.filter((item) => item.type === 'text' && typeof item.text === 'string').map((item) => item.text!).join('\n');
    return { isError: parsed.data.isError === true, text, structured: parsed.data.structuredContent };
  }

  /** Initializes once (shared by concurrent callers); a lost session (404) re-initializes once. */
  async #withSession<T>(endpoint: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    await this.#initialize(signal);
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof CloudflareApiError) || error.status !== 404 || this.#sessionId === null) throw error;
      this.#sessionId = null;
      this.#protocolVersion = null;
      await this.#initialize(signal);
      return run();
    }
  }

  #initialize(signal: AbortSignal | undefined): Promise<void> {
    if (this.#protocolVersion !== null) return Promise.resolve();
    this.#initializing ??= (async () => {
      const result = await this.#request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'bb-cloudflare-think', version: '0.2.0' },
      }, 'MCP initialize', signal);
      const parsed = initializeResult.safeParse(result);
      if (!parsed.success) throw this.#invalid('MCP initialize', 'an initialize result without protocolVersion');
      this.#protocolVersion = parsed.data.protocolVersion;
      await this.#notify('notifications/initialized', signal);
    })().finally(() => {
      this.#initializing = null;
    });
    return this.#initializing;
  }

  #headers(token: string): Record<string, string> {
    return {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': this.#protocolVersion ?? MCP_PROTOCOL_VERSION,
      ...(this.#sessionId ? { 'mcp-session-id': this.#sessionId } : {}),
    };
  }

  async #notify(method: string, signal: AbortSignal | undefined): Promise<void> {
    const response = await this.#post({ jsonrpc: '2.0', method }, `MCP ${method}`, signal);
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw this.#httpError(response, `MCP ${method}`, '');
  }

  async #request(method: string, params: unknown, endpoint: string, signal: AbortSignal | undefined): Promise<unknown> {
    const id = this.#nextId++;
    const response = await this.#post({ jsonrpc: '2.0', id, method, params }, endpoint, signal);
    const text = await this.#read(response, endpoint, signal);
    if (!response.ok) throw this.#httpError(response, endpoint, text);
    const session = response.headers.get('mcp-session-id');
    if (session && /^[\x21-\x7e]{1,256}$/.test(session)) this.#sessionId = session;
    const contentType = response.headers.get('content-type') ?? '';
    const candidates = contentType.includes('text/event-stream') ? sseData(text) : [text];
    for (const candidate of candidates) {
      let raw: unknown;
      try {
        raw = JSON.parse(candidate);
      } catch {
        continue;
      }
      for (const message of Array.isArray(raw) ? raw : [raw]) {
        const parsed = rpcResponse.safeParse(message);
        if (!parsed.success || parsed.data.id !== id) continue;
        if (parsed.data.error) {
          throw new CloudflareApiError({
            kind: 'api',
            endpoint,
            message: `Cloudflare MCP ${endpoint} failed: ${clipText(redact(`${parsed.data.error.message} (JSON-RPC ${parsed.data.error.code})`, this.#auth.secrets()), 400)}`,
          });
        }
        return parsed.data.result;
      }
    }
    throw this.#invalid(endpoint, contentType.includes('text/event-stream') ? 'an event stream without the reply' : 'a body that is not a JSON-RPC reply');
  }

  /** POST with the current token; one refresh and retry after a 401. */
  async #post(message: unknown, endpoint: string, signal: AbortSignal | undefined): Promise<Response> {
    let token = await this.#auth.accessToken(signal);
    for (let attempt = 0; ; attempt++) {
      const response = await this.#send(message, token, endpoint, signal);
      if (response.status !== 401 || attempt > 0) return response;
      await response.body?.cancel().catch(() => undefined);
      token = await this.#auth.afterUnauthorized(token, signal);
    }
  }

  async #send(message: unknown, token: string, endpoint: string, signal: AbortSignal | undefined): Promise<Response> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return await this.#fetch(this.#url, { method: 'POST', headers: this.#headers(token), body: JSON.stringify(message), signal: combined });
    } catch (error) {
      if (signal?.aborted) throw new CloudflareApiError({ kind: 'aborted', endpoint, message: `Cloudflare ${endpoint} was cancelled` });
      if (timeout.aborted) {
        throw new CloudflareApiError({ kind: 'timeout', endpoint, message: `Cloudflare ${endpoint} timed out after ${this.#timeoutMs}ms`, hint: 'Check network access to mcp.cloudflare.com from the bb server, then retry.' });
      }
      const reason = error instanceof Error ? `${error.message}${error.cause instanceof Error ? ` (${error.cause.message})` : ''}` : String(error);
      throw new CloudflareApiError({
        kind: 'network',
        endpoint,
        message: `Cloudflare ${endpoint} failed: ${clipText(redact(reason, this.#auth.secrets()), 300)}`,
        hint: 'Check network access to mcp.cloudflare.com from the bb server (proxy, DNS, firewall).',
      });
    }
  }

  async #read(response: Response, endpoint: string, signal: AbortSignal | undefined): Promise<string> {
    let text: string;
    try {
      text = await response.text();
    } catch {
      if (signal?.aborted) throw new CloudflareApiError({ kind: 'aborted', endpoint, message: `Cloudflare ${endpoint} was cancelled` });
      throw new CloudflareApiError({ kind: 'network', endpoint, message: `Cloudflare ${endpoint}: the reply was cut off` });
    }
    if (text.length > MAX_RESPONSE_CHARS) throw this.#invalid(endpoint, `a reply over ${MAX_RESPONSE_CHARS / 1024 / 1024} MB`);
    return text;
  }

  #httpError(response: Response, endpoint: string, text: string): CloudflareApiError {
    const status = response.status;
    const challenge = bearerChallenge(response.headers.get('www-authenticate'));
    const detail = clipText(redact(challenge.error_description ?? challenge.error ?? (text || response.statusText || 'no body'), this.#auth.secrets()), 300);
    const base = { status, endpoint, message: `Cloudflare ${endpoint} returned HTTP ${status}: ${detail}` };
    if (status === 401) {
      return new CloudflareApiError({ ...base, kind: 'unauthorized', hint: `Cloudflare rejected the login (expired or revoked). Run \`${LOGIN_COMMAND}\` again.` });
    }
    if (status === 403) {
      const scope = challenge.error === 'insufficient_scope' && challenge.scope ? challenge.scope : null;
      return new CloudflareApiError({
        ...base,
        kind: 'forbidden',
        errors: scope ? [{ code: null, message: `missing scope: ${clipText(scope, 200)}` }] : [],
        hint: scope
          ? `The login lacks the scope ${scope}. Run \`${LOGIN_COMMAND} --scopes '${[...new Set([...READ_SCOPES, ...scope.split(' ')])].join(' ')}'\` and keep it selected on Cloudflare's consent page.`
          : `Run \`${LOGIN_COMMAND}\` again and keep the needed permissions selected on Cloudflare's consent page.`,
      });
    }
    if (status === 429) {
      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
      return new CloudflareApiError({ ...base, kind: 'rate_limited', retryAfterMs, hint: 'Cloudflare\'s MCP server is rate limiting this login. Wait and retry.' });
    }
    if (status === 404) return new CloudflareApiError({ ...base, kind: 'not_found' });
    return new CloudflareApiError({ ...base, kind: status >= 500 ? 'server' : 'bad_request' });
  }

  #invalid(endpoint: string, what: string): CloudflareApiError {
    return new CloudflareApiError({ kind: 'invalid_response', endpoint, message: `Cloudflare ${endpoint} returned ${what}` });
  }
}
