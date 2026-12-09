//! $KILL on Solana: staking and guardian bonds, the same rules as on Base (token/src: KillStaking, GuardianRegistry,
//! MultisigSlasher), in one program.
//!
//! Staking: holders lock KILL and earn rewards from a pool the admin funds, shared in proportion to what each has
//! staked, over time. Leaving takes two steps: request (the amount stops earning at once) and, after the unstake
//! delay, withdraw. Staking carries no slashing risk.
//!
//! Guardian bonds: guardians lock a bond (a safety deposit) to be listed as active; wallet owners pick their guardian
//! from the active list. A guardian that misbehaves can lose part of its bond, but only through the slasher (the team
//! multisig by default, swappable for another way of deciding): the slasher opens a case with the evidence, the
//! guardian can answer publicly during the challenge window, the slasher can drop it, and after the window anyone can
//! carry it out. The slashed part goes first to the person the guardian failed (up to the stated loss), the rest to
//! the treasury. A guardian under an open case can't take its bond out.
//!
//! Placeholder rules until the team decides (all settings, no code change), as on Base.
use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

declare_id!("AQjLKvKovC2yS2TB8JkR15BmhWTcvWBuxfrut1mNZW4r");

pub const POOL_SEED: &[u8] = b"pool";
pub const POOL_VAULT_SEED: &[u8] = b"pool_vault";
pub const STAKE_SEED: &[u8] = b"stake";
pub const REGISTRY_SEED: &[u8] = b"registry";
pub const BOND_VAULT_SEED: &[u8] = b"bond_vault";
pub const GUARDIAN_SEED: &[u8] = b"guardian";
pub const CASE_SEED: &[u8] = b"case";

/// Reward-per-token precision.
const SCALE: u128 = 1_000_000_000_000_000_000;
pub const MAX_UNSTAKE_DELAY: i64 = 60 * 86_400;
pub const MAX_WITHDRAW_DELAY: i64 = 90 * 86_400;
pub const MIN_WINDOW: i64 = 3_600;
pub const MAX_EVIDENCE: usize = 200;

const OPEN: u8 = 1;
const DROPPED: u8 = 2;
const EXECUTED: u8 = 3;

#[program]
pub mod ks_kill {
    use super::*;

    // ================================================================== staking
    /// A staking pool for `mint` (staked and rewards paid in the same token, $KILL).
    pub fn init_pool(ctx: Context<InitPool>, unstake_delay: i64) -> Result<()> {
        require!((0..=MAX_UNSTAKE_DELAY).contains(&unstake_delay), KillError::DelayTooLong);
        let p = &mut ctx.accounts.pool;
        p.admin = ctx.accounts.admin.key();
        p.mint = ctx.accounts.mint.key();
        p.vault = ctx.accounts.vault.key();
        p.unstake_delay = unstake_delay;
        p.bump = ctx.bumps.pool;
        Ok(())
    }

