import { Think } from "@cloudflare/think";
import { routeAgentRequest } from "agents";

export class ChatAgent extends Think<Env> {
	getModel() {
		return "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
	}
}

export default {
	async fetch(request: Request, env: Env) {
		return (await routeAgentRequest(request, env)) ?? new Response("not found", { status: 404 });
	}
};
