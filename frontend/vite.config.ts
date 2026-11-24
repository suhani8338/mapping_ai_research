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
});