    pub fn stake(ctx: Context<Stake>, amount: u64) -> Result<()> {
        require!(amount > 0, KillError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let s = &mut ctx.accounts.stake;
        if s.owner == Pubkey::default() {
            s.pool = ctx.accounts.pool.key();
            s.owner = ctx.accounts.owner.key();
            s.bump = ctx.bumps.stake;
        }
        settle(&mut ctx.accounts.pool, Some(&mut **s), now)?;
        transfer_in(&ctx.accounts.token_program, &ctx.accounts.from, &ctx.accounts.mint, &ctx.accounts.vault, &ctx.accounts.owner, amount)?;
        let p = &mut ctx.accounts.pool;
        p.total_staked = p.total_staked.checked_add(amount).ok_or(KillError::Overflow)?;
        s.staked = s.staked.checked_add(amount).ok_or(KillError::Overflow)?;
        emit!(Staked { owner: s.owner, amount });
        Ok(())
    }

    /// Start leaving with `amount`: it stops earning now and can be withdrawn after the unstake delay. A new request
    /// adds to what is already pending and restarts the delay.
    pub fn request_unstake(ctx: Context<StakeOwner>, amount: u64) -> Result<()> {
        require!(amount > 0, KillError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let s = &mut ctx.accounts.stake;
        settle(&mut ctx.accounts.pool, Some(&mut **s), now)?;
        require!(amount <= s.staked, KillError::NotEnoughStaked);
        let p = &mut ctx.accounts.pool;
        s.staked -= amount;
        p.total_staked -= amount;
        s.pending = s.pending.checked_add(amount).ok_or(KillError::Overflow)?;
        s.ready_at = now + p.unstake_delay;
        p.pending_total = p.pending_total.checked_add(amount).ok_or(KillError::Overflow)?;
        emit!(UnstakeRequested { owner: s.owner, amount, ready_at: s.ready_at });
        Ok(())
    }

    pub fn withdraw(ctx: Context<StakeMove>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let amount = ctx.accounts.stake.pending;
        require!(amount > 0, KillError::NothingPending);
        require!(now >= ctx.accounts.stake.ready_at, KillError::NotReady);
        ctx.accounts.stake.pending = 0;
        ctx.accounts.stake.ready_at = 0;
        ctx.accounts.pool.pending_total -= amount;
        pool_pay(&ctx.accounts.pool, &ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.mint, &ctx.accounts.to, amount)?;
        emit!(Withdrawn { owner: ctx.accounts.stake.owner, amount });
        Ok(())
    }

    pub fn claim(ctx: Context<StakeMove>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        settle(&mut ctx.accounts.pool, Some(&mut *ctx.accounts.stake), now)?;
        let r = ctx.accounts.stake.earned;
        if r == 0 {
            return Ok(());
        }
        ctx.accounts.stake.earned = 0;
        ctx.accounts.pool.paid += r as u128;
        pool_pay(&ctx.accounts.pool, &ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.mint, &ctx.accounts.to, r)?;
        emit!(RewardPaid { owner: ctx.accounts.stake.owner, amount: r });
        Ok(())
    }

    /// Add `amount` of reward to be paid out over `duration` seconds (any unpaid remainder is rolled in). Never
    /// promises more than the pool holds for rewards: not holders' own tokens, and not rewards earned and unclaimed.
    pub fn add_rewards(ctx: Context<AddRewards>, amount: u64, duration: i64) -> Result<()> {
        require!(duration > 0, KillError::BadDuration);
        let now = Clock::get()?.unix_timestamp;
        settle(&mut ctx.accounts.pool, None, now)?;
        transfer_in(&ctx.accounts.token_program, &ctx.accounts.from, &ctx.accounts.mint, &ctx.accounts.vault, &ctx.accounts.admin, amount)?;
        ctx.accounts.vault.reload()?;
        let p = &mut ctx.accounts.pool;
        let leftover = if now < p.period_finish { (p.period_finish - now) as u128 * p.reward_rate as u128 } else { 0 };
        let rate = (amount as u128 + leftover) / duration as u128;
        let held = (ctx.accounts.vault.amount as u128)
            .checked_sub(p.total_staked as u128 + p.pending_total as u128 + (p.accrued - p.paid))
            .ok_or(KillError::RewardTooHigh)?;
        require!(rate * duration as u128 <= held, KillError::RewardTooHigh);
        p.reward_rate = u64::try_from(rate).map_err(|_| KillError::Overflow)?;
        p.last_update = now;
        p.period_finish = now + duration;
        emit!(RewardsAdded { amount, duration, rate: p.reward_rate });
        Ok(())
    }

    pub fn set_unstake_delay(ctx: Context<PoolAdmin>, delay: i64) -> Result<()> {
        require!((0..=MAX_UNSTAKE_DELAY).contains(&delay), KillError::DelayTooLong);
        ctx.accounts.pool.unstake_delay = delay;
        Ok(())
    }

    // ================================================================== guardian bonds
    /// A guardian registry for bonds in `mint`. The slasher (who opens and drops cases) starts as the admin.
    pub fn init_registry(ctx: Context<InitRegistry>, bond_amount: u64, withdraw_delay: i64, challenge_window: i64, max_bps: u16, treasury: Pubkey) -> Result<()> {
        require!((0..=MAX_WITHDRAW_DELAY).contains(&withdraw_delay), KillError::DelayTooLong);
        require!(challenge_window >= MIN_WINDOW, KillError::WindowTooShort);
        require!(max_bps <= 10_000, KillError::TooMuch);
        let r = &mut ctx.accounts.registry;
        r.admin = ctx.accounts.admin.key();
        r.slasher = ctx.accounts.admin.key();
        r.mint = ctx.accounts.mint.key();
        r.vault = ctx.accounts.vault.key();
        r.bond_amount = bond_amount;
        r.withdraw_delay = withdraw_delay;
        r.challenge_window = challenge_window;
        r.max_bps = max_bps;
        r.treasury = treasury;
        r.bump = ctx.bumps.registry;
        Ok(())
    }

    /// Approve (or remove) a guardian: while the registry isn't open to all, only approved guardians can bond.
    pub fn set_approved(ctx: Context<SetApproved>, ok: bool) -> Result<()> {
        let g = &mut ctx.accounts.guardian;
        init_guardian(g, &ctx.accounts.registry, ctx.accounts.guardian_key.key(), ctx.bumps.guardian);
        g.approved = ok;
        emit!(Approved { guardian: g.guardian, approved: ok });
        Ok(())
    }

    pub fn set_settings(ctx: Context<RegistryAdmin>, bond_amount: u64, open_to_all: bool, withdraw_delay: i64) -> Result<()> {
        require!((0..=MAX_WITHDRAW_DELAY).contains(&withdraw_delay), KillError::DelayTooLong);
        let r = &mut ctx.accounts.registry;
        r.bond_amount = bond_amount;
        r.open_to_all = open_to_all;
        r.withdraw_delay = withdraw_delay;
        Ok(())
    }

    pub fn set_slash_settings(ctx: Context<RegistryAdmin>, challenge_window: i64, max_bps: u16, treasury: Pubkey) -> Result<()> {
        require!(challenge_window >= MIN_WINDOW, KillError::WindowTooShort);
        require!(max_bps <= 10_000, KillError::TooMuch);
        let r = &mut ctx.accounts.registry;
        r.challenge_window = challenge_window;
        r.max_bps = max_bps;
        r.treasury = treasury;
        Ok(())
    }

    /// Who decides slashing: another key or program (a vote, an arbiter) without touching bonds.
    pub fn set_slasher(ctx: Context<RegistryAdmin>, slasher: Pubkey) -> Result<()> {
        ctx.accounts.registry.slasher = slasher;
        Ok(())
    }

    /// Lock (more) bond for a guardian. Anyone may top it up; the guardian alone can take it out.
    pub fn bond(ctx: Context<Bond>, amount: u64) -> Result<()> {
        require!(amount > 0, KillError::ZeroAmount);
        let g = &mut ctx.accounts.guardian;
        init_guardian(g, &ctx.accounts.registry, ctx.accounts.guardian_key.key(), ctx.bumps.guardian);
        require!(ctx.accounts.registry.open_to_all || g.approved, KillError::NotApproved);
        require!(g.exit_ready_at == 0, KillError::Leaving);
        transfer_in(&ctx.accounts.token_program, &ctx.accounts.from, &ctx.accounts.mint, &ctx.accounts.vault, &ctx.accounts.payer, amount)?;
        g.bond = g.bond.checked_add(amount).ok_or(KillError::Overflow)?;
        emit!(Bonded { guardian: g.guardian, amount, total: g.bond });
        Ok(())
    }

    pub fn request_exit(ctx: Context<GuardianSelf>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let g = &mut ctx.accounts.guardian;
        require!(g.bond > 0, KillError::ZeroAmount);
        require!(g.exit_ready_at == 0, KillError::Leaving);
        g.exit_ready_at = now + ctx.accounts.registry.withdraw_delay;
        emit!(ExitRequested { guardian: g.guardian, ready_at: g.exit_ready_at });
        Ok(())
    }

    pub fn withdraw_bond(ctx: Context<WithdrawBond>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let g = &mut ctx.accounts.guardian;
        require!(g.exit_ready_at != 0, KillError::NotLeaving);
        require!(now >= g.exit_ready_at, KillError::NotReady);
        require!(g.open_cases == 0, KillError::UnderCase);
        let amount = g.bond;
        g.bond = 0;
        g.exit_ready_at = 0;
        registry_pay(&ctx.accounts.registry, &ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.mint, &ctx.accounts.to, amount)?;
        emit!(BondWithdrawn { guardian: g.guardian, amount });
        Ok(())
    }

    /// The slasher opens a case: the guardian can't leave with its bond while it is open.
    pub fn propose(ctx: Context<Propose>, bps: u16, victim: Pubkey, loss: u64, evidence: String) -> Result<()> {
        require!(bps > 0 && bps <= ctx.accounts.registry.max_bps, KillError::TooMuch);
        require!(evidence.len() <= MAX_EVIDENCE, KillError::EvidenceTooLong);
        let now = Clock::get()?.unix_timestamp;
        let r = &mut ctx.accounts.registry;
        let c = &mut ctx.accounts.case;
        c.registry = r.key();
        c.id = r.case_count;
        c.guardian = ctx.accounts.guardian.guardian;
        c.bps = bps;
        c.executable_at = now + r.challenge_window;
        c.status = OPEN;
        c.victim = victim;
        c.loss = loss;
        c.evidence = evidence;
        c.bump = ctx.bumps.case;
        r.case_count += 1;
        ctx.accounts.guardian.open_cases += 1;
        emit!(CaseProposed { id: c.id, guardian: c.guardian, bps, victim, loss, evidence: c.evidence.clone(), executable_at: c.executable_at });
        Ok(())
    }

    /// The guardian's public answer (a link to its side of the story).
    pub fn answer(ctx: Context<Answer>, text: String) -> Result<()> {
        require!(ctx.accounts.case.status == OPEN, KillError::NotOpen);
        require!(text.len() <= MAX_EVIDENCE, KillError::EvidenceTooLong);
        emit!(GuardianAnswered { id: ctx.accounts.case.id, answer: text });
        Ok(())
    }

    pub fn drop_case(ctx: Context<DropCase>, why: String) -> Result<()> {
        require!(ctx.accounts.case.status == OPEN, KillError::NotOpen);
        require!(why.len() <= MAX_EVIDENCE, KillError::EvidenceTooLong);
        ctx.accounts.case.status = DROPPED;
        let g = &mut ctx.accounts.guardian;
        g.open_cases = g.open_cases.saturating_sub(1);
        emit!(CaseDropped { id: ctx.accounts.case.id, why });
        Ok(())
    }

    /// After the challenge window, anyone carries out an open case.
    pub fn execute(ctx: Context<Execute>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let c = &mut ctx.accounts.case;
        require!(c.status == OPEN, KillError::NotOpen);
        require!(now >= c.executable_at, KillError::TooEarly);
        c.status = EXECUTED;
        let g = &mut ctx.accounts.guardian;
        let amount = u64::try_from(g.bond as u128 * c.bps as u128 / 10_000).map_err(|_| KillError::Overflow)?;
        let to_victim = amount.min(c.loss);
        let to_treasury = amount - to_victim;
        g.bond -= amount;
        g.open_cases = g.open_cases.saturating_sub(1);
        let (id, guardian) = (c.id, c.guardian);
        if to_victim > 0 {
            registry_pay(&ctx.accounts.registry, &ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.mint, &ctx.accounts.victim_account, to_victim)?;
        }
        if to_treasury > 0 {
            registry_pay(&ctx.accounts.registry, &ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.mint, &ctx.accounts.treasury_account, to_treasury)?;
        }
        emit!(CaseExecuted { id, guardian, taken: amount, to_victim, to_treasury });
        Ok(())
    }
}

// ------------------------------------------------------------------ helpers
/// Bring the pool's rewards up to now, and (if given) one holder's share of them.
fn settle(p: &mut StakePool, s: Option<&mut StakeAccount>, now: i64) -> Result<()> {
    let applies = now.min(p.period_finish);
    if applies > p.last_update {
        let added = (applies - p.last_update) as u128 * p.reward_rate as u128;
        if p.total_staked > 0 {
            p.accrued += added;
            p.reward_per_token += added * SCALE / p.total_staked as u128;
        }
        p.last_update = applies;
    }
    if let Some(s) = s {
        let owed = s.staked as u128 * (p.reward_per_token - s.paid_per_token) / SCALE;
        s.earned = s.earned.checked_add(u64::try_from(owed).map_err(|_| KillError::Overflow)?).ok_or(KillError::Overflow)?;
        s.paid_per_token = p.reward_per_token;
    }
    Ok(())
}

fn init_guardian(g: &mut Account<GuardianAccount>, r: &Account<Registry>, key: Pubkey, bump: u8) {
    if g.guardian == Pubkey::default() {
        g.registry = r.key();
        g.guardian = key;
        g.bump = bump;
    }
}

fn transfer_in<'info>(tp: &Interface<'info, TokenInterface>, from: &InterfaceAccount<'info, TokenAccount>, mint: &InterfaceAccount<'info, Mint>, to: &InterfaceAccount<'info, TokenAccount>, authority: &Signer<'info>, amount: u64) -> Result<()> {
    token_interface::transfer_checked(
        CpiContext::new(tp.key(), TransferChecked { from: from.to_account_info(), mint: mint.to_account_info(), to: to.to_account_info(), authority: authority.to_account_info() }),
        amount,
        mint.decimals,
    )
}

fn pool_pay<'info>(p: &Account<'info, StakePool>, tp: &Interface<'info, TokenInterface>, vault: &InterfaceAccount<'info, TokenAccount>, mint: &InterfaceAccount<'info, Mint>, to: &InterfaceAccount<'info, TokenAccount>, amount: u64) -> Result<()> {
    let m = p.mint;
    let seeds: &[&[u8]] = &[POOL_SEED, m.as_ref(), &[p.bump]];
    token_interface::transfer_checked(
        CpiContext::new_with_signer(tp.key(), TransferChecked { from: vault.to_account_info(), mint: mint.to_account_info(), to: to.to_account_info(), authority: p.to_account_info() }, &[seeds]),
        amount,
        mint.decimals,
    )
}

