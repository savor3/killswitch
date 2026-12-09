// Bundles the AgentKit action provider into packages/agentkit/dist (one ESM file plus its types). The Killswitch
// SDK and shared protocol are bundled in; AgentKit, zod and viem stay the developer's own (peer and dependency).
//   npm run agentkit:package       build only
//   npm run agentkit:pack          build + `npm pack` (a .tgz to try with `npm install <path-to.tgz>`)
import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";

const out = "packages/agentkit/dist";
mkdirSync(out, { recursive: true });
await build({
  entryPoints: ["packages/agentkit/src/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  outfile: `${out}/index.js`,
  // Solana: web3.js stays the developer's own (AgentKit uses it too); the token helpers and ed25519 are bundled
  external: ["@coinbase/agentkit", "zod", "viem", "viem/*", "@solana/web3.js"],
  logLevel: "warning",
  // bundled CommonJS helpers (Solana's token library) call require(): give the ES module one
  banner: { js: "import{createRequire as __ks_cr}from'module';const require=__ks_cr(import.meta.url);import{fileURLToPath as __ks_f}from'url';import{dirname as __ks_d}from'path';const __filename=__ks_f(import.meta.url);const __dirname=__ks_d(__filename);" },
});
copyFileSync("packages/agentkit/types/index.d.ts", `${out}/index.d.ts`);
console.log(`built ${out}/index.js and index.d.ts`);
