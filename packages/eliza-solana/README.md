# killswitch-eliza-solana

Killswitch for [ElizaOS](https://github.com/elizaOS/eliza) v1 and v2 on **Solana**: give an Eliza agent a Solana wallet it can only spend inside the owner's on-chain limits, with a guardian that reviews every payment and a kill switch the owner holds. (On Base, use [killswitch-eliza](https://www.npmjs.com/package/killswitch-eliza).)

## Install

```sh
npm install killswitch-eliza-solana
```

## Use

Create an agent in the [Killswitch web app](https://usekillswitch.xyz/app/#solana), then add the plugin and the agent's settings to your character:

```json
{
  "name": "My agent",
  "plugins": ["killswitch-eliza-solana"],
  "settings": {
    "secrets": {
      "KS_SOL_WALLET": "…",
      "KS_SOL_AGENT_ID": "…",
      "KS_SOL_SESSION_KEY": "…"
    }
  }
}
```

`KS_RELAY` defaults to `https://usekillswitch.xyz`. The settings can also come from the environment. In code: `import { killswitchSolanaPlugin } from "killswitch-eliza-solana"` and add it to the agent's plugins.

The agent gets three actions, each with parameters the model fills in:

| Action | Parameters | Who may use it |
|---|---|---|
| `KILLSWITCH_WALLET_STATUS` | none | every agent |
| `KILLSWITCH_SEND` | token, to, amount, reason | payments agents |
| `KILLSWITCH_SWAP` | sell, buy, amount, reason (maxSlippagePct optional) | trading and auto-buy agents |

and a provider, `KILLSWITCH_SOLANA_WALLET`, that tells it before each reply whether it may spend, what it may do and how much is left. Every action goes through the Killswitch relay and guardian, and the Killswitch program enforces the caps on-chain. The agent never needs SOL: the relay pays the network fee. A refused payment comes back as not done, in plain words, with the instruction not to retry it; a missing parameter is asked for, and nothing is sent.

## License

MIT
