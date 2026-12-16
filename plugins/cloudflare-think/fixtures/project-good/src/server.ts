import { Think } from "@cloudflare/think";
import { routeAgentRequest, callable } from "agents";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";

const usage = {
	inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 5, text: 5, reasoning: 0 }
};

function scriptedModel() {
	return new MockLanguageModelV4({
		doStream: async ({ prompt }) => {
			const last = prompt[prompt.length - 1];
			const afterTool = last?.role === "tool";
			const parts = afterTool
				? [
						{ type: "stream-start", warnings: [] },
						{ type: "text-start", id: "t1" },
						{ type: "text-delta", id: "t1", delta: "Noted, you like tea." },
						{ type: "text-end", id: "t1" },
						{ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage }
					]
				: [
						{ type: "stream-start", warnings: [] },
						{
							type: "tool-call",
							toolCallId: `call-${Date.now()}`,
							toolName: "set_context",
							input: JSON.stringify({ label: "memory", content: "User likes tea." })
						},
						{ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage }
					];
			return { stream: convertArrayToReadableStream(parts as never[]) };
		}
	});
}

export class ProtoAgent extends Think<Env> {
	getModel() {
		return scriptedModel() as never;
	}

	configureContext() {
		return [
			{ label: "soul", provider: { get: async () => "You are a test agent." } },
			{ label: "memory", description: "Facts about the user", maxTokens: 500 }
		];
	}

	getScheduledTasks() {
		return {
			hourlyDigest: { schedule: "every 1 hour", prompt: "Summarize." }
		} as never;
	}

	// Approach 2: dev-only read-only inspection surface.
	@callable()
	async inspect() {
		const ctx = (this as any).context;
		const blocks: Record<string, unknown> = {};
		for (const label of ["soul", "memory"]) {
			try {
				blocks[label] = await ctx?.getBlock?.(label);
			} catch (e) {
				blocks[label] = `error: ${(e as Error).message}`;
			}
		}
		let tables: unknown = null;
		try {
			tables = this.ctx.storage.sql
				.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
				.toArray()
				.map((r) => r.name);
		} catch (e) {
			tables = `error: ${(e as Error).message}`;
		}
		let schedules: unknown = null;
		try {
			schedules = (this as any).listSchedules?.() ?? null;
		} catch (e) {
			schedules = `error: ${(e as Error).message}`;
		}
		return { blocks, tables, schedules, contextApi: ctx ? Object.getOwnPropertyNames(Object.getPrototypeOf(ctx)) : null };
	}
}

export default {
	async fetch(request: Request, env: Env) {
		return (await routeAgentRequest(request, env)) ?? new Response("not found", { status: 404 });
	}
} satisfies ExportedHandler<Env>;
