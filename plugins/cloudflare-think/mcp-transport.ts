import { z } from 'zod';
import { clipText, CloudflareApiError, redact, type CloudflareTransport, type TokenKind, type TransportRequest, type TransportResponse } from './cloudflare.js';
import type { McpClient } from './mcp-client.js';

/**
 * Runs Cloudflare API requests for the login through mcp.cloudflare.com's `execute` tool. The login's token
 * is valid only at the MCP server; inside `execute`, `cloudflare.request()` calls api.cloudflare.com with the
 * upstream token the server keeps in its grant (github.com/cloudflare/mcp src/tools/execute.ts:632-689,
 * src/constants.ts CLOUDFLARE_TYPES). The reply is rebuilt into status + envelope text so CloudflareClient's
 * envelope parsing, hints and pagination stay the same for both methods.
 *
 * `truncate: false` turns off the server's ~6,000-token result cap (src/truncate.ts).
 * UNVERIFIED-LIVE: no approved login was available, so the execute reply format (the returned object serialized
 * as text content) and the error fields `apiStatus`/`status`/`missingScope` come from the source only.
 */

export const EXECUTE_TOOL = 'execute';
const MAX_ERROR_CHARS = 2000;

/** JSON is a JS expression; U+2028/2029 are escaped for engines older than ES2019. */
function literal(value: unknown): string {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/**
 * The execute code for one request. Every input reaches the code only as a JSON literal, never by string
 * concatenation: memory queries and names come from agents.
 */
export function executeCode(request: { method: 'GET' | 'POST'; path: string; query: Record<string, string>; body?: unknown }): string {
  const spec: Record<string, unknown> = { method: request.method, path: request.path };
  if (Object.keys(request.query).length > 0) spec.query = request.query;
  if (request.body !== undefined) spec.body = request.body;
  return [
    'async () => {',
    `  const request = ${literal(spec)};`,
    '  try {',
    '    const body = await cloudflare.request(request);',
    '    return { ok: true, status: 200, body };',
    '  } catch (e) {',
    '    const status = typeof e?.apiStatus === "number" ? e.apiStatus : typeof e?.status === "number" ? e.status : null;',
    `    return { ok: false, status, message: String(e?.message ?? e).slice(0, ${MAX_ERROR_CHARS}), missingScope: typeof e?.missingScope === "string" ? e.missingScope : null };`,
    '  }',
    '}',
  ].join('\n');
}

const executeReply = z.union([
  z.object({ ok: z.literal(true), status: z.number().int(), body: z.unknown() }),
  z.object({ ok: z.literal(false), status: z.number().int().nullable(), message: z.string(), missingScope: z.string().nullable().optional() }),
]);

/** The tool returns the code's value as text; it may arrive as a JSON string of a JSON string. */
export function parseExecuteText(text: string): z.infer<typeof executeReply> | null {
  let value: unknown = text;
  for (let depth = 0; depth < 2 && typeof value === 'string'; depth++) {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const parsed = executeReply.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export class McpExecuteTransport implements CloudflareTransport {
  readonly auth = 'login' as const;
  readonly tokenKind: TokenKind = 'oauth';
  readonly #client: McpClient;
  readonly #secrets: () => string[];

  constructor(options: { client: McpClient; secrets: () => string[] }) {
    this.#client = options.client;
    this.#secrets = options.secrets;
  }

  secrets(): string[] {
    return this.#secrets();
  }

  toJSON(): { auth: 'login' } {
    return { auth: 'login' };
  }

  async send(request: TransportRequest): Promise<TransportResponse> {
    const code = executeCode({ method: request.method, path: request.path, query: Object.fromEntries(request.query), body: request.body });
    const endpoint = `${request.method} ${request.path}`;
    const result = await this.#client.callTool(EXECUTE_TOOL, { code, truncate: false }, request.signal);
    if (result.isError) {
      throw new CloudflareApiError({
        kind: 'api',
        endpoint,
        message: `Cloudflare API ${endpoint} via the MCP execute tool failed: ${clipText(redact(result.text || 'no detail', this.#secrets()), 400)}`,
      });
    }
    const reply = parseExecuteText(result.text);
    if (!reply) {
      throw new CloudflareApiError({
        kind: 'invalid_response',
        endpoint,
        message: `Cloudflare API ${endpoint} via the MCP execute tool returned ${result.text.includes('TRUNCATED') ? 'a truncated' : 'an unexpected'} result`,
      });
    }
    if (reply.ok) return { status: reply.status, statusText: 'OK', retryAfter: null, text: JSON.stringify(reply.body) };
    const status = reply.status ?? (reply.missingScope ? 403 : 502);
    const errors = [
      { message: clipText(redact(reply.message, this.#secrets()), 400) },
      ...(reply.missingScope ? [{ message: `missing scope: ${clipText(reply.missingScope, 100)}` }] : []),
    ];
    return { status, statusText: '', retryAfter: null, text: JSON.stringify({ success: false, errors, messages: [], result: null }) };
  }
}
