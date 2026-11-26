import { defineConfig } from "vite";

const repositoryName = process.env.GITHUB_REPOSITORY?.split("/")[1];
const githubPagesBase = repositoryName
  ? repositoryName.endsWith(".github.io") ? "/" : `/${repositoryName}/`
  : "./";
const base = process.env.VITE_BASE ?? githubPagesBase;

export default defineConfig({
  base,
  assetsInclude: ["**/*.wasm"],
  worker: {
    format: "es",
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalizedId = id.replace(/\\/g, "/");
          const dependencyPath = normalizedId.split("/node_modules/")[1];
          if (!dependencyPath) return;
          const packageParts = dependencyPath.split("/");
          const packageName = packageParts[0].startsWith("@")
            ? `${packageParts[0]}-${packageParts[1]}`
            : packageParts[0];
          return `vendor-${packageName.replace("@", "")}`;
        },
      },
    },
  },
});
