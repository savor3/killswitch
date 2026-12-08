//! Agent swaps (trading, auto-buy), every rule checked in an in-memory Solana (LiteSVM) with the real token program
//! and the test exchange: a swap within the cap, auto-buy can't sell, trading both ways, the cap over several swaps,
//! the guardian's co-sign line, slippage, an exchange that takes too much or gives too little, the exchange shown
//! another of the wallet's token accounts, a wrong exchange, a request changed by the relay, a replay, a paused or
//! killed agent, and an agent with no swap permission.
use {
    anchor_lang::{prelude::Pubkey, solana_program::instruction::{AccountMeta, Instruction}, AccountDeserialize, InstructionData, ToAccountMetas},
    killswitch::{accounts as acc, instruction as ix, Agent, LimitInput, ED25519_PROGRAM},
    litesvm::LiteSVM,
    litesvm_token::{get_spl_account, spl_token::state::Account as TokenAcc, CreateAssociatedTokenAccount, CreateMint, MintTo, TOKEN_ID},
    solana_clock::Clock,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
};

const DAY: i64 = 86_400;
const USDC: u64 = 1_000_000; // 6 decimals
const SOL: u64 = 1_000_000_000; // 9 decimals
// the pool's price: 150 USDC a SOL (1,000 raw SOL units for every 150 raw USDC units)
const NUM: u64 = 1_000;
const DEN: u64 = 150;
const fn sol_for(usdc_raw: u64) -> u64 { usdc_raw * NUM / DEN }

struct W {
    svm: LiteSVM,
    owner: Keypair,
    guardian: Keypair,
    agent_key: Keypair,
    relay: Keypair,
    wallet: Pubkey,
    vault: Pubkey,
    usdc: Pubkey,
    wsol: Pubkey,
    other: Pubkey,
    v_usdc: Pubkey,
    v_wsol: Pubkey,
    v_other: Pubkey,
    pool: Pubkey,
    p_usdc: Pubkey,
    p_wsol: Pubkey,
    agent: Pubkey,
    agent_id: [u8; 32],
}

fn send(svm: &mut LiteSVM, ixs: &[Instruction], payer: &Keypair, signers: &[&Keypair]) -> Result<(), String> {
    svm.expire_blockhash();
    let msg = Message::new_with_blockhash(ixs, Some(&payer.pubkey()), &svm.latest_blockhash());
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), signers).map_err(|e| e.to_string())?;
    svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?} {}", e.err, e.meta.logs.join(" | ")))
}
fn bal(svm: &LiteSVM, ata: &Pubkey) -> u64 { get_spl_account::<TokenAcc>(svm, ata).unwrap().amount }
fn now(svm: &LiteSVM) -> i64 { svm.get_sysvar::<Clock>().unix_timestamp }
fn agent_state(w: &W) -> Agent { Agent::try_deserialize(&mut w.svm.get_account(&w.agent).unwrap().data.as_slice()).unwrap() }
fn sysvar_ix() -> Pubkey { Pubkey::from_str_const("Sysvar1nstructions1111111111111111111111111") }

fn ed25519_ix(signer: &Keypair, msg: &[u8]) -> Instruction {
    let sig = signer.sign_message(msg);
    let (pk_off, sig_off, msg_off) = (16u16, 48u16, 112u16);
    let mut d = vec![1u8, 0u8];
    for v in [sig_off, u16::MAX, pk_off, u16::MAX, msg_off, msg.len() as u16, u16::MAX] {
        d.extend_from_slice(&v.to_le_bytes());
    }
    d.extend_from_slice(signer.pubkey().as_ref());
    d.extend_from_slice(sig.as_ref());
    d.extend_from_slice(msg);
    Instruction { program_id: ED25519_PROGRAM, accounts: vec![], data: d }
}