fn registry_pay<'info>(r: &Account<'info, Registry>, tp: &Interface<'info, TokenInterface>, vault: &InterfaceAccount<'info, TokenAccount>, mint: &InterfaceAccount<'info, Mint>, to: &InterfaceAccount<'info, TokenAccount>, amount: u64) -> Result<()> {
    let m = r.mint;
    let seeds: &[&[u8]] = &[REGISTRY_SEED, m.as_ref(), &[r.bump]];
    token_interface::transfer_checked(
        CpiContext::new_with_signer(tp.key(), TransferChecked { from: vault.to_account_info(), mint: mint.to_account_info(), to: to.to_account_info(), authority: r.to_account_info() }, &[seeds]),
        amount,
        mint.decimals,
    )
}

// ------------------------------------------------------------------ state
#[account]
#[derive(InitSpace)]
pub struct StakePool {
    pub admin: Pubkey,
    pub mint: Pubkey,
    pub vault: Pubkey,
    pub total_staked: u64,
    /// Tokens waiting out the unstake delay: holders' money, never counted as reward.
    pub pending_total: u64,
    pub reward_rate: u64,
    pub period_finish: i64,
    pub last_update: i64,
    pub reward_per_token: u128,
    /// Rewards handed out to stakers so far, and paid to them: the difference is owed, and never re-promised.
    pub accrued: u128,
    pub paid: u128,
    pub unstake_delay: i64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct StakeAccount {
    pub pool: Pubkey,
    pub owner: Pubkey,
    pub staked: u64,
    pub paid_per_token: u128,
    pub earned: u64,
    pub pending: u64,
    pub ready_at: i64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Registry {
    pub admin: Pubkey,
    pub slasher: Pubkey,
    pub mint: Pubkey,
    pub vault: Pubkey,
    pub bond_amount: u64,
    /// false: only approved guardians may bond
    pub open_to_all: bool,
    pub withdraw_delay: i64,
    pub challenge_window: i64,
    pub max_bps: u16,
    /// who receives the slashed part beyond the victim's loss (its token account for the mint)
    pub treasury: Pubkey,
    pub case_count: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct GuardianAccount {
    pub registry: Pubkey,
    pub guardian: Pubkey,
    pub bond: u64,
    /// 0: not leaving
    pub exit_ready_at: i64,
    pub approved: bool,
    pub open_cases: u32,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Case {
    pub registry: Pubkey,
    pub id: u64,
    pub guardian: Pubkey,
    pub bps: u16,
    pub executable_at: i64,
    pub status: u8,
    /// repaid first, up to `loss`
    pub victim: Pubkey,
    pub loss: u64,
    #[max_len(200)]
    pub evidence: String,
    pub bump: u8,
}

// ------------------------------------------------------------------ accounts
#[derive(Accounts)]
pub struct InitPool<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(init, payer = admin, space = 8 + StakePool::INIT_SPACE, seeds = [POOL_SEED, mint.key().as_ref()], bump)]
    pub pool: Account<'info, StakePool>,
    #[account(init, payer = admin, seeds = [POOL_VAULT_SEED, pool.key().as_ref()], bump, token::mint = mint, token::authority = pool, token::token_program = token_program)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Stake<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = mint, has_one = vault)]
    pub pool: Account<'info, StakePool>,
    #[account(init_if_needed, payer = owner, space = 8 + StakeAccount::INIT_SPACE, seeds = [STAKE_SEED, pool.key().as_ref(), owner.key().as_ref()], bump)]
    pub stake: Account<'info, StakeAccount>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = owner)]
    pub from: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct StakeOwner<'info> {
    pub owner: Signer<'info>,
    #[account(mut)]
    pub pool: Account<'info, StakePool>,
    #[account(mut, has_one = owner, has_one = pool, seeds = [STAKE_SEED, pool.key().as_ref(), owner.key().as_ref()], bump = stake.bump)]
    pub stake: Account<'info, StakeAccount>,
}

#[derive(Accounts)]
pub struct StakeMove<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = mint, has_one = vault)]
    pub pool: Account<'info, StakePool>,
    #[account(mut, has_one = owner, has_one = pool, seeds = [STAKE_SEED, pool.key().as_ref(), owner.key().as_ref()], bump = stake.bump)]
    pub stake: Account<'info, StakeAccount>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint)]
    pub to: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct AddRewards<'info> {
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin @ KillError::NotAdmin, has_one = mint, has_one = vault)]
    pub pool: Account<'info, StakePool>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = admin)]
    pub from: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct PoolAdmin<'info> {
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin @ KillError::NotAdmin)]
    pub pool: Account<'info, StakePool>,
}

