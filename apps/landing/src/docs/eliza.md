---
title: ElizaOS
description: Give an Eliza agent a wallet it cannot empty. One plugin adds four wallet actions and a provider, and the owner's limits are enforced on-chain.
---

[ElizaOS](https://github.com/elizaOS/eliza) is an open-source framework for AI agents with a character, often running on X, Discord or Telegram. The Killswitch plugin gives such an agent a protected wallet in place of a key with no limit: every payment goes through the relay and the guardian, and the wallet contract enforces the owner's caps whatever the agent is told in a chat.

## What the agent gets

| Action | Parameters | What it does |
|---|---|---|
| `KILLSWITCH_WALLET_STATUS` | none | Whether the agent is active or paused, what it may do, its caps and what is left, and the balances |
| `KILLSWITCH_SEND` | token, to, amount, reason | Send tokens within the caps; a first payment to a new address may wait for the owner |
| `KILLSWITCH_SWAP` | from, to, amount, reason | Swap on the approved exchange |
| `KILLSWITCH_PAY_X402` | url, reason, and optionally method, body, maxAmount | Fetch a paid API that answers 402, paying only what the caps and the guardian allow |

It works with ElizaOS **v1** (the `elizaos` app, `npx elizaos create`) and **v2**. In v2 the planner fills in the parameters; in v1, where actions get only the message, the plugin reads them from it with the agent's own model, and never guesses an address or an amount. A missing one is asked for, and nothing is sent. A refused payment is reported as not done, in plain words, with the instruction not to retry it.

The plugin also adds a provider, `KILLSWITCH_WALLET`, that puts the wallet's state into the agent's context before it replies: active or **paused**, what it may do, its caps and its balances. A paused agent knows not to try.

## Set up

1. In the web app, add an agent (for example **Payments** or **Pay-per-use**) and copy its settings. Its connect screen shows them under **Frameworks → ElizaOS**, with your values filled in.
2. Install the plugin in your Eliza project:

```sh
npm install killswitch-eliza
```

3. Add it to your character, with the agent's settings as secrets:

```json
{
  "name": "My agent",
  "plugins": ["killswitch-eliza"],
  "settings": {
    "secrets": {
      "KS_ACCOUNT": "0x…",
      "KS_AGENT_ID": "0x…",
      "KS_SESSION_KEY": "0x…"
    }
  }
}
```

`KS_RELAY` defaults to `https://usekillswitch.xyz`. The four values can also come from the environment (`.env`). In code, `import { killswitchPlugin } from "killswitch-eliza"` and add it to the agent's plugins.

4. Start your agent and ask it, in its chat: "check my wallet", then "send 1 USDC to 0x…".

## Moving an agent that already has a wallet

If the agent already pays from a wallet it holds the key to (for example through another wallet plugin), Killswitch protects only what is in the protected wallet. **Move the money the agent spends into the protected wallet** (the web app's **Deposit**), and remove the other wallet plugin, or its key, from the agent.

## Troubleshooting

| What you see | What it means |
|---|---|
| `killswitch: not set up yet` in the logs | `KS_ACCOUNT`, `KS_AGENT_ID` or `KS_SESSION_KEY` is missing from the character's secrets and the environment |
| The agent never uses the wallet actions | The plugin isn't in the character's `plugins`, or the settings are missing (the actions only offer themselves once they are set) |
| "agent has no permission on this account" | The agent id or wallet doesn't match, or the agent was removed |
| `status: held` | The guardian wants your approval: approve or deny it in the web app |
| `status: blocked … over spending cap` | The payment would go past the agent's limit for this period |
| `status: blocked … agent is paused` | The agent is paused: resume it in the web app |
