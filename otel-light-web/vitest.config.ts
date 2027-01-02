import vue from "@vitejs/plugin-vue";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const projectRoot = fileURLToPath(new URL("./", import.meta.url)).replace(
  /\/$/,
  "",
);

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      "~~": projectRoot,
      "~": projectRoot,
    },
  },
  test: {
    environment: "happy-dom",
    pool: "vmThreads",
    setupFiles: ["tests/setup.ts"],
    include: ["tests/**/*.spec.ts"],
    // common-web ships raw .vue/.ts sources, and apexcharts ships an ESM
    // entry inside a CommonJS package; both must go through Vite's transform
    // pipeline in tests too.
    server: {
      deps: {
        inline: ["@devopsplaybook.io/common-web", "apexcharts", "vue3-apexcharts"],
      },
    },
  },
});
