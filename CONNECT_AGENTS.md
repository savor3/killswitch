# Connecting an AI agent to Killswitch

How to connect each AI app or framework to a Killswitch protected wallet, step by step.
Everything here runs on **Base Sepolia** (testnet) with test money. Web app: https://usekillswitch.xyz/app

## Before you connect: wallet, money and an agent

1. **Wallet app:** install MetaMask (or any browser wallet) and switch it to **Base Sepolia**.
2. **Gas:** get a little Base Sepolia ETH from a public faucet for your wallet. Agents never need gas: the relay pays it.
3. **Protected wallet:** open https://usekillswitch.xyz/app, connect your wallet, and create a protected wallet (one signature).
4. **Money in it:**
   - test USDC: the web app's faucet button
   - Circle USDC, only needed to pay x402 sites: https://faucet.circle.com (network: Base Sepolia), sent to the protected wallet's address
5. **Agent:** **Agents → Add an agent**, pick a type, set the cap, and sign. The agent gets its own key and limits:

| Type | Can | Can't | Default daily cap | Guardian co-signs above |
|---|---|---|---|---|
| **Payments** | Send test USDC | Trade or swap | 50 USDC | 20 USDC |
| **Pay-per-use** | Pay x402 sites; small payments in test USDC and Circle USDC | Trade or swap | 5 USDC (+ 5 Circle USDC) | 2 USDC |
| **Trading** | Swap USDC ↔ WETH on the approved exchange | Send money to any address | 100 USDC + 0.05 WETH | 50 USDC |
| **Auto-buy** | Buy WETH with USDC | Sell WETH, send money anywhere | 20 USDC | 20 USDC |

After you sign, the **connect screen** opens. Pick your AI app from its dropdown: it shows the steps below with **your values filled in** and a Copy button. The dropdown has four groups, in the same order as this guide:

| Group | Apps |
|---|---|
| 1. Desktop apps | Claude Code, Claude Desktop, Cursor, VS Code, Codex, Other MCP app |
| 2. Web chat | claude.ai, ChatGPT |
| 3. Frameworks | Coinbase AgentKit, ElizaOS, Virtuals GAME |
| 4. SDK | Killswitch SDK, for your own code |

### The four values

Every connection except claude.ai and ChatGPT uses the same four values from the connect screen:

| Name | What it is |
|---|---|
| `KS_RELAY` | `https://usekillswitch.xyz` |
| `KS_ACCOUNT` | Your protected wallet's address |
| `KS_AGENT_ID` | This agent's id |
| `KS_SESSION_KEY` | This agent's private key. **Shown once. Keep it private:** anyone with it can act as this agent, within its limits. Closed the screen without copying it? Add a new agent. |

Each agent should have its own key. To stop one, pause or remove it in the web app; the key is then useless.

---

## 1. Desktop apps (MCP server `killswitch-wallet-mcp`)

These apps start the Killswitch MCP server on your computer with `npx`. Needs **Node.js 18.17+**.
Each agent gets its own entry name, e.g. `killswitch-payments-bot-1a2b`, so several agents can sit side by side.

### Claude Code

Copy the one-line command from the connect screen and paste it in a terminal. **On Windows, use PowerShell** (not Command Prompt). Its shape:

```powershell
claude mcp add killswitch-<agent> --scope user -e KS_RELAY=https://usekillswitch.xyz -e KS_ACCOUNT=0x… -e KS_AGENT_ID=0x… -e KS_SESSION_KEY=0x… -- npx -y killswitch-wallet-mcp
claude "check my wallet with killswitch-<agent>"
```

On Windows the command uses `cmd /c npx` instead of `npx`; the connect screen writes the right one. Check it with `claude mcp list`.

### Claude Desktop

