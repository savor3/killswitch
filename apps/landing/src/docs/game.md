---
title: Virtuals GAME
description: Give a Virtuals GAME agent a wallet it cannot empty. One worker adds four wallet functions, and the owner's limits are enforced on-chain.
---

[GAME](https://github.com/game-by-virtuals/game-node) is the agent framework of Virtuals Protocol. A GAME agent works towards a goal on its own: its planner, on Virtuals' servers, decides each step which function to call. That makes the wallet's limits matter most here, because no one types each request. The Killswitch worker gives such an agent a protected wallet in place of a key with no limit: every payment goes through the relay and the guardian, and the wallet contract enforces the owner's caps whatever the planner decides.

## What the agent gets

One worker, `killswitch_wallet`, with four functions:

| Function | Arguments | What it does |
|---|---|---|
| `wallet_status` | none | Whether the agent is active or paused, what it may do, its caps and what is left, and the balances |
| `wallet_send` | token, to, amount, reason | Send tokens within the caps; a first payment to a new address may wait for the owner |
| `wallet_swap` | from, to, amount, reason | Swap on the approved exchange |
| `wallet_pay_x402` | url, reason, and optionally method, body, maxAmount | Fetch a paid API that answers 402, paying only what the caps and the guardian allow |

The worker's environment, which GAME's planner reads on every step, holds the wallet's state: active or **paused**, what it may do, what is left of each cap, and the balances. A paused agent knows not to try.

A refused payment comes back as **failed**, with the reason and the instruction not to retry it or split it into smaller ones. A payment held for the owner comes back as **done**, saying it waits for approval, so the planner doesn't send it again.

## Set up

**First, once:** Node.js 20.6 or newer, and a GAME API key from [console.game.virtuals.io](https://console.game.virtuals.io). The free tier (10 requests every 5 minutes) is enough to start; pay-as-you-go is $0.003 a request.

In the web app, add an agent (for example **Payments** or **Pay-per-use**). Its connect screen shows these steps under **Frameworks → Virtuals GAME**, with your values filled in: copy them from there.

**1. Install**, in your project folder (a new project first runs `npm init -y` and `npm pkg set type=module`):

```sh
npm install killswitch-game @virtuals-protocol/game
```

**2. Save the values as `.env`**: your GAME key and the agent's four values.

```sh
GAME_API_KEY=your-game-api-key
KS_RELAY=https://usekillswitch.xyz
KS_ACCOUNT=0x…        # the protected wallet
KS_AGENT_ID=0x…       # the agent
KS_SESSION_KEY=0x…    # the agent's key: shown once, keep it private
```

**3. Add the worker to your agent**, for example as `agent.mjs`:

```js
import { GameAgent } from "@virtuals-protocol/game";
import { killswitchConfigFromEnv, killswitchWorker } from "killswitch-game";

const agent = new GameAgent(process.env.GAME_API_KEY, {
  name: "Wallet agent",
  goal: "Check the Killswitch wallet, then report its balances and spending limits.",
  description: "Handles money only through its Killswitch wallet and never retries a refused payment.",
  workers: [killswitchWorker(killswitchConfigFromEnv())],
});
await agent.init();
for (let i = 0; i < 3; i++) await agent.step({ verbose: true });
```

`agent.run(60)` instead keeps it running, one step a minute.

**4. Run it:**

```sh
node --env-file=.env agent.mjs
```

**A GAME agent you already have:** add `killswitchWorker(killswitchConfigFromEnv())` to its `workers`, and the four `KS_` lines to its environment. A `ChatAgent` takes the functions instead: `createChat({ partnerId, partnerName, actionSpace: killswitchFunctions(killswitchConfigFromEnv()) })`.

## Moving an agent that already has a wallet

If the agent already pays from a wallet it holds the key to (for example through another plugin), Killswitch protects only what is in the protected wallet. **Move the money the agent spends into the protected wallet** (the web app's **Deposit**), and remove the other wallet plugin, or its key, from the agent.

## Troubleshooting

| What you see | What it means |
|---|---|
| `Killswitch: KS_ACCOUNT is not set` | The agent's values are missing from the environment; run with `node --env-file=.env` |
| The agent never uses the wallet | The worker isn't in `workers`, or the goal doesn't involve money. GAME only calls functions that serve its goal |
| `429` or the agent pauses between steps | The free GAME tier allows 10 requests every 5 minutes; wait, or top up on console.game.virtuals.io |
| A function failed with "status: blocked" | The wallet refused it (over the cap, not allowed, paused). Nothing moved; the agent is told not to retry |
| A payment says it waits for approval | The guardian held it for the owner: approve or deny it in the web app |
