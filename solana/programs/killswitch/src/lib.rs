//! Killswitch for Solana: a protected wallet whose owner gives AI agents narrow, capped, expiring permission to pay,
//! with a guardian that can pause agents and co-sign large payments, and a kill switch that voids every agent at once.
//! The Solana counterpart of contracts/src/KillswitchAccount.sol (Base), same rules:
//! - the owner has full control (grant, revoke, unpause, change guardian, withdraw, kill all);
//! - an agent can only pay tokens it has a cap for, within the cap per period, before its permission expires;
//! - a payment above the agent's co-sign line also needs the guardian's signature;
//! - the guardian can pause agents and co-sign, never spend, grant or widen a limit;
//! - an agent signs each payment request with its own key (off-chain, ed25519); anyone (the relay) submits it and pays
//!   the network fee, so the agent needs no SOL; a one-time nonce and a deadline stop replays.
//! Money sits in token accounts owned by the wallet's vault address (a program address no one holds a key for).
//! Swaps (trading, auto-buy): the owner lets an agent swap through one exchange program, into tokens it names. The
//! agent signs "at most X of A for at least Y of B"; the wallet is measured before and after the exchange runs: no
//! more than X of A spent (and within A's cap), at least Y of B received, no other token account of the wallet
//! touched, no approval or close right left behind.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::{instruction::{AccountMeta, Instruction}, program::invoke_signed};
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

declare_id!("2XD6xabuMTXWXv6YSiJYVGf9EJiQRQCKEhq4UaTHJxf7");

pub const WALLET_SEED: &[u8] = b"wallet";
pub const VAULT_SEED: &[u8] = b"vault";
pub const AGENT_SEED: &[u8] = b"agent";
pub const SWAP_SEED: &[u8] = b"swap";
pub const FUNDING_SEED: &[u8] = b"funding";
/// how many tokens an agent may be allowed to buy
pub const MAX_BUY_MINTS: usize = 4;
/// Domain tag of the message an agent signs for one swap.
pub const SWAP_TAG: &[u8; 16] = b"KILLSWITCH_SW_V1";
pub const MAX_LIMITS: usize = 4;
pub const MAX_LABEL: usize = 32;
/// Domain tag of the message an agent signs for one payment.
pub const OP_TAG: &[u8; 16] = b"KILLSWITCH_OP_V1";
/// Solana's native ed25519 signature-verification program.
pub const ED25519_PROGRAM: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");

#[program]
pub mod killswitch {
    use super::*;

    /// A new protected wallet for the signer (its owner), with a guardian.
    pub fn create_wallet(ctx: Context<CreateWallet>, salt: [u8; 32], guardian: Pubkey) -> Result<()> {
        let w = &mut ctx.accounts.wallet;
        w.owner = ctx.accounts.owner.key();
        w.guardian = guardian;
        w.epoch = 0;
        w.salt = salt;
        w.bump = ctx.bumps.wallet;
        w.vault_bump = Pubkey::find_program_address(&[VAULT_SEED, w.key().as_ref()], &crate::ID).1;
        emit!(WalletCreated { wallet: w.key(), owner: w.owner, guardian });
        Ok(())
    }

    /// Give (or re-give) an agent its permission: its key, expiry and caps. Owner only. A re-grant keeps the nonce
    /// moving forward, so old signed requests can never be replayed.
    pub fn grant(
        ctx: Context<Grant>,
        agent_id: [u8; 32],
        label: String,
        session_key: Pubkey,
        valid_until: i64,
        limits: Vec<LimitInput>,
    ) -> Result<()> {
        require!(limits.len() <= MAX_LIMITS, KsError::TooMany);
        require!(label.len() <= MAX_LABEL, KsError::LabelTooLong);
        let mut out = Vec::with_capacity(limits.len());
        for l in &limits {
            require!(l.period > 0, KsError::BadPeriod);
            require!(out.iter().all(|x: &Limit| x.mint != l.mint), KsError::DuplicateMint);
            out.push(Limit { mint: l.mint, max_per_period: l.max_per_period, cosign_above: l.cosign_above, period: l.period, window_start: 0, used: 0 });
        }
        let wallet = &ctx.accounts.wallet;
        let a = &mut ctx.accounts.agent;
        a.wallet = wallet.key();
        a.agent_id = agent_id;
        a.label = label;
        a.session_key = session_key;
        a.valid_until = valid_until;
        a.epoch = wallet.epoch;
        a.paused = false;
        a.exists = true;
        a.limits = out;
        a.bump = ctx.bumps.agent;
        emit!(AgentGranted { wallet: wallet.key(), agent_id, session_key, valid_until });
        Ok(())
    }