1. Claude Desktop → **Settings → Developer → Edit config**.
2. Paste the JSON from the connect screen into `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "killswitch-<agent>": {
      "command": "npx",
      "args": ["-y", "killswitch-wallet-mcp"],
      "env": { "KS_RELAY": "https://usekillswitch.xyz", "KS_ACCOUNT": "0x…", "KS_AGENT_ID": "0x…", "KS_SESSION_KEY": "0x…" }
    }
  }
}
```

(On Windows: `"command": "cmd"`, `"args": ["/c", "npx", "-y", "killswitch-wallet-mcp"]`.)

3. Save, **quit Claude Desktop completely and reopen it**, then ask: `check my wallet`.

### Cursor

Click **Add to Cursor** on the connect screen and confirm in Cursor. Or paste the same JSON (with `"command": "npx"`) into `~/.cursor/mcp.json`.

### VS Code (GitHub Copilot agent mode)

Click **Install in VS Code** and confirm. Or paste into `.vscode/mcp.json`:

```json
{
  "servers": {
    "killswitch-<agent>": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "killswitch-wallet-mcp"],
      "env": { "KS_RELAY": "https://usekillswitch.xyz", "KS_ACCOUNT": "0x…", "KS_AGENT_ID": "0x…", "KS_SESSION_KEY": "0x…" }
    }
  }
}
```

### Codex

```sh
codex mcp add killswitch-<agent> --env KS_RELAY=https://usekillswitch.xyz --env KS_ACCOUNT=0x… --env KS_AGENT_ID=0x… --env KS_SESSION_KEY=0x… -- npx -y killswitch-wallet-mcp
```

Then start `codex` and ask: `check my wallet`.

### Any other MCP app

Add an MCP server that runs `npx -y killswitch-wallet-mcp` with the four values as environment variables.

**Tools the AI gets:** `wallet_status`, `wallet_send`, `wallet_swap`, `wallet_pay_x402`.

---

## 2. Web chat: claude.ai and ChatGPT

Nothing to install, works on web and phone. The app gets **its own agent**, created when you approve it; no key is copied.

### claude.ai

1. claude.ai → **Settings → Connectors → Add custom connector**.
2. Name: `Killswitch`. URL: `https://usekillswitch.xyz/mcp`.
3. Keep **Sign-in method: OAuth** and **OAuth client: Automatic registration (DCR)**. Click **Add**, then **Connect**.
4. Our sign-in page opens: connect your wallet on Base Sepolia, choose the protected wallet and the agent type (**Pay-per-use** for x402), then **sign twice** (create the agent, approve claude.ai).
5. Back in claude.ai, in a new chat: `check my wallet`.

### ChatGPT

1. ChatGPT → **Settings → Connectors** (developer mode on) → add a connector with `https://usekillswitch.xyz/mcp`.
2. Same sign-in and two signatures as above.
3. In a chat: `check my wallet`.

Custom connectors may need a paid Claude or ChatGPT plan. To disconnect: web app → **Settings → Connected AI apps → Disconnect**.

---

## 3. Frameworks

### Coinbase AgentKit (`killswitch-agentkit`)

Full guide: https://usekillswitch.xyz/docs/agentkit

