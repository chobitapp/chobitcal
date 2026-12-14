import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => {
	const live = mode === "production";
	return {
		worker: {
			name: "chobitcal",
			compatibilityDate: "2026-12-14",
			entrypoint,
			env: {
				APP_ORIGIN: bindings.secret(),
				GOOGLE_CLIENT_ID: bindings.secret(),
				GOOGLE_CLIENT_SECRET: bindings.secret(),
				ADMIN_EMAIL: bindings.secret(),
				TOKEN_KEY: bindings.secret(),
				SYNC_MODE: bindings.text(live ? "production" : "preview"),
				SYNC_QUEUE: bindings.queue({
					name: live ? "chobitcal-sync" : "chobitcal-sync-local",
				}),
				DB: bindings.d1({
					name: "chobitcal",
					id: live
						? "5ee80628-85be-438d-bbf5-44d38dcfd98f"
						: "00000000-0000-4000-8000-000000000001",
				}),
			},
			assets: { runWorkerFirst: ["/api/*"] },
			workersDev: false,
			domains: live ? ["chobitcal.nanabit.dev"] : [],
			observability: { enabled: live, redactQueryString: true },
			triggers: live
				? [
						triggers.scheduled({ schedule: "*/5 * * * *" }),
						triggers.queue({
							name: "chobitcal-sync",
							maxBatchSize: 1,
							maxBatchTimeout: 1,
							maxRetries: 5,
							retryDelay: 10,
						}),
					]
				: [],
		},
	};
});