    /// Remove an agent's permission. Owner only.
    pub fn revoke(ctx: Context<OwnerOnAgent>) -> Result<()> {
        let a = &mut ctx.accounts.agent;
        a.exists = false;
        a.session_key = Pubkey::default();
        a.limits.clear();
        emit!(AgentRevoked { wallet: ctx.accounts.wallet.key(), agent_id: a.agent_id });
        Ok(())
    }

    /// Stop an agent. The owner or the guardian.
    pub fn pause(ctx: Context<Pause>) -> Result<()> {
        let w = &ctx.accounts.wallet;
        let who = ctx.accounts.signer.key();
        require!(who == w.owner || who == w.guardian, KsError::NotOwnerOrGuardian);
        require!(ctx.accounts.agent.exists, KsError::UnknownAgent);
        ctx.accounts.agent.paused = true;
        emit!(AgentPaused { wallet: w.key(), agent_id: ctx.accounts.agent.agent_id, by: who });
        Ok(())
    }

    /// Only the owner can start an agent again: the guardian can stop, never start.
    pub fn unpause(ctx: Context<OwnerOnAgent>) -> Result<()> {
        require!(ctx.accounts.agent.exists, KsError::UnknownAgent);
        ctx.accounts.agent.paused = false;
        emit!(AgentUnpaused { wallet: ctx.accounts.wallet.key(), agent_id: ctx.accounts.agent.agent_id });
        Ok(())
    }

    /// The big red button: every agent permission dies at once. Owner only.
    pub fn kill_all(ctx: Context<OwnerOnWallet>) -> Result<()> {
        let w = &mut ctx.accounts.wallet;
        w.epoch = w.epoch.checked_add(1).unwrap();
        emit!(KilledAll { wallet: w.key(), epoch: w.epoch });
        Ok(())
    }

    pub fn set_guardian(ctx: Context<OwnerOnWallet>, guardian: Pubkey) -> Result<()> {
        ctx.accounts.wallet.guardian = guardian;
        emit!(GuardianChanged { wallet: ctx.accounts.wallet.key(), guardian });
        Ok(())
    }

