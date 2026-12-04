# killswitch-agentkit

Killswitch for [Coinbase AgentKit](https://github.com/coinbase/agentkit): give an AgentKit agent a wallet it can only spend inside the owner's on-chain limits, with a guardian that reviews every payment and a kill switch the owner holds.

## Install

```sh
npm install killswitch-agentkit @coinbase/agentkit zod@3
```

## Use

Create an agent in the [Killswitch web app](https://usekillswitch.xyz/app/) and copy its settings into the environment:

| Variable | Value |
|---|---|
| `KS_RELAY` | The Killswitch relay (default `https://usekillswitch.xyz`) |
| `KS_ACCOUNT` | The protected wallet |
| `KS_AGENT_ID` | The agent's id |
| `KS_SESSION_KEY` | The agent's key. It can only act inside its limits; keep it private all the same |

```ts
import { AgentKit } from "@coinbase/agentkit";
import { killswitchActionProvider, killswitchConfigFromEnv, killswitchWalletProvider } from "killswitch-agentkit";

const killswitch = killswitchConfigFromEnv();
const agentkit = await AgentKit.from({
  walletProvider: await killswitchWalletProvider(killswitch), // or keep your own wallet provider
  actionProviders: [killswitchActionProvider(killswitch)],
});
```

The agent gets four actions: `wallet_status`, `wallet_send`, `wallet_swap` and `wallet_pay_x402` (pay a site or API that answers HTTP 402). Each runs through the Killswitch relay and guardian, and the wallet contract enforces the caps; a blocked or held action comes back in plain words, with the instruction not to retry it.

`killswitchWalletProvider` builds AgentKit's wallet from the agent key, so no Coinbase Developer Platform account is needed. It holds no funds and sends none of AgentKit's start-up analytics.

Docs: https://usekillswitch.xyz/docs/agentkit

## License

MIT