fn setup(buy: &[&str]) -> W {
    let mut svm = LiteSVM::new();
    svm.add_program(killswitch::id(), include_bytes!(concat!(env!("CARGO_TARGET_TMPDIR"), "/../deploy/killswitch.so"))).unwrap();
    svm.add_program(ks_testdex::id(), include_bytes!(concat!(env!("CARGO_TARGET_TMPDIR"), "/../deploy/ks_testdex.so"))).unwrap();
    let (owner, guardian, agent_key, relay) = (Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new());
    for k in [&owner, &guardian, &relay] {
        svm.airdrop(&k.pubkey(), 10 * SOL).unwrap();
    }
    let usdc = CreateMint::new(&mut svm, &owner).decimals(6).send().unwrap();
    let wsol = CreateMint::new(&mut svm, &owner).decimals(9).send().unwrap();
    let other = CreateMint::new(&mut svm, &owner).decimals(6).send().unwrap();

    let salt = [3u8; 32];
    let wallet = Pubkey::find_program_address(&[killswitch::WALLET_SEED, owner.pubkey().as_ref(), &salt], &killswitch::id()).0;
    let vault = Pubkey::find_program_address(&[killswitch::VAULT_SEED, wallet.as_ref()], &killswitch::id()).0;
    let create = Instruction::new_with_bytes(
        killswitch::id(),
        &ix::CreateWallet { salt, guardian: guardian.pubkey() }.data(),
        acc::CreateWallet { owner: owner.pubkey(), wallet, system_program: anchor_lang::system_program::ID }.to_account_metas(None),
    );
    send(&mut svm, &[create], &owner, &[&owner]).unwrap();
    // the wallet: 1,000 USDC, no SOL yet, 100 of another token the exchange must never touch
    let v_usdc = CreateAssociatedTokenAccount::new(&mut svm, &owner, &usdc).owner(&vault).send().unwrap();
    let v_wsol = CreateAssociatedTokenAccount::new(&mut svm, &owner, &wsol).owner(&vault).send().unwrap();
    let v_other = CreateAssociatedTokenAccount::new(&mut svm, &owner, &other).owner(&vault).send().unwrap();
    MintTo::new(&mut svm, &owner, &usdc, &v_usdc, 1_000 * USDC).send().unwrap();
    MintTo::new(&mut svm, &owner, &other, &v_other, 100 * USDC).send().unwrap();

    // the exchange: a USDC / SOL pool at 150 USDC a SOL, with 100 SOL and 10,000 USDC in it
    let pool = Pubkey::find_program_address(&[ks_testdex::POOL_SEED, usdc.as_ref(), wsol.as_ref()], &ks_testdex::id()).0;
    let init = Instruction::new_with_bytes(
        ks_testdex::id(),
        &ks_testdex::instruction::InitPool { num: NUM, den: DEN }.data(),
        ks_testdex::accounts::InitPool { admin: owner.pubkey(), mint_a: usdc, mint_b: wsol, pool, system_program: anchor_lang::system_program::ID }.to_account_metas(None),
    );
    send(&mut svm, &[init], &owner, &[&owner]).unwrap();
    let p_usdc = CreateAssociatedTokenAccount::new(&mut svm, &owner, &usdc).owner(&pool).send().unwrap();
    let p_wsol = CreateAssociatedTokenAccount::new(&mut svm, &owner, &wsol).owner(&pool).send().unwrap();
    MintTo::new(&mut svm, &owner, &wsol, &p_wsol, 100 * SOL).send().unwrap();
    MintTo::new(&mut svm, &owner, &usdc, &p_usdc, 10_000 * USDC).send().unwrap();

    // the agent: spends USDC (50 a day, guardian co-signs above 20) and SOL (1 a day)
    let agent_id = [5u8; 32];
    let agent = Pubkey::find_program_address(&[killswitch::AGENT_SEED, wallet.as_ref(), &agent_id], &killswitch::id()).0;
    let mut w = W { svm, owner, guardian, agent_key, relay, wallet, vault, usdc, wsol, other, v_usdc, v_wsol, v_other, pool, p_usdc, p_wsol, agent, agent_id };
    let g = Instruction::new_with_bytes(
        killswitch::id(),
        &ix::Grant {
            agent_id, label: "Trader".into(), session_key: w.agent_key.pubkey(), valid_until: now(&w.svm) + 7 * DAY,
            limits: vec![
                LimitInput { mint: usdc, max_per_period: 50 * USDC, cosign_above: 20 * USDC, period: DAY },
                LimitInput { mint: wsol, max_per_period: SOL, cosign_above: SOL, period: DAY },
            ],
        }
        .data(),
        acc::Grant { owner: w.owner.pubkey(), wallet, agent, system_program: anchor_lang::system_program::ID }.to_account_metas(None),
    );
    let o = w.owner.insecure_clone();
    send(&mut w.svm, &[g], &o, &[&o]).unwrap();
    if !buy.is_empty() {
        let mints: Vec<Pubkey> = buy.iter().map(|m| if *m == "wsol" { wsol } else { usdc }).collect();
        set_swap(&mut w, ks_testdex::id(), mints).unwrap();
    }
    w
}

