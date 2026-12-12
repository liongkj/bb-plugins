import { Think as BaseThink } from "@cloudflare/think";

export abstract class AppAgent extends BaseThink<Env> {
	getModel() {
		return "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
	}
}