    /// The owner can always move the wallet's tokens: Killswitch never stands between an owner and their funds.
    pub fn owner_withdraw(ctx: Context<OwnerWithdraw>, amount: u64) -> Result<()> {
        let wallet = ctx.accounts.wallet.key();
        let seeds: &[&[u8]] = &[VAULT_SEED, wallet.as_ref(), &[ctx.accounts.wallet.vault_bump]];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.from.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.to.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[seeds],
            ),
            amount,
            ctx.accounts.mint.decimals,
        )
    }

    /// Fund from the owner's own wallet (Phantom, Solflare…): the owner lets this wallet top itself up from a token
    /// account, at most `max_per_period` every `period` seconds: their own, or one in another wallet of theirs. That
    /// account's holder approves the wallet's vault as its delegate (an SPL `approve`, in the same transaction); the
    /// money stays there until a payment needs it.
    pub fn set_funding(ctx: Context<SetFunding>, max_per_period: u64, period: i64) -> Result<()> {
        require!(period > 0, KsError::BadPeriod);
        let f = &mut ctx.accounts.funding;
        let fresh = f.wallet == Pubkey::default();
        f.wallet = ctx.accounts.wallet.key();
        f.mint = ctx.accounts.mint.key();
        f.source = ctx.accounts.source.key();
        f.max_per_period = max_per_period;
        f.period = period;
        if fresh {
            f.window_start = 0;
            f.used = 0;
        }
        f.bump = ctx.bumps.funding;
        emit!(FundingSet { wallet: f.wallet, mint: f.mint, source: f.source, max_per_period, period });
        Ok(())
    }

    /// Stop funding from the owner's account (the owner also revokes the approve, in the same transaction).
    pub fn remove_funding(ctx: Context<RemoveFunding>) -> Result<()> {
        emit!(FundingRemoved { wallet: ctx.accounts.wallet.key(), mint: ctx.accounts.funding.mint });
        Ok(())
    }

    /// Top the wallet up from the owner's own account: only the guardian (when an agent's payment needs it), only
    /// into this wallet's vault, only up to the limit the owner set for the period, and only as far as the owner's
    /// approve still allows (the token program checks that). The agent's own caps apply when the money goes out.
    pub fn fund(ctx: Context<Fund>, amount: u64) -> Result<()> {
        require!(amount > 0, KsError::ZeroAmount);
        require_keys_eq!(ctx.accounts.guardian.key(), ctx.accounts.wallet.guardian, KsError::NotGuardian);
        let now = Clock::get()?.unix_timestamp;
        let f = &mut ctx.accounts.funding;
        if now >= f.window_start.saturating_add(f.period) {
            f.window_start = now;
            f.used = 0;
        }
        let used = f.used.checked_add(amount).ok_or(KsError::FundingLimit)?;
        require!(used <= f.max_per_period, KsError::FundingLimit);
        f.used = used;
        let wallet = ctx.accounts.wallet.key();
        let seeds: &[&[u8]] = &[VAULT_SEED, wallet.as_ref(), &[ctx.accounts.wallet.vault_bump]];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.source.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.to.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[seeds],
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        emit!(Funded { wallet, mint: f.mint, amount, used_this_period: f.used });
        Ok(())
    }

    /// An agent's payment: `amount` of `mint` from the wallet to `to`. The agent signed the request (the ed25519
    /// instruction just before this one); anyone submits it. Checked here, whatever the relay did: the agent is live,
    /// the request is signed by its key for exactly this payment, the nonce is the next one, the deadline hasn't
    /// passed, the token is one it has a cap for, the cap holds, and the guardian co-signs above the line.
    pub fn agent_transfer(ctx: Context<AgentTransfer>, amount: u64, nonce: u64, deadline: i64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let wallet = &ctx.accounts.wallet;
        let a = &mut ctx.accounts.agent;
        require!(a.exists, KsError::UnknownAgent);
        require!(a.epoch == wallet.epoch, KsError::AgentKilled);
        require!(!a.paused, KsError::AgentIsPaused);
        require!(now <= a.valid_until, KsError::PermissionExpired);
        require!(now <= deadline, KsError::DeadlinePassed);
        require!(nonce == a.nonce, KsError::BadNonce);
        require!(amount > 0, KsError::ZeroAmount);
        // an agent allowed to swap (trading, auto-buy) may not pay anyone: its caps are for swapping
        let sr = &ctx.accounts.swap_rules;
        if *sr.owner == crate::ID && sr.data_len() > 8 {
            let rules = SwapRules::try_deserialize(&mut &sr.try_borrow_data()?[..])?;
            require!(rules.buy_mints.is_empty(), KsError::SwapAgentCannotPay);
        }

        // the agent's signature over exactly this payment
        let mint = ctx.accounts.mint.key();
        let to = ctx.accounts.to.key();
        let msg = op_message(&wallet.key(), &a.agent_id, &mint, &to, amount, nonce, deadline);
        verify_previous_ed25519(&ctx.accounts.instructions, &a.session_key, &msg)?;
        a.nonce = a.nonce.checked_add(1).unwrap();

        // the cap: only a capped token, within its cap this period
        let l = a.limits.iter_mut().find(|l| l.mint == mint).ok_or(KsError::TokenNotAllowed)?;
        if now >= l.window_start.saturating_add(l.period) {
            l.window_start = now;
            l.used = 0;
        }
        let used = l.used.checked_add(amount).ok_or(KsError::CapExceeded)?;
        require!(used <= l.max_per_period, KsError::CapExceeded);
        l.used = used;
        if amount > l.cosign_above {
            match &ctx.accounts.guardian {
                Some(g) if g.key() == wallet.guardian => {}
                _ => return err!(KsError::CosignRequired),
            }
        }
        let cosigned = ctx.accounts.guardian.is_some();

        let wkey = wallet.key();
        let seeds: &[&[u8]] = &[VAULT_SEED, wkey.as_ref(), &[wallet.vault_bump]];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.from.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.to.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[seeds],
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        emit!(AgentPaid { wallet: wkey, agent_id: a.agent_id, mint, to, amount, nonce, cosigned, submitter: ctx.accounts.submitter.key() });
        Ok(())
    }

    /// Let an agent swap: through `dex_program` only, buying only `buy_mints` (what it pays with is limited by its caps).
    /// An empty list turns swapping off. Owner only.
    pub fn set_swap(ctx: Context<SetSwap>, agent_id: [u8; 32], dex_program: Pubkey, buy_mints: Vec<Pubkey>) -> Result<()> {
        require!(buy_mints.len() <= MAX_BUY_MINTS, KsError::TooMany);
        let r = &mut ctx.accounts.swap_rules;
        r.wallet = ctx.accounts.wallet.key();
        r.agent_id = agent_id;
        r.dex_program = dex_program;
        r.buy_mints = buy_mints;
        r.bump = ctx.bumps.swap_rules;
        emit!(SwapRulesSet { wallet: r.wallet, agent_id, dex_program, buy_mints: r.buy_mints.clone() });
        Ok(())
    }

    /// An agent's swap: at most `amount_in` of `in_mint` for at least `min_out` of `out_mint`, through the exchange the
    /// owner allowed (its instruction is `dex_data`, its accounts the remaining accounts; the vault signs it). The
    /// agent signed the request; the wallet is measured before and after.
    pub fn agent_swap<'info>(ctx: Context<'info, AgentSwap<'info>>, amount_in: u64, min_out: u64, nonce: u64, deadline: i64, dex_data: Vec<u8>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let wkey = ctx.accounts.wallet.key();
        let (w_epoch, w_guardian, vault_bump) = (ctx.accounts.wallet.epoch, ctx.accounts.wallet.guardian, ctx.accounts.wallet.vault_bump);
        let in_mint = ctx.accounts.in_mint.key();
        let out_mint = ctx.accounts.out_mint.key();
        let dex = ctx.accounts.dex_program.key();
        require!(in_mint != out_mint, KsError::SameToken);
        require!(amount_in > 0 && min_out > 0, KsError::ZeroAmount);
        require!(ctx.accounts.dex_program.executable, KsError::SwapNotAllowed);
        {
            let r = &ctx.accounts.swap_rules;
            require_keys_eq!(dex, r.dex_program, KsError::SwapNotAllowed);
            require!(r.buy_mints.contains(&out_mint), KsError::SwapNotAllowed);
        }
        let agent_id;
        {
            let a = &mut ctx.accounts.agent;
            require!(a.exists, KsError::UnknownAgent);
            require!(a.epoch == w_epoch, KsError::AgentKilled);
            require!(!a.paused, KsError::AgentIsPaused);
            require!(now <= a.valid_until, KsError::PermissionExpired);
            require!(now <= deadline, KsError::DeadlinePassed);
            require!(nonce == a.nonce, KsError::BadNonce);
            let msg = swap_message(&wkey, &a.agent_id, &in_mint, &out_mint, amount_in, min_out, &dex, nonce, deadline);
            verify_previous_ed25519(&ctx.accounts.instructions, &a.session_key, &msg)?;
            a.nonce = a.nonce.checked_add(1).unwrap();
            agent_id = a.agent_id;
            // what it pays with must be capped; above the co-sign line the guardian signs too
            let l = a.limits.iter().find(|l| l.mint == in_mint).ok_or(KsError::TokenNotAllowed)?;
            if amount_in > l.cosign_above {
                match &ctx.accounts.guardian {
                    Some(g) if g.key() == w_guardian => {}
                    _ => return err!(KsError::CosignRequired),
                }
            }
        }

        // the exchange may only see the wallet's two token accounts of this swap
        let vault = ctx.accounts.vault.key();
        let (vin, vout) = (ctx.accounts.vault_in.key(), ctx.accounts.vault_out.key());
        for acc in ctx.remaining_accounts.iter() {
            let token_owned = *acc.owner == anchor_spl::token::ID || *acc.owner == anchor_spl::token_2022::ID;
            if token_owned && acc.data_len() >= 165 && acc.key() != vin && acc.key() != vout {
                let d = acc.try_borrow_data()?;
                require!(&d[32..64] != vault.as_ref(), KsError::ForeignVaultAccount);
            }
        }

        let before_in = ctx.accounts.vault_in.amount;
        let before_out = ctx.accounts.vault_out.amount;
        let metas: Vec<AccountMeta> = ctx
            .remaining_accounts
            .iter()
            .map(|a| AccountMeta { pubkey: a.key(), is_signer: a.is_signer || a.key() == vault, is_writable: a.is_writable })
            .collect();
        let mut infos: Vec<AccountInfo<'info>> = ctx.remaining_accounts.to_vec();
        infos.push(ctx.accounts.dex_program.to_account_info());
        let seeds: &[&[u8]] = &[VAULT_SEED, wkey.as_ref(), &[vault_bump]];
        invoke_signed(&Instruction { program_id: dex, accounts: metas, data: dex_data }, &infos, &[seeds])?;

        // measured after
        ctx.accounts.vault_in.reload()?;
        ctx.accounts.vault_out.reload()?;
        for t in [&ctx.accounts.vault_in, &ctx.accounts.vault_out] {
            require_keys_eq!(t.owner, vault, KsError::SwapTamper);
            require!(t.delegate.is_none() && t.close_authority.is_none(), KsError::SwapTamper);
        }
        let spent = before_in.checked_sub(ctx.accounts.vault_in.amount).ok_or(KsError::SwapTamper)?;
        let got = ctx.accounts.vault_out.amount.checked_sub(before_out).ok_or(KsError::SwapTamper)?;
        require!(spent <= amount_in, KsError::SwapOverspent);
        require!(got >= min_out, KsError::SwapTooLittle);

        // the cap, on what was really spent
        let a = &mut ctx.accounts.agent;
        let l = a.limits.iter_mut().find(|l| l.mint == in_mint).ok_or(KsError::TokenNotAllowed)?;
        if now >= l.window_start.saturating_add(l.period) {
            l.window_start = now;
            l.used = 0;
        }
        let used = l.used.checked_add(spent).ok_or(KsError::CapExceeded)?;
        require!(used <= l.max_per_period, KsError::CapExceeded);
        l.used = used;
        emit!(AgentSwapped {
            wallet: wkey, agent_id, in_mint, out_mint, spent, got, nonce,
            cosigned: ctx.accounts.guardian.is_some(), submitter: ctx.accounts.submitter.key(),
        });
        Ok(())
    }
}