fn swap_rules(w: &W) -> Pubkey {
    Pubkey::find_program_address(&[killswitch::SWAP_SEED, w.wallet.as_ref(), &w.agent_id], &killswitch::id()).0
}

fn set_swap(w: &mut W, dex: Pubkey, buy: Vec<Pubkey>) -> Result<(), String> {
    let i = Instruction::new_with_bytes(
        killswitch::id(),
        &ix::SetSwap { agent_id: w.agent_id, dex_program: dex, buy_mints: buy }.data(),
        acc::SetSwap { owner: w.owner.pubkey(), wallet: w.wallet, swap_rules: swap_rules(w), system_program: anchor_lang::system_program::ID }.to_account_metas(None),
    );
    let o = w.owner.insecure_clone();
    send(&mut w.svm, &[i], &o, &[&o])
}

struct Req {
    sell: Pubkey,
    buy: Pubkey,
    amount_in: u64,
    min_out: u64,
    /// what the agent signed, when a test makes the relay change it
    signed_min_out: Option<u64>,
    dex_data: Option<Vec<u8>>,
    dex: Option<Pubkey>,
    extra: Vec<AccountMeta>,
    guardian: bool,
    signer: Option<Keypair>,
    nonce: Option<u64>,
}
fn req(sell: Pubkey, buy: Pubkey, amount_in: u64, min_out: u64) -> Req {
    Req { sell, buy, amount_in, min_out, signed_min_out: None, dex_data: None, dex: None, extra: vec![], guardian: false, signer: None, nonce: None }
}

/// A swap as the relay submits it: the agent's signature, then agent_swap with the exchange's accounts after.
fn swap(w: &mut W, r: Req) -> Result<(), String> {
    let nonce = r.nonce.unwrap_or_else(|| agent_state(w).nonce);
    let deadline = now(&w.svm) + 600;
    let dex = r.dex.unwrap_or(ks_testdex::id());
    let msg = killswitch::swap_message(&w.wallet, &w.agent_id, &r.sell, &r.buy, r.amount_in, r.signed_min_out.unwrap_or(r.min_out), &dex, nonce, deadline);
    let signer = r.signer.as_ref().map(|k| k.insecure_clone()).unwrap_or_else(|| w.agent_key.insecure_clone());
    let (vin, vout) = (if r.sell == w.usdc { w.v_usdc } else { w.v_wsol }, if r.buy == w.usdc { w.v_usdc } else { w.v_wsol });
    let (pin, pout) = (if r.sell == w.usdc { w.p_usdc } else { w.p_wsol }, if r.buy == w.usdc { w.p_usdc } else { w.p_wsol });
    let mut accounts = acc::AgentSwap {
        submitter: w.relay.pubkey(), wallet: w.wallet, agent: w.agent, swap_rules: swap_rules(w), vault: w.vault,
        in_mint: r.sell, out_mint: r.buy, vault_in: vin, vault_out: vout, dex_program: dex,
        guardian: if r.guardian { Some(w.guardian.pubkey()) } else { None }, instructions: sysvar_ix(),
    }
    .to_account_metas(None);
    // the exchange's own accounts; the vault is its "user" (Killswitch signs for it, not the transaction)
    let mut dex_accounts = ks_testdex::accounts::Swap {
        user: w.vault, pool: w.pool, mint_in: r.sell, mint_out: r.buy, user_in: vin, user_out: vout, pool_in: pin, pool_out: pout, token_program: TOKEN_ID,
    }
    .to_account_metas(None);
    for m in dex_accounts.iter_mut() {
        if m.pubkey == w.vault {
            m.is_signer = false;
        }
    }
    accounts.extend(dex_accounts);
    accounts.extend(r.extra.clone());
    let dex_data = r.dex_data.clone().unwrap_or_else(|| ks_testdex::instruction::Swap { amount_in: r.amount_in, min_out: r.min_out }.data());
    let s = Instruction::new_with_bytes(
        killswitch::id(),
        &ix::AgentSwap { amount_in: r.amount_in, min_out: r.min_out, nonce, deadline, dex_data }.data(),
        accounts,
    );
    let relay = w.relay.insecure_clone();
    let g = w.guardian.insecure_clone();
    let mut signers: Vec<&Keypair> = vec![&relay];
    if r.guardian {
        signers.push(&g);
    }
    send(&mut w.svm, &[ed25519_ix(&signer, &msg), s], &relay, &signers)
}

