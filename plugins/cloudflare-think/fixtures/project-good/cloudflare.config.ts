import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "think-proto",
		entrypoint: "src/server.ts",
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["nodejs_compat"],
		observability: {
			logs: { enabled: true },
			traces: { enabled: true }
		},
		env: {
			ProtoAgent: bindings.durableObject({ worker: "think-proto", exportName: "ProtoAgent" })
		},
		exports: {
			ProtoAgent: exports.durableObject({ storage: "sqlite" })
		}
	}
});
