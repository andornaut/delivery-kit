// Build the self-contained CLI bundle.
import { chmodSync, readFileSync } from "node:fs";

import { build } from "vite";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));

await build({
  build: {
    copyPublicDir: false,
    emptyOutDir: true,
    minify: false,
    outDir: "dist",
    reportCompressedSize: false,
    rolldownOptions: {
      output: { codeSplitting: false, entryFileNames: "cli.js", format: "es" },
    },
    sourcemap: false,
    ssr: "src/bin.ts",
    target: "node24",
  },
  configFile: false,
  define: {
    __DK_VERSION__: JSON.stringify(version),
  },
  logLevel: "warn",
  ssr: { noExternal: true, target: "node" },
});
chmodSync("dist/cli.js", 0o755);