/// The exact bytes an agent signs for one swap:
/// tag | program | wallet | agent | in_mint | out_mint | amount_in | min_out | exchange program | nonce | deadline.
#[allow(clippy::too_many_arguments)]
pub fn swap_message(wallet: &Pubkey, agent_id: &[u8; 32], in_mint: &Pubkey, out_mint: &Pubkey, amount_in: u64, min_out: u64, dex: &Pubkey, nonce: u64, deadline: i64) -> Vec<u8> {
    let mut m = Vec::with_capacity(16 + 32 * 6 + 32);
    m.extend_from_slice(SWAP_TAG);
    m.extend_from_slice(crate::ID.as_ref());
    m.extend_from_slice(wallet.as_ref());
    m.extend_from_slice(agent_id);
    m.extend_from_slice(in_mint.as_ref());
    m.extend_from_slice(out_mint.as_ref());
    m.extend_from_slice(&amount_in.to_le_bytes());
    m.extend_from_slice(&min_out.to_le_bytes());
    m.extend_from_slice(dex.as_ref());
    m.extend_from_slice(&nonce.to_le_bytes());
    m.extend_from_slice(&deadline.to_le_bytes());
    m
}

/// The exact bytes an agent signs for one payment: tag | program | wallet | agent | mint | to | amount | nonce | deadline.
pub fn op_message(wallet: &Pubkey, agent_id: &[u8; 32], mint: &Pubkey, to: &Pubkey, amount: u64, nonce: u64, deadline: i64) -> Vec<u8> {
    let mut m = Vec::with_capacity(16 + 32 * 5 + 24);
    m.extend_from_slice(OP_TAG);
    m.extend_from_slice(crate::ID.as_ref());
    m.extend_from_slice(wallet.as_ref());
    m.extend_from_slice(agent_id);
    m.extend_from_slice(mint.as_ref());
    m.extend_from_slice(to.as_ref());
    m.extend_from_slice(&amount.to_le_bytes());
    m.extend_from_slice(&nonce.to_le_bytes());
    m.extend_from_slice(&deadline.to_le_bytes());
    m
}

