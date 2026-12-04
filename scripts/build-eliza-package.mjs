// Bundles the ElizaOS plugin into packages/eliza/dist (one ESM file plus its types). The Killswitch SDK and shared
// protocol are bundled in; @elizaos/core and viem stay the developer's own (peer and dependency).
//   npm run eliza:package       build only
//   npm run eliza:pack          build + `npm pack` (a .tgz to try with `npm install <path-to.tgz>`)
import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";

const out = "packages/eliza/dist";
mkdirSync(out, { recursive: true });
await build({
  entryPoints: ["packages/eliza/src/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: `${out}/index.js`,
  external: ["@elizaos/core", "viem", "viem/*"],
  logLevel: "warning",
});
copyFileSync("packages/eliza/types/index.d.ts", `${out}/index.d.ts`);
console.log(`built ${out}/index.js and index.d.ts`);
