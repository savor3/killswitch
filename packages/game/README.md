# killswitch-game

Killswitch for [Virtuals GAME](https://github.com/game-by-virtuals/game-node): give a GAME agent a wallet it can only spend inside the owner's on-chain limits, with a guardian that reviews every payment and a kill switch the owner holds.

## Install

```sh
npm install killswitch-game @virtuals-protocol/game
```

## Use

Create an agent in the [Killswitch web app](https://usekillswitch.xyz/app/) and put its settings in the environment (`KS_RELAY`, `KS_ACCOUNT`, `KS_AGENT_ID`, `KS_SESSION_KEY`), with your `GAME_API_KEY` from [console.game.virtuals.io](https://console.game.virtuals.io). Then add the worker to your agent:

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
await agent.run(60);
```

The worker has four functions:

| Function | Arguments |
|---|---|
| `wallet_status` | none |
| `wallet_send` | token, to, amount, reason |
| `wallet_swap` | from, to, amount, reason |
| `wallet_pay_x402` | url, reason (method, body, maxAmount optional) |

and an environment that shows the planner, every step, whether the agent may spend and how much is left. Every function goes through the Killswitch relay and guardian, and the wallet contract enforces the caps. A refused payment comes back as failed, in plain words, with the instruction not to retry it. For a `ChatAgent`, pass `killswitchFunctions(config)` as its `actionSpace`.

Docs: https://usekillswitch.xyz/docs/game

## License

MIT