/// The instruction just before this one must be the ed25519 program verifying ONE signature by `key` over `msg`, with
/// its key, signature and message all inside that same instruction (so nothing can point elsewhere).
fn verify_previous_ed25519(ix_sysvar: &AccountInfo, key: &Pubkey, msg: &[u8]) -> Result<()> {
    let current = load_current_index_checked(ix_sysvar)? as usize;
    require!(current > 0, KsError::MissingSignature);
    let ix = load_instruction_at_checked(current - 1, ix_sysvar)?;
    require_keys_eq!(ix.program_id, ED25519_PROGRAM, KsError::MissingSignature);
    let d = &ix.data;
    require!(d.len() >= 16 && d[0] == 1, KsError::BadSignature);
    let u16_at = |i: usize| u16::from_le_bytes([d[i], d[i + 1]]) as usize;
    let (sig_off, sig_ix, pk_off, pk_ix, msg_off, msg_len, msg_ix) =
        (u16_at(2), u16_at(4), u16_at(6), u16_at(8), u16_at(10), u16_at(12), u16_at(14));
    let this = u16::MAX as usize;
    require!(sig_ix == this && pk_ix == this && msg_ix == this, KsError::BadSignature);
    require!(sig_off + 64 <= d.len() && pk_off + 32 <= d.len() && msg_off + msg_len <= d.len(), KsError::BadSignature);
    require!(&d[pk_off..pk_off + 32] == key.as_ref(), KsError::BadSignature);
    require!(&d[msg_off..msg_off + msg_len] == msg, KsError::BadSignature);
    Ok(())
}

