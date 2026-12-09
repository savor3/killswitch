// Bundles the Solana ElizaOS plugin into packages/eliza-solana/dist (one ESM file plus its types). The Killswitch SDK
// and shared protocol are bundled in; @elizaos/core and @solana/web3.js stay the developer's own (peer and dependency).
//   npm run eliza-solana:package       build only
//   npm run eliza-solana:pack          build + `npm pack` (a .tgz to try with `npm install <path-to.tgz>`)
import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";

const out = "packages/eliza-solana/dist";
mkdirSync(out, { recursive: true });
await build({
  entryPoints: ["packages/eliza-solana/src/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: `${out}/index.js`,
  external: ["@elizaos/core", "@solana/web3.js"],
  // bundled CommonJS dependencies (spl-token, …) call require and read __dirname: give the ESM bundle both
  banner: {
    js: "import{createRequire as __ks_cr}from'module';const require=__ks_cr(import.meta.url);import{fileURLToPath as __ks_f}from'url';import{dirname as __ks_d}from'path';const __filename=__ks_f(import.meta.url);const __dirname=__ks_d(__filename);",
  },
  logLevel: "warning",
});
copyFileSync("packages/eliza-solana/types/index.d.ts", `${out}/index.d.ts`);
console.log(`built ${out}/index.js and index.d.ts`);
