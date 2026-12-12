import { Think } from "@cloudflare/think";
import { Agent, routeAgentRequest, unstable_callable, type AgentNamespace } from "agents";
import { createBrowserTools } from "agents/browser/ai";
import { ContainerBackend } from "@cloudflare/computer/backends/container-legacy";
import { stepCountIs, streamText } from "ai";

export class Child extends Think<Env> {
	getModel() {
		return "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
	}
}

export class Parent extends Think<Env> {
	chatRecovery = { stableTimeoutMs: 5000, maxOomRetries: 2 };

	getModel() {
		return "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
	}

	getScheduledTasksScope() {
		return "global";
	}

	beforeTurn() {
		return { system: "Be brief.", experimental_telemetry: { isEnabled: true } };
	}

	afterToolCall(ctx: { toolName: string; durationMs: number; success: boolean }) {
		console.log(ctx.toolName, ctx.durationMs, ctx.success);
	}

	async delegate(name: string) {
		const child = await this.subAgent(Child, name);
		console.log(this.getSchedules(), this.getSchedule("x"));
		return child;
	}

	async direct(prompt: string) {
		const result = streamText({ model: this.getModel() as never, prompt, stopWhen: stepCountIs(3), onStepFinish: () => {} });
		return result.toUIMessageStreamResponse();
	}
}

export class Legacy extends Agent<Env> {
	ns?: AgentNamespace<Legacy>;

	@unstable_callable()
	ping() {
		return [createBrowserTools, ContainerBackend];
	}

	onStateUpdate(state: unknown) {
		console.log(state);
	}
}

export default {
	async fetch(request: Request, env: Env) {
		return (await routeAgentRequest(request, env)) ?? new Response("not found", { status: 404 });
	}
} satisfies ExportedHandler<Env>;
