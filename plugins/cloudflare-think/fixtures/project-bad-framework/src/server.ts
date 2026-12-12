import { Think } from "@cloudflare/think";
import { createExecuteTool } from "@cloudflare/think/tools/execute";
import { createBrowserTools } from "@cloudflare/think/tools/browser";
import { createWorkspaceTools } from "@cloudflare/think/tools/workspace";
import { nothing } from "@cloudflare/think/nope";
import entry from "virtual:think/entry";
import { callable } from "agents";

export class ThinkAgent_Chat extends Think<Env> {
	getModel() {
		return "openai/gpt-5.5";
	}

	getAIBinding() {
		return this.env.GATEWAY_AI;
	}

	getTools() {
		return { ...createExecuteTool(this), ...createBrowserTools({ browser: this.env.BROWSER }), ...createWorkspaceTools(this), nothing };
	}

	@callable()
	async ping() {
		return "pong";
	}
}

export default entry;
