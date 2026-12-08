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
use anchor_lang::prelude::*;
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

declare_id!("2XD6xabuMTXWXv6YSiJYVGf9EJiQRQCKEhq4UaTHJxf7");

pub const WALLET_SEED: &[u8] = b"wallet";
pub const VAULT_SEED: &[u8] = b"vault";
pub const AGENT_SEED: &[u8] = b"agent";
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
pub struct AgentTransfer<'info> {
    /// whoever submits (the relay) and pays the network fee; no authority comes from it
    #[account(mut)]
    pub submitter: Signer<'info>,
    pub wallet: Account<'info, Wallet>,
    #[account(mut, has_one = wallet, seeds = [AGENT_SEED, wallet.key().as_ref(), agent.agent_id.as_ref()], bump = agent.bump)]
    pub agent: Account<'info, Agent>,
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
}