#[derive(Accounts)]
pub struct InitRegistry<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(init, payer = admin, space = 8 + Registry::INIT_SPACE, seeds = [REGISTRY_SEED, mint.key().as_ref()], bump)]
    pub registry: Account<'info, Registry>,
    #[account(init, payer = admin, seeds = [BOND_VAULT_SEED, registry.key().as_ref()], bump, token::mint = mint, token::authority = registry, token::token_program = token_program)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RegistryAdmin<'info> {
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin @ KillError::NotAdmin)]
    pub registry: Account<'info, Registry>,
}

#[derive(Accounts)]
pub struct SetApproved<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(has_one = admin @ KillError::NotAdmin)]
    pub registry: Account<'info, Registry>,
    /// CHECK: the guardian's key (only its address is recorded)
    pub guardian_key: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = admin, space = 8 + GuardianAccount::INIT_SPACE, seeds = [GUARDIAN_SEED, registry.key().as_ref(), guardian_key.key().as_ref()], bump)]
    pub guardian: Account<'info, GuardianAccount>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Bond<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(has_one = mint, has_one = vault)]
    pub registry: Account<'info, Registry>,
    /// CHECK: the guardian the bond is for (only its address is used)
    pub guardian_key: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = payer, space = 8 + GuardianAccount::INIT_SPACE, seeds = [GUARDIAN_SEED, registry.key().as_ref(), guardian_key.key().as_ref()], bump)]
    pub guardian: Account<'info, GuardianAccount>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = payer)]
    pub from: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct GuardianSelf<'info> {
    pub signer: Signer<'info>,
    pub registry: Account<'info, Registry>,
    #[account(mut, has_one = registry, constraint = guardian.guardian == signer.key() @ KillError::NotTheGuardian,
        seeds = [GUARDIAN_SEED, registry.key().as_ref(), signer.key().as_ref()], bump = guardian.bump)]
    pub guardian: Account<'info, GuardianAccount>,
}

