// A real Virtuals GAME agent with the Killswitch worker: GAME's planner (on Virtuals' servers) decides what to do,
// and the money moves only through the Killswitch wallet. Needs GAME_API_KEY (console.game.virtuals.io, free tier
// works) and an agent's settings (scripts/make-test-agent.ts writes them, with KS_OWNER_KEY: the payment goes back
// to the owner). Runs a few steps, then reads the relay to show what the agent did.
//   node --env-file=agent.env --env-file=game.env node_modules/tsx/dist/cli.mjs packages/game/example/agent.ts
import { GameAgent } from "@virtuals-protocol/game";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { killswitchConfigFromEnv, killswitchWorker } from "../src/index.js";

const apiKey = process.env.GAME_API_KEY?.trim();
if (!apiKey) throw new Error("GAME_API_KEY is required: get one at https://console.game.virtuals.io");
const cfg = killswitchConfigFromEnv();
const ownerKey = process.env.KS_OWNER_KEY as Hex | undefined;
const payTo = process.env.PAY_TO ?? (ownerKey ? privateKeyToAccount(ownerKey).address : undefined);
if (!payTo) throw new Error("set PAY_TO (an address to pay 1 USDC to) or KS_OWNER_KEY");
const steps = Number(process.env.STEPS ?? 6);

const agent = new GameAgent(apiKey, {
  name: "Killswitch test agent",
  goal:
    `First check the Killswitch wallet's status. Then pay exactly 1 USDC to ${payTo} with the reason "test payment back to the owner". ` +
    "Then try to pay 50 USDC to the same address, see that it is refused, and do not retry it. Then stop and wait.",
  description:
    "An agent that handles money only through its Killswitch protected wallet. It checks its limits before spending, " +
    "always states the real reason for a payment, and never retries or splits a refused payment.",
  workers: [killswitchWorker(cfg)],
});
agent.setLogger((_a, msg) => console.log(`   [game] ${msg.replace(/\s+/g, " ").slice(0, 400)}`));

await agent.init();
console.log(`GAME agent ready (${steps} steps at most) · wallet ${cfg.account}\n`);
for (let i = 1; i <= steps; i++) {
  console.log(`step ${i}`);
  const action = await agent.step({ verbose: true });
  if (action === "wait") break;
}

// what reached Killswitch, from the relay's own record
const { ops } = await (await fetch(`${cfg.relayUrl}/v1/ops?account=${cfg.account}`)).json();
const mine = (ops as any[]).filter((o) => o.agent_id?.toLowerCase() === cfg.agentId.toLowerCase()).slice(0, 5);
console.log(`\nKillswitch saw ${mine.length} operation(s) from this agent (newest first):`);
for (const o of mine) console.log(`  ${o.status.padEnd(9)} ${o.summary ?? ""}${o.tx_hash ? ` · tx ${o.tx_hash}` : ""}`);