// ------------------------------------------------------------------ state
#[account]
#[derive(InitSpace)]
pub struct Wallet {
    pub owner: Pubkey,
    pub guardian: Pubkey,
    /// bumped by kill_all(): every agent granted under an older epoch is void
    pub epoch: u64,
    pub salt: [u8; 32],
    pub bump: u8,
    pub vault_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Agent {
    pub wallet: Pubkey,
    pub agent_id: [u8; 32],
    #[max_len(MAX_LABEL)]
    pub label: String,
    pub session_key: Pubkey,
    pub valid_until: i64,
    pub epoch: u64,
    pub nonce: u64,
    pub paused: bool,
    pub exists: bool,
    #[max_len(MAX_LIMITS)]
    pub limits: Vec<Limit>,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct Limit {
    pub mint: Pubkey,
    pub max_per_period: u64,
    /// a single payment above this also needs the guardian's signature
    pub cosign_above: u64,
    pub period: i64,
    pub window_start: i64,
    pub used: u64,
}

/// What an agent may swap into, and through which exchange (absent: no swapping).
#[account]
#[derive(InitSpace)]
pub struct SwapRules {
    pub wallet: Pubkey,
    pub agent_id: [u8; 32],
    pub dex_program: Pubkey,
    #[max_len(MAX_BUY_MINTS)]
    pub buy_mints: Vec<Pubkey>,
    pub bump: u8,
}

/// Funding from the owner's own token account (see set_funding).
#[account]
#[derive(InitSpace)]
pub struct FundingSource {
    pub wallet: Pubkey,
    pub mint: Pubkey,
    /// the owner's own token account, whose delegate is the wallet's vault
    pub source: Pubkey,
    pub max_per_period: u64,
    pub period: i64,
    pub window_start: i64,
    pub used: u64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct LimitInput {
    pub mint: Pubkey,
    pub max_per_period: u64,
    pub cosign_above: u64,
    pub period: i64,
}

// ------------------------------------------------------------------ accounts
#[derive(Accounts)]
#[instruction(salt: [u8; 32])]
pub struct CreateWallet<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + Wallet::INIT_SPACE, seeds = [WALLET_SEED, owner.key().as_ref(), salt.as_ref()], bump)]
    pub wallet: Account<'info, Wallet>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(agent_id: [u8; 32])]
pub struct Grant<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(has_one = owner @ KsError::NotOwner)]
    pub wallet: Account<'info, Wallet>,
    #[account(init_if_needed, payer = owner, space = 8 + Agent::INIT_SPACE, seeds = [AGENT_SEED, wallet.key().as_ref(), agent_id.as_ref()], bump)]
    pub agent: Account<'info, Agent>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OwnerOnAgent<'info> {
    pub owner: Signer<'info>,
    #[account(has_one = owner @ KsError::NotOwner)]
    pub wallet: Account<'info, Wallet>,
    #[account(mut, has_one = wallet)]
    pub agent: Account<'info, Agent>,
}

#[derive(Accounts)]
pub struct Pause<'info> {
    pub signer: Signer<'info>,
    pub wallet: Account<'info, Wallet>,
    #[account(mut, has_one = wallet)]
    pub agent: Account<'info, Agent>,
}

#[derive(Accounts)]
pub struct OwnerOnWallet<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ KsError::NotOwner)]
    pub wallet: Account<'info, Wallet>,
}

#[derive(Accounts)]
pub struct OwnerWithdraw<'info> {
    pub owner: Signer<'info>,
    #[account(has_one = owner @ KsError::NotOwner)]
    pub wallet: Account<'info, Wallet>,
    /// CHECK: the wallet's vault address (no data), owner of its token accounts
    #[account(seeds = [VAULT_SEED, wallet.key().as_ref()], bump = wallet.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = vault)]
    pub from: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint)]
    pub to: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct SetFunding<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(has_one = owner @ KsError::NotOwner)]
    pub wallet: Account<'info, Wallet>,
    pub mint: InterfaceAccount<'info, Mint>,
    /// the account the money comes from: the owner's own, or another wallet of theirs (e.g. Solflare while Phantom is
    /// the owner, like Coinbase next to MetaMask on Base). Nothing can be pulled unless that account's own holder
    /// approved this wallet's vault on it (the token program checks the approve on every pull).
    #[account(token::mint = mint)]
    pub source: InterfaceAccount<'info, TokenAccount>,
    #[account(init_if_needed, payer = owner, space = 8 + FundingSource::INIT_SPACE, seeds = [FUNDING_SEED, wallet.key().as_ref(), mint.key().as_ref()], bump)]
    pub funding: Account<'info, FundingSource>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RemoveFunding<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(has_one = owner @ KsError::NotOwner)]
    pub wallet: Account<'info, Wallet>,
    #[account(mut, close = owner, has_one = wallet, seeds = [FUNDING_SEED, wallet.key().as_ref(), funding.mint.as_ref()], bump = funding.bump)]
    pub funding: Account<'info, FundingSource>,
}

