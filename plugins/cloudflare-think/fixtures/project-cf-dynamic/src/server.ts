import { Think } from "@cloudflare/think";

export class DynAgent extends Think<Env> {
	getModel() {
		return "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
	}
}