#[derive(Accounts)]
pub struct WithdrawBond<'info> {
    pub signer: Signer<'info>,
    #[account(has_one = mint, has_one = vault)]
    pub registry: Account<'info, Registry>,
    #[account(mut, has_one = registry, constraint = guardian.guardian == signer.key() @ KillError::NotTheGuardian,
        seeds = [GUARDIAN_SEED, registry.key().as_ref(), signer.key().as_ref()], bump = guardian.bump)]
    pub guardian: Account<'info, GuardianAccount>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint, token::authority = signer)]
    pub to: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Propose<'info> {
    #[account(mut)]
    pub slasher: Signer<'info>,
    #[account(mut, constraint = registry.slasher == slasher.key() @ KillError::NotSlasher)]
    pub registry: Account<'info, Registry>,
    #[account(mut, has_one = registry)]
    pub guardian: Account<'info, GuardianAccount>,
    #[account(init, payer = slasher, space = 8 + Case::INIT_SPACE, seeds = [CASE_SEED, registry.key().as_ref(), &registry.case_count.to_le_bytes()], bump)]
    pub case: Account<'info, Case>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Answer<'info> {
    #[account(constraint = signer.key() == case.guardian @ KillError::NotTheGuardian)]
    pub signer: Signer<'info>,
    pub case: Account<'info, Case>,
}

