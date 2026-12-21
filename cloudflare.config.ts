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
		observability: { enabled: true },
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
			WHATSAPP: bindings.durableObject({
				worker: "cloudflare-sip-demo",
				exportName: "WhatsAppCall",
			}),
			AI: bindings.ai({}),
			// Secrets the Worker reads. Values come from .dev.vars locally and `wrangler secret bulk` / `--secrets-file` when deployed.
			REALTIME_SFU_APP_ID: bindings.secret(),
			REALTIME_SFU_BEARER_TOKEN: bindings.secret(),
			SIP_SIGNING_SECRET: bindings.secret(),
			SIP_CONFIG_ID: bindings.secret(),
			ROOM_PASSCODE: bindings.secret(),
			// WhatsApp Business Calling (Meta). See NOTES.md for where each comes from.
			WHATSAPP_TOKEN: bindings.secret(),
			WHATSAPP_PHONE_NUMBER_ID: bindings.secret(),
			WHATSAPP_APP_SECRET: bindings.secret(),
			WHATSAPP_VERIFY_TOKEN: bindings.secret(),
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
			WhatsAppCall: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});
