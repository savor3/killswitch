// Bundles the Virtuals GAME worker into packages/game/dist (one ESM file plus its types). The Killswitch SDK and
// shared protocol are bundled in; the GAME SDK and viem stay the developer's own (peer and dependency).
//   npm run game:package       build only
//   npm run game:pack          build + `npm pack` (a .tgz to try with `npm install <path-to.tgz>`)
import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";

const out = "packages/game/dist";
mkdirSync(out, { recursive: true });
await build({
  entryPoints: ["packages/game/src/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  outfile: `${out}/index.js`,
  external: ["@virtuals-protocol/game", "viem", "viem/*"],
  logLevel: "warning",
});
copyFileSync("packages/game/types/index.d.ts", `${out}/index.d.ts`);
console.log(`built ${out}/index.js and index.d.ts`);