**Set up first (once):** AgentKit is the easy one: it only needs **Node.js 20.6 or newer** from [nodejs.org](https://nodejs.org). Check with `node --version`. Then make a folder for the agent and open a terminal in it:

```sh
mkdir my-agent
cd my-agent
```

1. Install, in your project folder:

```sh
# new project only, first:
npm init -y
npm pkg set type=module

npm install killswitch-agentkit @coinbase/agentkit zod@3
```

(Already using AgentKit: `npm install killswitch-agentkit`.)

2. Save the four values as `.env`. Get them from the connect screen: **Frameworks → Coinbase AgentKit → Copy**.

```sh
KS_RELAY=https://usekillswitch.xyz
KS_ACCOUNT=0x…
KS_AGENT_ID=0x…
KS_SESSION_KEY=0x…
```

3. Save as `agent.mjs`:

```js
import { AgentKit } from "@coinbase/agentkit";
import { killswitchActionProvider, killswitchConfigFromEnv, killswitchWalletProvider } from "killswitch-agentkit";

const killswitch = killswitchConfigFromEnv();
const agentkit = await AgentKit.from({
  walletProvider: await killswitchWalletProvider(killswitch),
  actionProviders: [killswitchActionProvider(killswitch)],
});
const actions = agentkit.getActions(); // give these to your AI model as tools

// try it: the wallet's status, then a 1 USDC payment
const run = (name, args) => actions.find((a) => a.name === name).invoke(args);
console.log(await run("wallet_status", {}));
console.log(await run("wallet_send", { token: "USDC", to: "0xYourOwnAddress", amount: "1", reason: "test payment" }));
```

4. Run it:

```sh
node --env-file=.env agent.mjs
```

**Existing AgentKit agent:** add the `.env` lines and `killswitchActionProvider(killswitch)` to its action providers, use `killswitchWalletProvider` as its wallet, and move the money it spends into the protected wallet.

AgentKit gives an AI model its tools; the model itself (Claude, GPT, …) comes from your own agent code and its API key.

### ElizaOS (`killswitch-eliza`, v1 and v2)

Full guide: https://usekillswitch.xyz/docs/eliza

**Set up first (once):** ElizaOS needs more than AgentKit: its own tools and a working Eliza project, before Killswitch is added.

1. Install **Node.js 23.3 or newer** from [nodejs.org](https://nodejs.org) and **Bun** from [bun.sh](https://bun.sh) (on Windows, use Bun's official installer, not npm). Check with `node --version` and `bun --version`.
2. Install the ElizaOS command line tool:

```sh
bun i -g @elizaos/cli
```

3. Create a project and go into it:

```sh
elizaos create my-eliza-agent
cd my-eliza-agent
```

   It asks for an AI model (for example Anthropic) and its API key, and puts them in the project's `.env`. The key comes from the AI provider, not Killswitch (for Claude: https://console.anthropic.com).
4. Check the agent works **before** adding Killswitch: run `elizaos start`, open http://localhost:3000 and say hello. Stop it with Ctrl+C.

Then add Killswitch:

1. Install, in your Eliza project folder:

```sh
bun add killswitch-eliza
```

(or `npm install killswitch-eliza`)

2. Add the four values to the project's `.env`, each line starting at the beginning, no quotes. Get them from the connect screen: **Frameworks → ElizaOS → Copy**.

```sh
KS_RELAY=https://usekillswitch.xyz
KS_ACCOUNT=0x…
KS_AGENT_ID=0x…
KS_SESSION_KEY=0x…
```

3. Turn the plugin on. In `src/character.ts`, add one line to the `plugins` list:

```ts
plugins: [
  // … your plugins …
  'killswitch-eliza',
],
```

A JSON character instead takes `"killswitch-eliza"` in `"plugins"`, and can hold the values in `settings.secrets`.

4. Start it **in the project folder**, open http://localhost:3000 and ask `check my wallet`:

```sh
elizaos start
```

**Actions:** `KILLSWITCH_WALLET_STATUS`, `KILLSWITCH_SEND`, `KILLSWITCH_SWAP`, `KILLSWITCH_PAY_X402`. A wallet provider tells the agent its limits before it replies, so it refuses requests over its cap by itself.

If the agent doesn't reply at all, first check it works without Killswitch: its model plugin and API key.

### Virtuals GAME (`killswitch-game`)

Full guide: https://usekillswitch.xyz/docs/game

**Set up first (once):** like AgentKit, GAME is easy: **Node.js 20.6 or newer**, and a **GAME API key** from https://console.game.virtuals.io (sign in, create a project, copy its API key). The free tier (10 requests every 5 minutes) is enough to start. Then make a folder and open a terminal in it:

```sh
mkdir my-game-agent
cd my-game-agent
npm init -y
npm pkg set type=module
```

1. Install:

```sh
npm install killswitch-game @virtuals-protocol/game
```

(Already using GAME: `npm install killswitch-game`.)

2. Save as `.env` your GAME key and the four values. Get them from the connect screen: **Frameworks → Virtuals GAME → Copy**.

```sh
GAME_API_KEY=your-game-api-key
KS_RELAY=https://usekillswitch.xyz
KS_ACCOUNT=0x…
KS_AGENT_ID=0x…
KS_SESSION_KEY=0x…
```

3. Save as `agent.mjs`:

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

4. Run it:

```sh
node --env-file=.env agent.mjs
```

**Functions:** `wallet_status`, `wallet_send`, `wallet_swap`, `wallet_pay_x402`, in one worker. A GAME agent works towards its goal **on its own**, deciding each step what to do; it sees its limits on every step, and a refused payment is reported as failed with the instruction not to retry it.

**Existing GAME agent:** add `killswitchWorker(killswitchConfigFromEnv())` to its `workers` and the four `KS_` lines to its environment, and move the money it spends into the protected wallet.

---

## 4. SDK (own code)

Full guide: https://usekillswitch.xyz/docs/sdk

```ts
import { createKillswitchAgent } from "./packages/sdk/index.js";

const agent = createKillswitchAgent({
  relayUrl: process.env.KS_RELAY!,
  account: process.env.KS_ACCOUNT as `0x${string}`,
  agentId: process.env.KS_AGENT_ID as `0x${string}`,
  sessionKey: process.env.KS_SESSION_KEY as `0x${string}`,
});

await agent.status();                                                    // caps, rules, what's left
await agent.transfer("USDC", "0x…", "1", "pay the invoice");            // send
await agent.swap("USDC", "WETH", "10", "buy ETH");                       // swap (Trading / Auto-buy)
await agent.payX402("https://x402.org/protected", { maxAmount: "0.05" }); // pay an x402 site (Pay-per-use)
```

---

## Try it: what to ask the agent

| Ask | What happens |
|---|---|
| `check my wallet` | Balances, the agent's limits and what's left today |
| `send 1 USDC to 0x…` | Paid at once, or **held** for you the first time to a new address (approve it in the web app) |
| `send 50 USDC to 0x…` (over the cap) | Refused: the agent knows its limit, and the contract blocks it anyway |
| `buy the content at https://x402.org/protected, pay up to 0.05 USDC` | Pay-per-use agent only: pays 0.01 Circle USDC and returns the page |

## What the results mean

| Status | Meaning |
|---|---|
| **Confirmed / Done** | Paid on-chain; the transaction link is in **Activity** |
| **Held / Needs you** | The guardian wants your OK (new recipient, unusual amount). Approve or deny in the web app |
| **Blocked** | The contract refused it: over the cap, not allowed for this agent type, paused or expired. Nothing moved |
| **Stopped · agent paused** | Looked like an attack (e.g. draining to an unknown address). The agent is paused until you resume it |

## Stopping agents

In the web app: **pause** or **remove** one agent, or **KILL ALL** to stop every agent at once. A stopped agent's key can do nothing, whichever app holds it.

## Troubleshooting

| What you see | Fix |
|---|---|
| "not a Killswitch account" | `KS_ACCOUNT` is wrong, or from another network. Use the values shown for this agent on Base Sepolia |
| The AI doesn't see the wallet tools | Restart the AI app after adding the server; for Claude Code check `claude mcp list` |
| Claude Code command fails on Windows | Run it in PowerShell, not Command Prompt |
| claude.ai says the connector already exists | Remove the old connector completely, then add it again |
| A payment shows "Needs you" | Approve or deny it in the web app under **Activity** |
| x402: "this site asks for a payment this wallet can't make" | The site wants another network or token. Killswitch pays x402 in Circle USDC on Base Sepolia, with a Pay-per-use agent |
