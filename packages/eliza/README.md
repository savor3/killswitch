# killswitch-eliza

Killswitch for [ElizaOS](https://github.com/elizaOS/eliza) v1 and v2: give an Eliza agent a wallet it can only spend inside the owner's on-chain limits, with a guardian that reviews every payment and a kill switch the owner holds.

## Install

```sh
npm install killswitch-eliza
```

## Use

Create an agent in the [Killswitch web app](https://usekillswitch.xyz/app/), then add the plugin and the agent's settings to your character:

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

`KS_RELAY` defaults to `https://usekillswitch.xyz`. The settings can also come from the environment. In code: `import { killswitchPlugin } from "killswitch-eliza"` and add it to the agent's plugins.

The agent gets four actions, each with parameters the model fills in:

| Action | Parameters |
|---|---|
| `KILLSWITCH_WALLET_STATUS` | none |
| `KILLSWITCH_SEND` | token, to, amount, reason |
| `KILLSWITCH_SWAP` | from, to, amount, reason |
| `KILLSWITCH_PAY_X402` | url, reason (method, body, maxAmount optional) |

and a provider, `KILLSWITCH_WALLET`, that tells it before each reply whether it may spend and how much is left. Every action goes through the Killswitch relay and guardian, and the wallet contract enforces the caps. A refused payment comes back as not done, in plain words, with the instruction not to retry it; a missing parameter is asked for, and nothing is sent.

Docs: https://usekillswitch.xyz/docs/eliza

## License

MIT