#[derive(Accounts)]
pub struct DropCase<'info> {
    pub slasher: Signer<'info>,
    #[account(constraint = registry.slasher == slasher.key() @ KillError::NotSlasher)]
    pub registry: Account<'info, Registry>,
    #[account(mut, has_one = registry)]
    pub case: Account<'info, Case>,
    #[account(mut, has_one = registry, constraint = guardian.guardian == case.guardian @ KillError::WrongGuardian)]
    pub guardian: Account<'info, GuardianAccount>,
}

#[derive(Accounts)]
pub struct Execute<'info> {
    #[account(has_one = mint, has_one = vault)]
    pub registry: Account<'info, Registry>,
    #[account(mut, has_one = registry)]
    pub case: Account<'info, Case>,
    #[account(mut, has_one = registry, constraint = guardian.guardian == case.guardian @ KillError::WrongGuardian)]
    pub guardian: Account<'info, GuardianAccount>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint, constraint = victim_account.owner == case.victim @ KillError::WrongRecipient)]
    pub victim_account: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint, constraint = treasury_account.owner == registry.treasury @ KillError::WrongRecipient)]
    pub treasury_account: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

// ------------------------------------------------------------------ events
#[event]
pub struct Staked { pub owner: Pubkey, pub amount: u64 }
#[event]
pub struct UnstakeRequested { pub owner: Pubkey, pub amount: u64, pub ready_at: i64 }
#[event]
pub struct Withdrawn { pub owner: Pubkey, pub amount: u64 }
#[event]
pub struct RewardPaid { pub owner: Pubkey, pub amount: u64 }
#[event]
pub struct RewardsAdded { pub amount: u64, pub duration: i64, pub rate: u64 }
#[event]
pub struct Approved { pub guardian: Pubkey, pub approved: bool }
#[event]
pub struct Bonded { pub guardian: Pubkey, pub amount: u64, pub total: u64 }
#[event]
pub struct ExitRequested { pub guardian: Pubkey, pub ready_at: i64 }
#[event]
pub struct BondWithdrawn { pub guardian: Pubkey, pub amount: u64 }
#[event]
pub struct CaseProposed { pub id: u64, pub guardian: Pubkey, pub bps: u16, pub victim: Pubkey, pub loss: u64, pub evidence: String, pub executable_at: i64 }
#[event]
pub struct GuardianAnswered { pub id: u64, pub answer: String }
#[event]
pub struct CaseDropped { pub id: u64, pub why: String }
#[event]
pub struct CaseExecuted { pub id: u64, pub guardian: Pubkey, pub taken: u64, pub to_victim: u64, pub to_treasury: u64 }