#[derive(Accounts)]
pub struct Fund<'info> {
    /// the wallet's guardian (checked in the instruction)
    pub guardian: Signer<'info>,
    pub wallet: Account<'info, Wallet>,
    #[account(mut, has_one = wallet, has_one = mint, has_one = source, seeds = [FUNDING_SEED, wallet.key().as_ref(), mint.key().as_ref()], bump = funding.bump)]
    pub funding: Account<'info, FundingSource>,
    /// CHECK: the wallet's vault address (no data): the owner's account's delegate, and owner of the wallet's token accounts
    #[account(seeds = [VAULT_SEED, wallet.key().as_ref()], bump = wallet.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, token::mint = mint)]
    pub source: InterfaceAccount<'info, TokenAccount>,
    /// into this wallet only
    #[account(mut, token::mint = mint, token::authority = vault)]
    pub to: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct AgentTransfer<'info> {
    /// whoever submits (the relay) and pays the network fee; no authority comes from it
    #[account(mut)]
    pub submitter: Signer<'info>,
    pub wallet: Account<'info, Wallet>,
    #[account(mut, has_one = wallet, seeds = [AGENT_SEED, wallet.key().as_ref(), agent.agent_id.as_ref()], bump = agent.bump)]
    pub agent: Account<'info, Agent>,
    /// CHECK: this agent's swap permission address (derived here, so it can't be swapped or left out); if it exists
    /// and lets the agent buy anything, the agent is a trading / auto-buy agent and may not pay
    #[account(seeds = [SWAP_SEED, wallet.key().as_ref(), agent.agent_id.as_ref()], bump)]
    pub swap_rules: UncheckedAccount<'info>,
    /// CHECK: the wallet's vault address (no data), owner of its token accounts
    #[account(seeds = [VAULT_SEED, wallet.key().as_ref()], bump = wallet.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = vault)]
    pub from: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint)]
    pub to: InterfaceAccount<'info, TokenAccount>,
    /// the guardian, when it co-signs a payment above the agent's co-sign line
    pub guardian: Option<Signer<'info>>,
    /// CHECK: the instructions sysvar, to read the ed25519 verification before this instruction
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
#[instruction(agent_id: [u8; 32])]
pub struct SetSwap<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(has_one = owner @ KsError::NotOwner)]
    pub wallet: Account<'info, Wallet>,
    #[account(init_if_needed, payer = owner, space = 8 + SwapRules::INIT_SPACE, seeds = [SWAP_SEED, wallet.key().as_ref(), agent_id.as_ref()], bump)]
    pub swap_rules: Account<'info, SwapRules>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AgentSwap<'info> {
    /// whoever submits (the relay) and pays the network fee; no authority comes from it
    #[account(mut)]
    pub submitter: Signer<'info>,
    pub wallet: Account<'info, Wallet>,
    #[account(mut, has_one = wallet, seeds = [AGENT_SEED, wallet.key().as_ref(), agent.agent_id.as_ref()], bump = agent.bump)]
    pub agent: Account<'info, Agent>,
    #[account(has_one = wallet, seeds = [SWAP_SEED, wallet.key().as_ref(), agent.agent_id.as_ref()], bump = swap_rules.bump)]
    pub swap_rules: Account<'info, SwapRules>,
    /// CHECK: the wallet's vault address (no data), owner of its token accounts; signs the exchange's instruction
    #[account(seeds = [VAULT_SEED, wallet.key().as_ref()], bump = wallet.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    pub in_mint: InterfaceAccount<'info, Mint>,
    pub out_mint: InterfaceAccount<'info, Mint>,
    #[account(mut, token::mint = in_mint, token::authority = vault)]
    pub vault_in: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = out_mint, token::authority = vault)]
    pub vault_out: InterfaceAccount<'info, TokenAccount>,
    /// CHECK: must be the exchange program the owner allowed (checked against swap_rules)
    pub dex_program: UncheckedAccount<'info>,
    /// the guardian, when it co-signs a swap above the agent's co-sign line
    pub guardian: Option<Signer<'info>>,
    /// CHECK: the instructions sysvar, to read the ed25519 verification before this instruction
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
}

