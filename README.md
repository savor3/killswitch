# Killswitch

**Humans set the limits. Machines obey.**

> On-chain spending limits, a guardian and an emergency stop for AI agents that handle money.
> Read the [whitepaper](docs/Killswitch_Whitepaper.pdf) · [technical architecture](docs/Killswitch_Technical_Architecture.pdf) · [docs](https://usekillswitch.xyz/docs)

**Status:** MVP, unaudited, live on **Base Sepolia** (testnet) only. Do not use with real funds.

Killswitch lets a wallet owner give an AI agent a narrow, capped, expiring permission instead of their keys.
The wallet contract enforces the limits, a guardian checks every operation, and one button stops every agent.

- **Web app:** https://usekillswitch.xyz/app
- **Docs:** https://usekillswitch.xyz/docs
- **Hosted connector (claude.ai, ChatGPT):** https://usekillswitch.xyz/mcp

## How it works

1. The owner creates a **protected wallet** (a smart contract they control) and adds money to it.
2. The owner adds an **agent** from a template (Payments, Pay-per-use, Trading, Auto-buy). The agent gets its own session key with:
   - an allowlist of what it may call (which token, which function)
   - a cap per token per period (for example 5 USDC a day)
   - an expiry, and a co-sign line above which the guardian must also sign
3. The agent connects from its AI app (Claude, ChatGPT, AgentKit, ElizaOS, own code). Every payment, swap or x402 purchase goes through the **relay and guardian**, which simulate it, score the risk, ask an AI review in the grey zone, and then allow, co-sign, **hold it for the owner**, or reject it and pause the agent.
4. The **contract** enforces the limits no matter what: an agent that bypasses the relay still cannot spend over its cap.
5. The owner can **pause, revoke, or kill all agents** at any time from the web app.

## Agent types

Each agent is added from a template. The template decides what the agent **can** call; the contract refuses anything else, even if the agent tries. The owner picks the daily cap when adding the agent (the choices are listed below, the default in bold).

| Type | What it's for | Can | Can't | Daily cap | Guardian co-signs above |
|---|---|---|---|---|---|
| **Payments** | Pay invoices, vendors and people | Send test USDC (new recipients are checked by the guardian) | Trade or swap; touch WETH or ETH | 25 / **50** / 100 / 500 USDC | 20 USDC |
| **Pay-per-use** | Tiny payments for APIs, data and tools, including **x402** paid sites | Pay x402 sites per request; send small payments in test USDC and Circle USDC | Trade or swap; spend more than its budget | 1 / **5** / 10 USDC (and the same in Circle USDC) | 2 USDC |
| **Trading** | Trade between USDC and WETH | Swap USDC ↔ WETH on the approved exchange | Send funds to any address; use any other exchange or app | 50 / **100** / 500 / 1000 USDC, plus 0.05 WETH | 50 USDC |
| **Auto-buy** | Buy ETH regularly (dollar-cost averaging) | Buy WETH with USDC on the approved exchange | Sell WETH; send funds to any address | 10 / **20** / 50 / 100 USDC | 20 USDC |

Only **Pay-per-use** can pay real x402 sites, because they ask for Circle USDC. Swaps approve exactly the amount swapped, so an agent never leaves an open approval behind. Caps reset every 24 hours.

## Connect an AI agent

Create an agent in the web app; its connect screen shows the exact steps for each app, with your values filled in. Step-by-step for every app: [CONNECT_AGENTS.md](CONNECT_AGENTS.md).

| AI app | How it connects |
|---|---|
| **claude.ai, ChatGPT** (web, phone) | Add a custom connector with `https://usekillswitch.xyz/mcp`, sign in with your wallet and approve. Nothing to install. |
| **Claude Code, Claude Desktop, Cursor, VS Code, Codex** | The local MCP server `killswitch-wallet-mcp` (one command or config block from the connect screen) |
| **Coinbase AgentKit** | `killswitch-agentkit`: a wallet provider and action provider ([guide](https://usekillswitch.xyz/docs/agentkit)) |
| **ElizaOS** (v1 and v2) | `killswitch-eliza` plugin ([guide](https://usekillswitch.xyz/docs/eliza)) |
| **Virtuals GAME** | `killswitch-game`: a GAME worker with the wallet functions ([guide](https://usekillswitch.xyz/docs/game)) |
| **Own code** | The agent SDK in `packages/sdk` ([guide](https://usekillswitch.xyz/docs/sdk)) |

Every agent gets the same actions: **wallet status**, **send**, **swap**, and **pay an x402 site**.

### Packages on npm

| Package | For | Install |
|---|---|---|
| [`killswitch-wallet-mcp`](https://www.npmjs.com/package/killswitch-wallet-mcp) | Claude Code, Claude Desktop, Cursor, VS Code, Codex (MCP server, run with npx) | `npx -y killswitch-wallet-mcp` |
| [`killswitch-agentkit`](https://www.npmjs.com/package/killswitch-agentkit) | Coinbase AgentKit | `npm install killswitch-agentkit @coinbase/agentkit zod@3` |
| [`killswitch-eliza`](https://www.npmjs.com/package/killswitch-eliza) | ElizaOS v1 and v2 | `bun add killswitch-eliza` (or `npm install killswitch-eliza`) |
| [`killswitch-game`](https://www.npmjs.com/package/killswitch-game) | Virtuals GAME | `npm install killswitch-game @virtuals-protocol/game` |

Their source is in `packages/mcp`, `packages/agentkit`, `packages/eliza` and `packages/game`. Each needs the agent's four values (`KS_RELAY`, `KS_ACCOUNT`, `KS_AGENT_ID`, `KS_SESSION_KEY`), shown on the agent's connect screen.

### x402 (pay-per-request websites)

An agent can pay websites that charge per request with HTTP 402 ([x402](https://x402.org), v1 and v2). The wallet approves one exact EIP-3009 transfer through Killswitch, so the payment counts against the agent's cap, goes through the guardian, and is checked on-chain (ERC-1271). The guardian remembers where each site is paid and stops the agent if a known site suddenly asks to be paid at a different wallet.

Tested end to end on Base Sepolia against the public x402 demo (`https://x402.org/protected`), settled by the official x402 facilitator.

## Testnet deployment (Base Sepolia, chain 84532)

| Contract | Address |
|---|---|
| Factory | `0x5972d1045f21c490c8cf7a9c6e7fe8b2be49b699` |
| Test USDC (faucet in the web app) | `0x41779ab80d29ae3f7ad1982282f547a0f0723de9` |
| Test WETH | `0x80f61311f0e80d16c464564da4154e95cd3f2d70` |
| Test DEX | `0x9ebf7617a97378fad6132ce05f39036e61d00717` |
| Circle USDC (x402 payments only, from [faucet.circle.com](https://faucet.circle.com)) | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |

Full details in [`deployments/84532.json`](deployments/84532.json). Gas for the owner's wallet: Base Sepolia ETH from a public faucet.

## Run it locally

Needs Node 22+ and [Foundry](https://book.getfoundry.sh) (`anvil`, `forge`).

```bash
npm install
./start.sh          # local chain + contracts + relay/guardian + web app
npm run demo        # honest work + 4 attacks, prints what the attacker got
./stop.sh
```

- Web app: http://localhost:5175 (uses the local dev wallet automatically)
- Relay API: http://localhost:8787
- `npm run traffic -- <wallet address>`: a payments bot makes a normal, a first-time and a suspicious payment, so you can watch the app react
- AI review of grey-zone operations needs `ANTHROPIC_API_KEY` in `.env` (see `.env.example`). Without it, those operations are held for the owner.

## Tests

| Command | What it checks |
|---|---|
| `npm test` | Contract tests (39), including a fuzz test that a cap can never be exceeded and the x402 approval rules |
| `npm run typecheck` | TypeScript across relay, SDK, MCP, plugins and web app |
| `npx tsx scripts/x402-checks.ts` | x402 end to end: new site held and approved, known site paid at once, price limit, over the cap, site changing its wallet, paused agent (also x402 v2) |
| `npx tsx scripts/testnet-checks.ts` | Core payments, caps, guardian and kill switch against a live relay |
| `npx tsx scripts/remote-mcp-checks.ts` | The hosted connector: OAuth sign-in, tools, disconnect |
| `npm run mcp:smoke` | The MCP server as a client sees it |

Scripts that run against a live network need `KS_RELAY`, `KS_DEPLOYMENT` and a funded `KS_OWNER_KEY`; see the comment at the top of each script.

## What's inside

| Part | Path | What it does |
|---|---|---|
| Wallet contract | `contracts/src/KillswitchAccount.sol` | Owner has full control. Agents get session keys with a call allowlist, per-token caps per period (measured by real balance change), expiry, a guardian co-sign threshold, pause, revoke and kill-all. x402 approvals (EIP-3009 + ERC-1271). The guardian can pause and co-sign only, never spend or widen limits. Agents can't leave open token approvals. |
| Factory + test tokens | `contracts/src/KillswitchFactory.sol`, `contracts/src/mocks/` | Creates wallets; test USDC/WETH with a faucet; a fixed-price test DEX |
| Relay + guardian | `services/relay/` | Checks the agent's signature, simulates the operation, scores it (new recipient, cap-hugging, velocity, blocklist, slippage, x402 site changes), asks an AI review in the grey zone, then allows, co-signs, holds for the owner, or rejects and pauses the agent on-chain. The indexer catches operations that bypass the relay. Also hosts the remote MCP connector with OAuth 2.1 (`remote.ts`). |
| Shared protocol | `shared/` | ABIs, typed data, x402 message formats used by every part |
| Agent SDK | `packages/sdk/` | `createKillswitchAgent({...})`: `status()`, `transfer()`, `swap()`, `payX402()`; `actions.ts` is the framework-neutral action set the plugins build on |
| MCP server | `packages/mcp/` | `wallet_status`, `wallet_send`, `wallet_swap`, `wallet_pay_x402` for Claude Code, Desktop, Cursor, VS Code, Codex |
| AgentKit plugin | `packages/agentkit/` | Coinbase AgentKit wallet provider + action provider |
| ElizaOS plugin | `packages/eliza/` | ElizaOS actions and wallet provider, v1 and v2 |
| Virtuals GAME worker | `packages/game/` | A GAME worker with the four wallet functions, and the wallet's limits as its environment |
| Web app | `apps/dashboard/` | Create a wallet, add test money, add agents from templates, connect them to an AI app, see caps live, approve or deny held operations, pause, resume, revoke, KILL ALL |
| Website + docs | `apps/landing/` | usekillswitch.xyz and `/docs` (Markdown in `apps/landing/src/docs/`) |
| Deploy | `scripts/deploy.ts`, `deployments/` | Contract deployment and the deployed addresses per chain |

## Deploy to a testnet

```bash
KS_RPC=https://sepolia.base.org KS_DEPLOYER_KEY=0x… npx tsx scripts/deploy.ts
KS_DEPLOYMENT=deployments/84532.json KS_RELAYER_KEY=0x… KS_GUARDIAN_KEY=0x… npm run relay
```

- The relayer and guardian addresses need a little Base Sepolia ETH for gas.
- Set `KS_CIRCLE_USDC=0x036CbD53842c5426634e7929541eC2318f3dCF7e` when deploying to add Circle USDC for x402.
- The hosted connector needs `KS_MASTER_KEY` (32 random bytes, hex): it encrypts the agent keys the relay holds for claude.ai and ChatGPT.
- `npm run build` and `npm run landing:build` build the web app and website.

Never commit `.env` files or private keys.

## Differences from the architecture plan (deliberate, for the MVP)

- **Own wallet contract instead of ERC-4337/7579 modules.** Same rules, no bundler infrastructure. The policy logic in `_run()` ports directly to a 7579 validator + hook later.
- **Caps are per token**, not in USD (needs a price oracle).
- **TypeScript + SQLite** backend instead of Go + MongoDB: one language across relay, SDK, MCP, plugins and web app, and no database to run.
- **Guardian and relayer keys are environment variables.** Production would use a KMS.

## License

MIT, see [LICENSE](LICENSE).
