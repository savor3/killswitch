//! A test exchange for Killswitch on devnet (Jupiter, the real router, runs only on mainnet): one pool of two tokens
//! at a fixed price the operator sets, so agents' swaps can be tried end to end. `raw_swap` is deliberately dishonest
//! (it takes and gives whatever it is told): tests use it to show that Killswitch catches an exchange that misbehaves.
//! Not for real money.
use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

declare_id!("HkbsnX7S8eKH5ad7rELJoUcP9CAAoq8oib97hsN6nCms");

pub const POOL_SEED: &[u8] = b"pool";

#[program]
pub mod ks_testdex {
    use super::*;

    /// A pool for mint_a / mint_b: `num` raw units of b for every `den` raw units of a. Its token accounts are the
    /// pool's associated token accounts (the operator fills them with plain transfers).
    pub fn init_pool(ctx: Context<InitPool>, num: u64, den: u64) -> Result<()> {
        require!(num > 0 && den > 0, DexError::BadPrice);
        let p = &mut ctx.accounts.pool;
        p.admin = ctx.accounts.admin.key();
        p.mint_a = ctx.accounts.mint_a.key();
        p.mint_b = ctx.accounts.mint_b.key();
        p.num = num;
        p.den = den;
        p.bump = ctx.bumps.pool;
        Ok(())
    }

    pub fn set_price(ctx: Context<SetPrice>, num: u64, den: u64) -> Result<()> {
        require!(num > 0 && den > 0, DexError::BadPrice);
        require_keys_eq!(ctx.accounts.admin.key(), ctx.accounts.pool.admin, DexError::NotAdmin);
        ctx.accounts.pool.num = num;
        ctx.accounts.pool.den = den;
        Ok(())
    }

    /// Swap `amount_in` of mint_in for at least `min_out` of mint_out, at the pool's price.
    pub fn swap(ctx: Context<Swap>, amount_in: u64, min_out: u64) -> Result<()> {
        let p = &ctx.accounts.pool;
        let a_to_b = ctx.accounts.mint_in.key() == p.mint_a;
        let out = if a_to_b { (amount_in as u128) * (p.num as u128) / (p.den as u128) } else { (amount_in as u128) * (p.den as u128) / (p.num as u128) };
        let out = u64::try_from(out).map_err(|_| DexError::BadPrice)?;
        require!(out >= min_out, DexError::Slippage);
        move_tokens(&ctx, amount_in, out)
    }

    /// TESTS ONLY: take `take` and give `give`, whatever the price (an exchange that misbehaves).
    pub fn raw_swap(ctx: Context<Swap>, take: u64, give: u64) -> Result<()> {
        move_tokens(&ctx, take, give)
    }
}

fn move_tokens(ctx: &Context<Swap>, take: u64, give: u64) -> Result<()> {
    let p = &ctx.accounts.pool;
    let ok = (ctx.accounts.mint_in.key() == p.mint_a && ctx.accounts.mint_out.key() == p.mint_b)
        || (ctx.accounts.mint_in.key() == p.mint_b && ctx.accounts.mint_out.key() == p.mint_a);
    require!(ok, DexError::WrongPool);
    let tp = ctx.accounts.token_program.key();
    if take > 0 {
        token_interface::transfer_checked(
            CpiContext::new(tp, TransferChecked {
                from: ctx.accounts.user_in.to_account_info(), mint: ctx.accounts.mint_in.to_account_info(),
                to: ctx.accounts.pool_in.to_account_info(), authority: ctx.accounts.user.to_account_info(),
            }),
            take, ctx.accounts.mint_in.decimals,
        )?;
    }
    if give > 0 {
        let (a, b) = (p.mint_a, p.mint_b);
        let seeds: &[&[u8]] = &[POOL_SEED, a.as_ref(), b.as_ref(), &[p.bump]];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(tp, TransferChecked {
                from: ctx.accounts.pool_out.to_account_info(), mint: ctx.accounts.mint_out.to_account_info(),
                to: ctx.accounts.user_out.to_account_info(), authority: ctx.accounts.pool.to_account_info(),
            }, &[seeds]),
            give, ctx.accounts.mint_out.decimals,
        )?;
    }
    Ok(())
}

#[account]
#[derive(InitSpace)]
pub struct Pool {
    pub admin: Pubkey,
    pub mint_a: Pubkey,
    pub mint_b: Pubkey,
    pub num: u64,
    pub den: u64,
    pub bump: u8,
}

#[derive(Accounts)]
pub struct InitPool<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    pub mint_a: InterfaceAccount<'info, Mint>,
    pub mint_b: InterfaceAccount<'info, Mint>,
    #[account(init, payer = admin, space = 8 + Pool::INIT_SPACE, seeds = [POOL_SEED, mint_a.key().as_ref(), mint_b.key().as_ref()], bump)]
    pub pool: Account<'info, Pool>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetPrice<'info> {
    pub admin: Signer<'info>,
    #[account(mut)]
    pub pool: Account<'info, Pool>,
}

#[derive(Accounts)]
pub struct Swap<'info> {
    pub user: Signer<'info>,
    pub pool: Account<'info, Pool>,
    pub mint_in: InterfaceAccount<'info, Mint>,
    pub mint_out: InterfaceAccount<'info, Mint>,
    #[account(mut, token::mint = mint_in, token::authority = user)]
    pub user_in: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint_out)]
    pub user_out: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint_in, token::authority = pool)]
    pub pool_in: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint_out, token::authority = pool)]
    pub pool_out: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[error_code]
pub enum DexError {
    #[msg("price must be more than zero")]
    BadPrice,
    #[msg("only the pool's operator can do this")]
    NotAdmin,
    #[msg("would return less than the minimum")]
    Slippage,
    #[msg("these tokens aren't this pool's")]
    WrongPool,
}