fn used_usdc(w: &W) -> u64 { agent_state(w).limits.iter().find(|l| l.mint == w.usdc).unwrap().used }

// ------------------------------------------------------------------ the happy paths
#[test]
fn auto_buy_within_the_cap() {
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    swap(&mut w, req(u, s, 10 * USDC, sol_for(10 * USDC) * 99 / 100)).unwrap();
    assert_eq!(bal(&w.svm, &w.v_usdc), 990 * USDC);
    assert_eq!(bal(&w.svm, &w.v_wsol), sol_for(10 * USDC));
    assert_eq!(used_usdc(&w), 10 * USDC, "the cap counts what was spent");
    assert_eq!(bal(&w.svm, &w.v_other), 100 * USDC, "other tokens untouched");
}

#[test]
fn auto_buy_can_never_sell() {
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    swap(&mut w, req(u, s, 15 * USDC, 1)).unwrap();
    let e = swap(&mut w, req(s, u, SOL / 20, 1)).unwrap_err();
    assert!(e.contains("SwapNotAllowed"), "{e}");
}

#[test]
fn trading_both_ways() {
    let mut w = setup(&["wsol", "usdc"]);
    let (u, s) = (w.usdc, w.wsol);
    swap(&mut w, req(u, s, 15 * USDC, 1)).unwrap();
    let got = bal(&w.svm, &w.v_wsol);
    swap(&mut w, req(s, u, got / 2, 1)).unwrap();
    assert!(bal(&w.svm, &w.v_usdc) > 985 * USDC);
}

// ------------------------------------------------------------------ limits
#[test]
fn the_cap_holds_over_several_swaps() {
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    for _ in 0..2 {
        swap(&mut w, req(u, s, 20 * USDC, 1)).unwrap();
    }
    let e = swap(&mut w, req(u, s, 15 * USDC, 1)).unwrap_err();
    assert!(e.contains("CapExceeded"), "{e}");
    assert_eq!(bal(&w.svm, &w.v_usdc), 960 * USDC, "the refused swap moved nothing");
}

#[test]
fn above_the_line_needs_the_guardian() {
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    let e = swap(&mut w, req(u, s, 25 * USDC, 1)).unwrap_err();
    assert!(e.contains("CosignRequired"), "{e}");
    let mut r = req(u, s, 25 * USDC, 1);
    r.guardian = true;
    swap(&mut w, r).unwrap();
}

#[test]
fn slippage_protects_the_minimum() {
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    let e = swap(&mut w, req(u, s, 10 * USDC, sol_for(10 * USDC) + 1)).unwrap_err();
    assert!(e.contains("Slippage") || e.contains("would return less"), "{e}");
    assert_eq!(bal(&w.svm, &w.v_usdc), 1_000 * USDC);
}

// ------------------------------------------------------------------ an exchange that misbehaves
#[test]
fn an_exchange_that_takes_too_much_is_caught() {
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    let mut r = req(u, s, 10 * USDC, 1);
    r.dex_data = Some(ks_testdex::instruction::RawSwap { take: 15 * USDC, give: SOL / 10 }.data());
    let e = swap(&mut w, r).unwrap_err();
    assert!(e.contains("SwapOverspent"), "{e}");
    assert_eq!(bal(&w.svm, &w.v_usdc), 1_000 * USDC);
}

