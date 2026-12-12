// Build self-contained CLI and public API bundles with declarations.
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";

import { build } from "vite";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const ENTRIES = [
  { entry: "src/bin.ts", name: "cli" },
  { entry: "src/source-identity.ts", name: "source-identity" },
  { entry: "src/lib/role-admission.ts", name: "role-admission" },
];

for (const [index, { entry, name }] of ENTRIES.entries()) {
  // Sequential: the first build empties dist/ and later builds add to it.
  // eslint-disable-next-line no-await-in-loop
  await build({
    build: {
      copyPublicDir: false,
      emptyOutDir: index === 0,
      minify: false,
      outDir: "dist",
      reportCompressedSize: false,
      rolldownOptions: {
        output: { codeSplitting: false, entryFileNames: `${name}.js`, format: "es" },
      },
      sourcemap: false,
      ssr: entry,
      target: "node24",
    },
    configFile: false,
    define: {
      __DK_VERSION__: JSON.stringify(version),
    },
    logLevel: "warn",
    ssr: { noExternal: true, target: "node" },
  });
}
chmodSync("dist/cli.js", 0o755);

execFileSync(process.execPath, ["node_modules/typescript-7/bin/tsc", "-p", "tsconfig.types.json"], {
  stdio: "inherit",
});
writeFileSync("dist/source-identity.d.ts", 'export * from "./types/source-identity.js";\n');
