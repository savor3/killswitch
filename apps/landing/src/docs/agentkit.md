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

## Set up

1. In the web app, add an agent (for example **Pay-per-use**) and copy its settings: the relay, the protected wallet, the agent id and the session key.
2. Install the provider next to AgentKit:

```sh
npm install killswitch-agentkit @coinbase/agentkit zod@3
```

3. Add it to your agent:

```ts
import { AgentKit } from "@coinbase/agentkit";
import { killswitchActionProvider, killswitchConfigFromEnv, killswitchWalletProvider } from "killswitch-agentkit";

const killswitch = killswitchConfigFromEnv(); // KS_RELAY, KS_ACCOUNT, KS_AGENT_ID, KS_SESSION_KEY
const agentkit = await AgentKit.from({
  walletProvider: await killswitchWalletProvider(killswitch),
  actionProviders: [killswitchActionProvider(killswitch)],
});
const actions = agentkit.getActions(); // hand these to your model as tools
```

`killswitchWalletProvider` makes AgentKit's wallet from the agent key itself, so no Coinbase Developer Platform account is needed; that address holds no funds. If your agent already has a wallet provider, keep it and add only `killswitchActionProvider`.

## Use with Claude

The repository's `packages/agentkit/example/chatbot.ts` runs an AgentKit agent on Claude through the Anthropic SDK: it turns AgentKit's actions into tools and answers each tool call with the action's result.

```sh
ANTHROPIC_API_KEY=… KS_ACCOUNT=… KS_AGENT_ID=… KS_SESSION_KEY=… npx tsx example/chatbot.ts "check my wallet"
```

## Good to know

- **Limits live on-chain.** The provider makes the right thing easy; the contract makes the wrong thing impossible. A stolen session key can spend at most what is left of the agent's daily cap, and the owner can pause it or press the kill switch at any time.
- **No start-up analytics.** AgentKit's wallet providers report the wallet address and chain to Coinbase when they start; the Killswitch wallet provider doesn't. (That report is also unguarded in AgentKit 0.10, so when Coinbase's endpoint answers with an error it can stop the agent; the Killswitch provider avoids it.)
- **Any network.** The actions run on the protected wallet's own chain, whatever network AgentKit's wallet is on.