#[test]
fn an_exchange_that_gives_too_little_is_caught() {
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    let mut r = req(u, s, 10 * USDC, sol_for(10 * USDC) / 2);
    r.dex_data = Some(ks_testdex::instruction::RawSwap { take: 10 * USDC, give: 1 }.data());
    let e = swap(&mut w, r).unwrap_err();
    assert!(e.contains("SwapTooLittle"), "{e}");
}

#[test]
fn the_exchange_never_sees_the_wallets_other_accounts() {
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    let mut r = req(u, s, 10 * USDC, 1);
    r.extra = vec![AccountMeta::new(w.v_other, false)];
    let e = swap(&mut w, r).unwrap_err();
    assert!(e.contains("ForeignVaultAccount"), "{e}");
    assert_eq!(bal(&w.svm, &w.v_other), 100 * USDC);
}

#[test]
fn only_the_allowed_exchange() {
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    let mut r = req(u, s, 10 * USDC, 1);
    r.dex = Some(TOKEN_ID); // any other program
    let e = swap(&mut w, r).unwrap_err();
    assert!(e.contains("SwapNotAllowed"), "{e}");
}

// ------------------------------------------------------------------ the agent's signature
#[test]
fn the_relay_cannot_change_the_request() {
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    let mut r = req(u, s, 10 * USDC, 1);
    r.signed_min_out = Some(sol_for(10 * USDC) * 99 / 100); // the agent asked for a fair price; the relay lowers it
    let e = swap(&mut w, r).unwrap_err();
    assert!(e.contains("BadSignature"), "{e}");
}

#[test]
fn a_stolen_or_wrong_key_and_a_replay() {
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    let mut r = req(u, s, 10 * USDC, 1);
    r.signer = Some(Keypair::new());
    assert!(swap(&mut w, r).unwrap_err().contains("BadSignature"));
    swap(&mut w, req(u, s, 10 * USDC, 1)).unwrap();
    let mut again = req(u, s, 10 * USDC, 1);
    again.nonce = Some(0);
    assert!(swap(&mut w, again).unwrap_err().contains("BadNonce"));
}

// ------------------------------------------------------------------ stopped agents, no permission
#[test]
fn a_paused_or_killed_agent_cannot_swap() {
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    let p = Instruction::new_with_bytes(
        killswitch::id(),
        &ix::Pause {}.data(),
        acc::Pause { signer: w.guardian.pubkey(), wallet: w.wallet, agent: w.agent }.to_account_metas(None),
    );
    let g = w.guardian.insecure_clone();
    send(&mut w.svm, &[p], &g, &[&g]).unwrap();
    assert!(swap(&mut w, req(u, s, 10 * USDC, 1)).unwrap_err().contains("AgentIsPaused"));

    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    let k = Instruction::new_with_bytes(killswitch::id(), &ix::KillAll {}.data(), acc::OwnerOnWallet { owner: w.owner.pubkey(), wallet: w.wallet }.to_account_metas(None));
    let o = w.owner.insecure_clone();
    send(&mut w.svm, &[k], &o, &[&o]).unwrap();
    assert!(swap(&mut w, req(u, s, 10 * USDC, 1)).unwrap_err().contains("AgentKilled"));
}

#[test]
fn no_swap_permission_no_swap() {
    let mut w = setup(&[]);
    let (u, s) = (w.usdc, w.wsol);
    let e = swap(&mut w, req(u, s, 10 * USDC, 1)).unwrap_err();
    assert!(e.contains("AccountNotInitialized") || e.contains("3012"), "{e}");
    // and turning it off again
    let mut w = setup(&["wsol"]);
    let (u, s) = (w.usdc, w.wsol);
    set_swap(&mut w, ks_testdex::id(), vec![]).unwrap();
    assert!(swap(&mut w, req(u, s, 10 * USDC, 1)).unwrap_err().contains("SwapNotAllowed"));
}

