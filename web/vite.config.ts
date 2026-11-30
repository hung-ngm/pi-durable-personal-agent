import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
	root: import.meta.dirname,
	plugins: [react(), tailwindcss()],
	resolve: {
		alias: { "@web": `${import.meta.dirname}/src` },
	},
	build: { outDir: "../dist/web", emptyOutDir: true },
	test: { name: "web", include: ["src/**/*.test.ts"] },
});
