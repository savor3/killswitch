---
title: Coinbase AgentKit
description: Give an AgentKit agent a wallet it cannot empty. One action provider adds four wallet actions that act only inside the owner's on-chain limits.
---

[AgentKit](https://github.com/coinbase/agentkit) is Coinbase's toolkit for AI agents that act on-chain. The Killswitch action provider gives such an agent a protected wallet in place of a key with no limit: every payment goes through the relay and the guardian, and the wallet contract enforces the owner's caps whatever the agent is told to do.

## What the agent gets

| Action | What it does |
|---|---|
| `wallet_status` | Whether the agent is active or paused, what it may do, its caps and what is left, and the wallet's balances |
| `wallet_send` | Send tokens, within the caps; a first payment to a new address may wait for the owner |
| `wallet_swap` | Swap on the approved exchange, with slippage protection and no allowance left open |
| `wallet_pay_x402` | Fetch a paid API that answers 402: the price is paid only if the caps and the guardian allow it |

A blocked or held action comes back in words the model can act on ("over spending cap…", "waiting for the owner's approval"), and it is told not to retry or work around it.

## Start: a new project

First, in the web app, add an agent (for example **Pay-per-use**). Its connect screen, under **Frameworks → Coinbase AgentKit**, shows these same steps with your values filled in: copy them from there.

**1. Install**, in a new folder:

```sh
npm init -y
npm pkg set type=module
npm install killswitch-agentkit @coinbase/agentkit zod@3
```

**2. Save the agent's settings as `.env`:**

```sh
KS_RELAY=https://usekillswitch.xyz
KS_ACCOUNT=0x…        # the protected wallet
KS_AGENT_ID=0x…       # the agent
KS_SESSION_KEY=0x…    # the agent's key: shown once, keep it private
```

**3. Save this as `agent.mjs`:**

```js
import { AgentKit } from "@coinbase/agentkit";
import { killswitchActionProvider, killswitchConfigFromEnv, killswitchWalletProvider } from "killswitch-agentkit";

const killswitch = killswitchConfigFromEnv();
const agentkit = await AgentKit.from({
  walletProvider: await killswitchWalletProvider(killswitch),
  actionProviders: [killswitchActionProvider(killswitch)],
});
const actions = agentkit.getActions(); // give these to your AI model as tools

// try it: the wallet's status, then a 1 USDC payment back to your own wallet
const run = (name, args) => actions.find((a) => a.name === name).invoke(args);
console.log(await run("wallet_status", {}));
console.log(await run("wallet_send", { token: "USDC", to: "0xYourWallet", amount: "1", reason: "test payment" }));
```

**4. Run it:**

```sh
node --env-file=.env agent.mjs
```

You should see the agent's status (`"active": true`, its caps, the wallet's balances), then `status: confirmed`. A first payment to an address the wallet hasn't paid before may come back `status: held` instead: approve it in the web app.

`killswitchWalletProvider` makes AgentKit's wallet from the agent key itself, so no Coinbase Developer Platform account is needed; that address holds no funds.

## Add to an agent you already have

Keep your AgentKit setup and add Killswitch beside it.

1. Install only the provider, so your AgentKit and zod versions stay as they are:

```sh
npm install killswitch-agentkit
```

2. Add the four `KS_…` lines to your `.env`.
3. Add the provider to your agent. Your own wallet provider and action providers stay:

```js
import { killswitchActionProvider, killswitchConfigFromEnv } from "killswitch-agentkit";

const agentkit = await AgentKit.from({
  walletProvider: yourWalletProvider,
  actionProviders: [...yourActionProviders, killswitchActionProvider(killswitchConfigFromEnv())],
});
```

4. **Move the money the agent spends into the protected wallet** (the web app's **Deposit**), and take your own wallet's transfer actions away from the agent. Killswitch protects only what is in the protected wallet: money the agent can still move through another wallet has no limit.

## Troubleshooting

| What you see | What it means |
|---|---|
| `KS_ACCOUNT is not set` | The `.env` file isn't read: run with `node --env-file=.env …`, and check the file is called `.env`, not `.env.txt` |
| `agent has no permission on this account` | The agent id or wallet in `.env` doesn't match, or the agent was removed |
| `status: held` | The guardian wants your approval: approve or deny it in the web app |
| `status: blocked … over spending cap` | The payment would go past the agent's limit for this period |
| `status: blocked … agent is paused` | The agent is paused: resume it in the web app |
| `bigint: Failed to load bindings` | Harmless: a library inside AgentKit uses its plain JavaScript version |
| `npm warn deprecated …` or audit warnings on install | They come from AgentKit's own dependencies; Killswitch adds only `viem`. Don't run `npm audit fix` on them: it can upgrade AgentKit's packages past what it supports |

## Use with Claude

The repository's `packages/agentkit/example/chatbot.ts` runs an AgentKit agent on Claude through the Anthropic SDK: it turns AgentKit's actions into tools and answers each tool call with the action's result.

```sh
ANTHROPIC_API_KEY=… KS_ACCOUNT=… KS_AGENT_ID=… KS_SESSION_KEY=… npx tsx example/chatbot.ts "check my wallet"
```

## Good to know

- **Limits live on-chain.** The provider makes the right thing easy; the contract makes the wrong thing impossible. A stolen session key can spend at most what is left of the agent's daily cap, and the owner can pause it or press the kill switch at any time.
- **No start-up analytics.** AgentKit's wallet providers report the wallet address and chain to Coinbase when they start; the Killswitch wallet provider doesn't. (That report is also unguarded in AgentKit 0.10, so when Coinbase's endpoint answers with an error it can stop the agent; the Killswitch provider avoids it.)
- **Any network.** The actions run on the protected wallet's own chain, whatever network AgentKit's wallet is on.
