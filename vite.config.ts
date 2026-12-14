import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";

export default defineConfig({
	server: {
		host: "127.0.0.1",
		port: 5173,
		strictPort: true,
		fs: {
			deny: [
				".env",
				".env.*",
				"**/.dev.vars*",
				"**/.cloudflare/**",
				"**/*.{crt,pem}",
				"**/.git/**",
			],
		},
	},
	plugins: [solid(), cloudflare()],
});
