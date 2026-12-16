import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "cf-deprecated",
		entrypoint: "src/server.ts",
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["nodejs_compat"],
		observability: { logs: { enabled: true }, traces: { enabled: true } },
		env: {
			Parent: bindings.durableObject({ worker: "cf-deprecated", exportName: "Parent" }),
			Legacy: bindings.durableObject({ worker: "cf-deprecated", exportName: "Legacy" }),
			AI: bindings.ai()
		},
		exports: {
			Parent: exports.durableObject({ storage: "sqlite" }),
			Legacy: exports.durableObject({ storage: "sqlite" }),
			Child: exports.durableObject({ storage: "sqlite" })
		}
	}
});