#[error_code]
pub enum KillError {
    #[msg("amount must be more than zero")]
    ZeroAmount,
    #[msg("not that much staked")]
    NotEnoughStaked,
    #[msg("not ready yet: the waiting period hasn't passed")]
    NotReady,
    #[msg("nothing waiting to be withdrawn")]
    NothingPending,
    #[msg("duration must be more than zero")]
    BadDuration,
    #[msg("the pool doesn't hold enough to pay that reward")]
    RewardTooHigh,
    #[msg("delay too long")]
    DelayTooLong,
    #[msg("only the admin can do this")]
    NotAdmin,
    #[msg("only approved guardians can bond")]
    NotApproved,
    #[msg("this guardian is leaving")]
    Leaving,
    #[msg("this guardian hasn't asked to leave")]
    NotLeaving,
    #[msg("a slashing case is open against this guardian")]
    UnderCase,
    #[msg("only the slasher can do this")]
    NotSlasher,
    #[msg("only the guardian can do this")]
    NotTheGuardian,
    #[msg("too large a share")]
    TooMuch,
    #[msg("the case isn't open")]
    NotOpen,
    #[msg("the challenge window hasn't passed")]
    TooEarly,
    #[msg("the challenge window is too short")]
    WindowTooShort,
    #[msg("text too long")]
    EvidenceTooLong,
    #[msg("the guardian account doesn't match the case")]
    WrongGuardian,
    #[msg("not the case's victim or the treasury")]
    WrongRecipient,
    #[msg("number too large")]
    Overflow,
}
