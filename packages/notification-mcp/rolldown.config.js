import { defineConfig } from "rolldown"
import { esmExternalRequirePlugin } from "rolldown/plugins"

export default defineConfig({
  input: "./src/main.ts",
  output: { dir: "./dist/bundle" },
  platform: "node",
  // All deps are pure ESM; the interop plugin is kept for parity with
  // proton-mail-mcp so a future CJS dep (or a transitive require) bundles cleanly.
  plugins: [esmExternalRequirePlugin()],
})