#[test]
fn only_the_owner_sets_swap_permission() {
    let mut w = setup(&[]);
    let stranger = Keypair::new();
    w.svm.airdrop(&stranger.pubkey(), SOL).unwrap();
    let i = Instruction::new_with_bytes(
        killswitch::id(),
        &ix::SetSwap { agent_id: w.agent_id, dex_program: ks_testdex::id(), buy_mints: vec![w.wsol] }.data(),
        acc::SetSwap { owner: stranger.pubkey(), wallet: w.wallet, swap_rules: swap_rules(&w), system_program: anchor_lang::system_program::ID }.to_account_metas(None),
    );
    let e = send(&mut w.svm, &[i], &stranger, &[&stranger]).unwrap_err();
    assert!(e.contains("NotOwner"), "{e}");
}

/// A payment as the relay submits it (agent_transfer), from this agent, to a fresh address.
fn pay(w: &mut W, amount: u64) -> Result<(), String> {
    let vendor = Keypair::new();
    let to = CreateAssociatedTokenAccount::new(&mut w.svm, &w.owner, &w.usdc).owner(&vendor.pubkey()).send().unwrap();
    let nonce = agent_state(w).nonce;
    let deadline = now(&w.svm) + 600;
    let msg = killswitch::op_message(&w.wallet, &w.agent_id, &w.usdc, &to, amount, nonce, deadline);
    let t = Instruction::new_with_bytes(
        killswitch::id(),
        &ix::AgentTransfer { amount, nonce, deadline }.data(),
        acc::AgentTransfer {
            submitter: w.relay.pubkey(), wallet: w.wallet, agent: w.agent, swap_rules: swap_rules(w), vault: w.vault, mint: w.usdc,
            from: w.v_usdc, to, guardian: None, instructions: sysvar_ix(), token_program: TOKEN_ID,
        }
        .to_account_metas(None),
    );
    let (relay, k) = (w.relay.insecure_clone(), w.agent_key.insecure_clone());
    send(&mut w.svm, &[ed25519_ix(&k, &msg), t], &relay, &[&relay])
}

#[test]
fn trading_and_auto_buy_agents_cannot_pay_anyone() {
    for buy in [&["wsol"][..], &["wsol", "usdc"][..]] {
        let mut w = setup(buy);
        let e = pay(&mut w, 5 * USDC).unwrap_err();
        assert!(e.contains("SwapAgentCannotPay"), "{e}");
        assert_eq!(bal(&w.svm, &w.v_usdc), 1_000 * USDC, "nothing moved");
    }
}

#[test]
fn a_payments_agent_pays_and_swapping_off_means_paying_again() {
    let mut w = setup(&[]);
    pay(&mut w, 5 * USDC).unwrap();
    let mut w = setup(&["wsol"]);
    set_swap(&mut w, ks_testdex::id(), vec![]).unwrap();
    pay(&mut w, 5 * USDC).unwrap();
}

#[test]
fn the_swap_permission_address_cannot_be_faked() {
    let mut w = setup(&["wsol"]);
    let vendor = Keypair::new();
    let to = CreateAssociatedTokenAccount::new(&mut w.svm, &w.owner, &w.usdc).owner(&vendor.pubkey()).send().unwrap();
    let (nonce, deadline) = (agent_state(&w).nonce, now(&w.svm) + 600);
    let msg = killswitch::op_message(&w.wallet, &w.agent_id, &w.usdc, &to, 5 * USDC, nonce, deadline);
    let t = Instruction::new_with_bytes(
        killswitch::id(),
        &ix::AgentTransfer { amount: 5 * USDC, nonce, deadline }.data(),
        acc::AgentTransfer {
            submitter: w.relay.pubkey(), wallet: w.wallet, agent: w.agent, swap_rules: Keypair::new().pubkey(), vault: w.vault, mint: w.usdc,
            from: w.v_usdc, to, guardian: None, instructions: sysvar_ix(), token_program: TOKEN_ID,
        }
        .to_account_metas(None),
    );
    let (relay, k) = (w.relay.insecure_clone(), w.agent_key.insecure_clone());
    let e = send(&mut w.svm, &[ed25519_ix(&k, &msg), t], &relay, &[&relay]).unwrap_err();
    assert!(e.contains("ConstraintSeeds") || e.contains("2006"), "{e}");
}
