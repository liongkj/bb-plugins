import { bindings as b, defineConfig, exports } from "cf/config";

// no compatibilityDate, no nodejs_compat, no observability
export default defineConfig({
	worker: {
		name: "bad-cf",
		entrypoint: "src/server.ts",
		compatibilityFlags: [],
		env: {
			Unmigrated: b.durableObject({ worker: "bad-cf", exportName: "Unmigrated" }),
			KvBacked: b.durableObject({ worker: "bad-cf", exportName: "KvBacked" }),
			Ghost: b.durableObject({ worker: "bad-cf", exportName: "Ghost" }),
			Renamed: b.durableObject({ worker: "bad-cf", exportName: "Renamed" }),
			Retired: b.durableObject({ worker: "bad-cf", exportName: "Retired" }),
			Remote: b.durableObject({ worker: "other-worker", exportName: "Elsewhere" })
		},
		exports: {
			KvBacked: exports.durableObject({ storage: "legacy-kv" }),
			Renamed: exports.durableObject({ storage: "sqlite" }),
			Retired: exports.durableObject({ state: "deleted" }),
			Phantom: exports.durableObject({ storage: "sqlite" })
		}
	}
});
