import { bindings, defineConfig, exports } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "cloudflare-sip-demo",
		compatibilityDate: "2026-12-01",
		entrypoint: "src/worker.ts",
		env: {
			ROOM: bindings.durableObject({
				worker: "cloudflare-sip-demo",
				exportName: "Room",
			}),
			AGENT: bindings.durableObject({
				worker: "cloudflare-sip-demo",
				exportName: "AgentCall",
			}),
			ANNOUNCER: bindings.durableObject({
				worker: "cloudflare-sip-demo",
				exportName: "Announcer",
			}),
			LIMITER: bindings.durableObject({
				worker: "cloudflare-sip-demo",
				exportName: "CallLimiter",
			}),
			AI: bindings.ai({}),
			// Secrets the Worker reads. Values come from .dev.vars locally and `wrangler secret bulk` / `--secrets-file` when deployed.
			REALTIME_SFU_APP_ID: bindings.secret(),
			REALTIME_SFU_BEARER_TOKEN: bindings.secret(),
			SIP_SIGNING_SECRET: bindings.secret(),
			SIP_CONFIG_ID: bindings.secret(),
			ROOM_PASSCODE: bindings.secret(),
		},
		exports: {
			Room: exports.durableObject({
				storage: "sqlite",
			}),
			AgentCall: exports.durableObject({
				storage: "sqlite",
			}),
			Announcer: exports.durableObject({
				storage: "sqlite",
			}),
			CallLimiter: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});
