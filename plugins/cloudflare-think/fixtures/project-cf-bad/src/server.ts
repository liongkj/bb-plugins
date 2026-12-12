import { Agent, callable } from "agents";
import { AppAgent } from "./base";

export class Unmigrated extends AppAgent {
	async remember(query: string) {
		const profile = await this.env.MEMORY.getProfile("default");
		return profile.recall(query);
	}
}

export class KvBacked extends Agent<Env> {
	@callable()
	hello() {
		return "hi";
	}
}

export class Renamed extends AppAgent {}

export class Orphan extends AppAgent {}

export class BadModel extends AppAgent {
	getModel() {
		return "gpt-5";
	}
}

export class Retired extends AppAgent {}
