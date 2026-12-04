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
  external: ["@coinbase/agentkit", "zod", "viem", "viem/*"],
  logLevel: "warning",
});
copyFileSync("packages/agentkit/types/index.d.ts", `${out}/index.d.ts`);
console.log(`built ${out}/index.js and index.d.ts`);