// ------------------------------------------------------------------ events
#[event]
pub struct WalletCreated { pub wallet: Pubkey, pub owner: Pubkey, pub guardian: Pubkey }
#[event]
pub struct AgentGranted { pub wallet: Pubkey, pub agent_id: [u8; 32], pub session_key: Pubkey, pub valid_until: i64 }
#[event]
pub struct AgentRevoked { pub wallet: Pubkey, pub agent_id: [u8; 32] }
#[event]
pub struct AgentPaused { pub wallet: Pubkey, pub agent_id: [u8; 32], pub by: Pubkey }
#[event]
pub struct AgentUnpaused { pub wallet: Pubkey, pub agent_id: [u8; 32] }
#[event]
pub struct KilledAll { pub wallet: Pubkey, pub epoch: u64 }
#[event]
pub struct GuardianChanged { pub wallet: Pubkey, pub guardian: Pubkey }
#[event]
pub struct SwapRulesSet { pub wallet: Pubkey, pub agent_id: [u8; 32], pub dex_program: Pubkey, pub buy_mints: Vec<Pubkey> }
#[event]
pub struct AgentSwapped { pub wallet: Pubkey, pub agent_id: [u8; 32], pub in_mint: Pubkey, pub out_mint: Pubkey, pub spent: u64, pub got: u64, pub nonce: u64, pub cosigned: bool, pub submitter: Pubkey }
#[event]
pub struct FundingSet { pub wallet: Pubkey, pub mint: Pubkey, pub source: Pubkey, pub max_per_period: u64, pub period: i64 }
#[event]
pub struct FundingRemoved { pub wallet: Pubkey, pub mint: Pubkey }
#[event]
pub struct Funded { pub wallet: Pubkey, pub mint: Pubkey, pub amount: u64, pub used_this_period: u64 }
#[event]
pub struct AgentPaid { pub wallet: Pubkey, pub agent_id: [u8; 32], pub mint: Pubkey, pub to: Pubkey, pub amount: u64, pub nonce: u64, pub cosigned: bool, pub submitter: Pubkey }

// ------------------------------------------------------------------ errors
#[error_code]
pub enum KsError {
    #[msg("only the wallet owner can do this")]
    NotOwner,
    #[msg("only the owner or the guardian can do this")]
    NotOwnerOrGuardian,
    #[msg("this agent has no permission on the wallet (revoked or never granted)")]
    UnknownAgent,
    #[msg("all agents were killed by the owner")]
    AgentKilled,
    #[msg("agent is paused")]
    AgentIsPaused,
    #[msg("permission has expired")]
    PermissionExpired,
    #[msg("request deadline passed")]
    DeadlinePassed,
    #[msg("stale or reused request (nonce)")]
    BadNonce,
    #[msg("amount must be more than zero")]
    ZeroAmount,
    #[msg("no agent signature before this instruction")]
    MissingSignature,
    #[msg("the agent's signature doesn't match this payment")]
    BadSignature,
    #[msg("this agent may not pay in this token")]
    TokenNotAllowed,
    #[msg("over spending cap for this period")]
    CapExceeded,
    #[msg("needs the guardian's co-signature")]
    CosignRequired,
    #[msg("too many limits")]
    TooMany,
    #[msg("label too long")]
    LabelTooLong,
    #[msg("period must be more than zero")]
    BadPeriod,
    #[msg("a token is listed twice")]
    DuplicateMint,
    #[msg("this agent may not make this swap (exchange or token not allowed)")]
    SwapNotAllowed,
    #[msg("a swap needs two different tokens")]
    SameToken,
    #[msg("the exchange was given another of the wallet's token accounts")]
    ForeignVaultAccount,
    #[msg("the exchange spent more than the agent allowed")]
    SwapOverspent,
    #[msg("the swap returned less than the minimum")]
    SwapTooLittle,
    #[msg("the exchange changed the wallet's token accounts")]
    SwapTamper,
    #[msg("this agent may only swap (trading or auto-buy), not send payments")]
    SwapAgentCannotPay,
    #[msg("only the wallet's guardian can do this")]
    NotGuardian,
    #[msg("over the funding limit the owner set for this period")]
    FundingLimit,
}
