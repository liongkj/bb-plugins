import { bindings, defineConfig, exports } from "cf/config";
import { agentBindings } from "./config/agents";

const name = process.env.WORKER_NAME ?? "cf-dynamic";

export default defineConfig({
	worker: {
		name,
		entrypoint: "src/server.ts",
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["nodejs_compat"],
		observability: { traces: { enabled: true } },
		env: { ...agentBindings(name), AI: bindings.ai() },
		exports: { DynAgent: exports.durableObject({ storage: "sqlite" }) }
	}
});
