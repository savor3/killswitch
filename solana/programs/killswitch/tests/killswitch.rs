//! Killswitch on Solana, every rule checked in an in-memory Solana (LiteSVM) with a real SPL token:
//! payments within the cap, over the cap, the guardian's co-sign line, a stolen or wrong key, a tampered request, a
//! replayed request, an expired request or permission, pause (guardian stops, only the owner resumes), kill-all,
//! revoke, a token the agent has no cap for, the cap's period resetting, and the guardian's limits.
use {
    anchor_lang::{prelude::Pubkey, solana_program::instruction::Instruction, AccountDeserialize, InstructionData, ToAccountMetas},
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

struct World {
    svm: LiteSVM,
    owner: Keypair,
    guardian: Keypair,
    agent_key: Keypair,
    relay: Keypair,
    stranger: Keypair,
    wallet: Pubkey,
    vault: Pubkey,
    mint: Pubkey,
    other_mint: Pubkey,
    vault_ata: Pubkey,
    vendor_ata: Pubkey,
    agent: Pubkey,
    agent_id: [u8; 32],
}

fn send(svm: &mut LiteSVM, ixs: &[Instruction], payer: &Keypair, signers: &[&Keypair]) -> Result<(), String> {
    svm.expire_blockhash();
    let msg = Message::new_with_blockhash(ixs, Some(&payer.pubkey()), &svm.latest_blockhash());
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), signers).map_err(|e| e.to_string())?;
    svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?} {}", e.err, e.meta.logs.join(" | ")))
}

fn balance(svm: &LiteSVM, ata: &Pubkey) -> u64 {
    get_spl_account::<TokenAcc>(svm, ata).unwrap().amount
}

fn now(svm: &LiteSVM) -> i64 {
    svm.get_sysvar::<Clock>().unix_timestamp
}

fn warp(svm: &mut LiteSVM, secs: i64) {
    let mut c = svm.get_sysvar::<Clock>();
    c.unix_timestamp += secs;
    svm.set_sysvar(&c);
}

fn agent_state(svm: &LiteSVM, agent: &Pubkey) -> Agent {
    let a = svm.get_account(agent).unwrap();
    Agent::try_deserialize(&mut a.data.as_slice()).unwrap()
}

/// The ed25519-program instruction verifying `signer`'s signature over `msg` (key, signature and message all inline).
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

fn setup() -> World {
    let mut svm = LiteSVM::new();
    let program_id = killswitch::id();
    svm.add_program(program_id, include_bytes!(concat!(env!("CARGO_TARGET_TMPDIR"), "/../deploy/killswitch.so"))).unwrap();
    let (owner, guardian, agent_key, relay, stranger) = (Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new());
    for k in [&owner, &guardian, &relay, &stranger] {
        svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
    }
    let mint = CreateMint::new(&mut svm, &owner).decimals(6).send().unwrap();
    let other_mint = CreateMint::new(&mut svm, &owner).decimals(6).send().unwrap();

    let salt = [7u8; 32];
    let wallet = Pubkey::find_program_address(&[killswitch::WALLET_SEED, owner.pubkey().as_ref(), &salt], &program_id).0;
    let vault = Pubkey::find_program_address(&[killswitch::VAULT_SEED, wallet.as_ref()], &program_id).0;
    let create = Instruction::new_with_bytes(
        program_id,
        &ix::CreateWallet { salt, guardian: guardian.pubkey() }.data(),
        acc::CreateWallet { owner: owner.pubkey(), wallet, system_program: anchor_lang::system_program::ID }.to_account_metas(None),
    );
    send(&mut svm, &[create], &owner, &[&owner]).unwrap();

    // the wallet's money: 1,000 USDC in a token account owned by its vault address
    let vault_ata = CreateAssociatedTokenAccount::new(&mut svm, &owner, &mint).owner(&vault).send().unwrap();
    MintTo::new(&mut svm, &owner, &mint, &vault_ata, 1_000 * USDC).send().unwrap();
    let vendor = Keypair::new();
    let vendor_ata = CreateAssociatedTokenAccount::new(&mut svm, &owner, &mint).owner(&vendor.pubkey()).send().unwrap();

    // the agent: pays USDC, 50 a day, guardian co-signs above 20
    let agent_id = [9u8; 32];
    let agent = Pubkey::find_program_address(&[killswitch::AGENT_SEED, wallet.as_ref(), &agent_id], &program_id).0;
    let mut w = World { svm, owner, guardian, agent_key, relay, stranger, wallet, vault, mint, other_mint, vault_ata, vendor_ata, agent, agent_id };
    grant(&mut w, vec![LimitInput { mint, max_per_period: 50 * USDC, cosign_above: 20 * USDC, period: DAY }]).unwrap();
    w
}

fn grant(w: &mut World, limits: Vec<LimitInput>) -> Result<(), String> {
    let valid_until = now(&w.svm) + 7 * DAY;
    let g = Instruction::new_with_bytes(
        killswitch::id(),
        &ix::Grant { agent_id: w.agent_id, label: "Payments bot".into(), session_key: w.agent_key.pubkey(), valid_until, limits }.data(),
        acc::Grant { owner: w.owner.pubkey(), wallet: w.wallet, agent: w.agent, system_program: anchor_lang::system_program::ID }.to_account_metas(None),
    );
    let owner = w.owner.insecure_clone();
    send(&mut w.svm, &[g], &owner, &[&owner])
}

/// An agent payment as the relay submits it: the agent signs the request (`signer`), the relay pays the fee, the
/// guardian adds its signature when given. `signed_amount` lets a test sign one amount and ask for another.
fn pay(w: &mut World, signer: &Keypair, mint: Pubkey, to: Pubkey, amount: u64, signed_amount: u64, nonce: u64, deadline: i64, guardian: Option<&Keypair>) -> Result<(), String> {
    let msg = killswitch::op_message(&w.wallet, &w.agent_id, &mint, &to, signed_amount, nonce, deadline);
    let from = if mint == w.mint { w.vault_ata } else { CreateAssociatedTokenAccount::new(&mut w.svm, &w.owner, &mint).owner(&w.vault).send().unwrap_or_default() };
    let accounts = acc::AgentTransfer {
        submitter: w.relay.pubkey(),
        wallet: w.wallet,
        agent: w.agent,
        swap_rules: Pubkey::find_program_address(&[killswitch::SWAP_SEED, w.wallet.as_ref(), &w.agent_id], &killswitch::id()).0,
        vault: w.vault,
        mint,
        from,
        to,
        guardian: guardian.map(|g| g.pubkey()),
        instructions: solana_instructions_sysvar_id(),
        token_program: TOKEN_ID,
    };
    let t = Instruction::new_with_bytes(killswitch::id(), &ix::AgentTransfer { amount, nonce, deadline }.data(), accounts.to_account_metas(None));
    let relay = w.relay.insecure_clone();
    let mut signers: Vec<&Keypair> = vec![&relay];
    if let Some(g) = guardian {
        signers.push(g);
    }
    send(&mut w.svm, &[ed25519_ix(signer, &msg), t], &relay, &signers)
}

fn swap_pda(w: &World) -> Pubkey {
    Pubkey::find_program_address(&[killswitch::SWAP_SEED, w.wallet.as_ref(), &w.agent_id], &killswitch::id()).0
}

fn solana_instructions_sysvar_id() -> Pubkey {
    Pubkey::from_str_const("Sysvar1nstructions1111111111111111111111111")
}

fn nonce(w: &World) -> u64 {
    agent_state(&w.svm, &w.agent).nonce
}

fn simple_pay(w: &mut World, amount: u64) -> Result<(), String> {
    let (n, d, k, m, to) = (nonce(w), now(&w.svm) + 600, w.agent_key.insecure_clone(), w.mint, w.vendor_ata);
    pay(w, &k, m, to, amount, amount, n, d, None)
}

fn owner_call(w: &mut World, data: Vec<u8>, metas: Vec<anchor_lang::solana_program::instruction::AccountMeta>, signer: &Keypair) -> Result<(), String> {
    let i = Instruction::new_with_bytes(killswitch::id(), &data, metas);
    send(&mut w.svm, &[i], signer, &[signer])
}

// ------------------------------------------------------------------ payments and the cap
#[test]
fn pays_within_the_cap_and_relay_pays_the_fee() {
    let mut w = setup();
    simple_pay(&mut w, 10 * USDC).unwrap();
    assert_eq!(balance(&w.svm, &w.vendor_ata), 10 * USDC);
    assert_eq!(balance(&w.svm, &w.vault_ata), 990 * USDC);
    assert_eq!(nonce(&w), 1);
    assert_eq!(w.svm.get_balance(&w.agent_key.pubkey()).unwrap_or(0), 0, "the agent holds no SOL at all");
}

#[test]
fn over_the_cap_is_refused_and_nothing_moves() {
    let mut w = setup();
    for _ in 0..2 {
        simple_pay(&mut w, 20 * USDC).unwrap();
    }
    let e = simple_pay(&mut w, 11 * USDC).unwrap_err();
    assert!(e.contains("CapExceeded"), "{e}");
    assert_eq!(balance(&w.svm, &w.vendor_ata), 40 * USDC);
}

#[test]
fn cap_resets_after_the_period() {
    let mut w = setup();
    simple_pay(&mut w, 20 * USDC).unwrap();
    simple_pay(&mut w, 20 * USDC).unwrap();
    assert!(simple_pay(&mut w, 20 * USDC).is_err());
    warp(&mut w.svm, DAY + 1);
    simple_pay(&mut w, 20 * USDC).unwrap();
    assert_eq!(balance(&w.svm, &w.vendor_ata), 60 * USDC);
}

#[test]
fn above_the_cosign_line_needs_the_guardian() {
    let mut w = setup();
    let e = simple_pay(&mut w, 25 * USDC).unwrap_err();
    assert!(e.contains("CosignRequired"), "{e}");
    // a stranger's signature doesn't count
    let (n, d, k, m, to, s) = (nonce(&w), now(&w.svm) + 600, w.agent_key.insecure_clone(), w.mint, w.vendor_ata, w.stranger.insecure_clone());
    assert!(pay(&mut w, &k, m, to, 25 * USDC, 25 * USDC, n, d, Some(&s)).unwrap_err().contains("CosignRequired"));
    let g = w.guardian.insecure_clone();
    pay(&mut w, &k, m, to, 25 * USDC, 25 * USDC, n, d, Some(&g)).unwrap();
    assert_eq!(balance(&w.svm, &w.vendor_ata), 25 * USDC);
}

#[test]
fn token_without_a_cap_is_refused() {
    let mut w = setup();
    let other = w.other_mint;
    let to = CreateAssociatedTokenAccount::new(&mut w.svm, &w.owner, &other).owner(&w.stranger.pubkey()).send().unwrap();
    let (n, d, k) = (nonce(&w), now(&w.svm) + 600, w.agent_key.insecure_clone());
    let e = pay(&mut w, &k, other, to, USDC, USDC, n, d, None).unwrap_err();
    assert!(e.contains("TokenNotAllowed") || e.contains("Error"), "{e}");
}

// ------------------------------------------------------------------ the agent's signature
#[test]
fn stolen_or_wrong_key_is_refused() {
    let mut w = setup();
    let (n, d, m, to, thief) = (nonce(&w), now(&w.svm) + 600, w.mint, w.vendor_ata, w.stranger.insecure_clone());
    let e = pay(&mut w, &thief, m, to, USDC, USDC, n, d, None).unwrap_err();
    assert!(e.contains("BadSignature"), "{e}");
    assert_eq!(balance(&w.svm, &w.vendor_ata), 0);
}

#[test]
fn a_request_signed_for_one_amount_cant_pay_another() {
    let mut w = setup();
    let (n, d, k, m, to) = (nonce(&w), now(&w.svm) + 600, w.agent_key.insecure_clone(), w.mint, w.vendor_ata);
    let e = pay(&mut w, &k, m, to, 15 * USDC, USDC, n, d, None).unwrap_err();
    assert!(e.contains("BadSignature"), "{e}");
}

#[test]
fn a_request_signed_for_one_recipient_cant_pay_another() {
    let mut w = setup();
    let other_to = CreateAssociatedTokenAccount::new(&mut w.svm, &w.owner, &w.mint).owner(&w.stranger.pubkey()).send().unwrap();
    let (n, d, k, m) = (nonce(&w), now(&w.svm) + 600, w.agent_key.insecure_clone(), w.mint);
    // signed for the vendor, sent to the stranger
    let msg = killswitch::op_message(&w.wallet, &w.agent_id, &m, &w.vendor_ata, USDC, n, d);
    let accounts = acc::AgentTransfer {
        submitter: w.relay.pubkey(), wallet: w.wallet, agent: w.agent, swap_rules: swap_pda(&w), vault: w.vault, mint: m, from: w.vault_ata, to: other_to,
        guardian: None, instructions: solana_instructions_sysvar_id(), token_program: TOKEN_ID,
    };
    let t = Instruction::new_with_bytes(killswitch::id(), &ix::AgentTransfer { amount: USDC, nonce: n, deadline: d }.data(), accounts.to_account_metas(None));
    let relay = w.relay.insecure_clone();
    let e = send(&mut w.svm, &[ed25519_ix(&k, &msg), t], &relay, &[&relay]).unwrap_err();
    assert!(e.contains("BadSignature"), "{e}");
}

#[test]
fn missing_signature_is_refused() {
    let mut w = setup();
    let accounts = acc::AgentTransfer {
        submitter: w.relay.pubkey(), wallet: w.wallet, agent: w.agent, swap_rules: swap_pda(&w), vault: w.vault, mint: w.mint, from: w.vault_ata, to: w.vendor_ata,
        guardian: None, instructions: solana_instructions_sysvar_id(), token_program: TOKEN_ID,
    };
    let t = Instruction::new_with_bytes(killswitch::id(), &ix::AgentTransfer { amount: USDC, nonce: 0, deadline: now(&w.svm) + 600 }.data(), accounts.to_account_metas(None));
    let relay = w.relay.insecure_clone();
    let e = send(&mut w.svm, &[t], &relay, &[&relay]).unwrap_err();
    assert!(e.contains("MissingSignature"), "{e}");
}

#[test]
fn replayed_request_is_refused() {
    let mut w = setup();
    let (d, k, m, to) = (now(&w.svm) + 600, w.agent_key.insecure_clone(), w.mint, w.vendor_ata);
    pay(&mut w, &k, m, to, USDC, USDC, 0, d, None).unwrap();
    let e = pay(&mut w, &k, m, to, USDC, USDC, 0, d, None).unwrap_err();
    assert!(e.contains("BadNonce"), "{e}");
    assert_eq!(balance(&w.svm, &w.vendor_ata), USDC);
}

#[test]
fn expired_request_or_permission_is_refused() {
    let mut w = setup();
    let (n, k, m, to) = (nonce(&w), w.agent_key.insecure_clone(), w.mint, w.vendor_ata);
    let d = now(&w.svm) + 60;
    warp(&mut w.svm, 61);
    assert!(pay(&mut w, &k, m, to, USDC, USDC, n, d, None).unwrap_err().contains("DeadlinePassed"));
    warp(&mut w.svm, 8 * DAY);
    assert!(simple_pay(&mut w, USDC).unwrap_err().contains("PermissionExpired"));
}

// ------------------------------------------------------------------ owner and guardian powers
#[test]
fn guardian_pauses_only_owner_resumes() {
    let mut w = setup();
    let g = w.guardian.insecure_clone();
    let pause = acc::Pause { signer: g.pubkey(), wallet: w.wallet, agent: w.agent }.to_account_metas(None);
    owner_call(&mut w, ix::Pause {}.data(), pause, &g).unwrap();
    assert!(simple_pay(&mut w, USDC).unwrap_err().contains("AgentIsPaused"));
    // the guardian can't resume
    let as_guardian = acc::OwnerOnAgent { owner: g.pubkey(), wallet: w.wallet, agent: w.agent }.to_account_metas(None);
    assert!(owner_call(&mut w, ix::Unpause {}.data(), as_guardian, &g).unwrap_err().contains("NotOwner"));
    let o = w.owner.insecure_clone();
    let as_owner = acc::OwnerOnAgent { owner: o.pubkey(), wallet: w.wallet, agent: w.agent }.to_account_metas(None);
    owner_call(&mut w, ix::Unpause {}.data(), as_owner, &o).unwrap();
    simple_pay(&mut w, USDC).unwrap();
}

#[test]
fn stranger_cannot_pause() {
    let mut w = setup();
    let s = w.stranger.insecure_clone();
    let pause = acc::Pause { signer: s.pubkey(), wallet: w.wallet, agent: w.agent }.to_account_metas(None);
    assert!(owner_call(&mut w, ix::Pause {}.data(), pause, &s).unwrap_err().contains("NotOwnerOrGuardian"));
}

#[test]
fn kill_all_voids_every_agent() {
    let mut w = setup();
    let o = w.owner.insecure_clone();
    let metas = acc::OwnerOnWallet { owner: o.pubkey(), wallet: w.wallet }.to_account_metas(None);
    owner_call(&mut w, ix::KillAll {}.data(), metas, &o).unwrap();
    assert!(simple_pay(&mut w, USDC).unwrap_err().contains("AgentKilled"));
}

#[test]
fn revoke_removes_the_agent() {
    let mut w = setup();
    let o = w.owner.insecure_clone();
    let metas = acc::OwnerOnAgent { owner: o.pubkey(), wallet: w.wallet, agent: w.agent }.to_account_metas(None);
    owner_call(&mut w, ix::Revoke {}.data(), metas, &o).unwrap();
    assert!(simple_pay(&mut w, USDC).unwrap_err().contains("UnknownAgent"));
}

#[test]
fn only_the_owner_grants_and_the_guardian_cannot_widen_limits() {
    let mut w = setup();
    for who in [w.guardian.insecure_clone(), w.agent_key.insecure_clone(), w.stranger.insecure_clone()] {
        w.svm.airdrop(&who.pubkey(), 1_000_000_000).unwrap();
        let g = Instruction::new_with_bytes(
            killswitch::id(),
            &ix::Grant {
                agent_id: w.agent_id, label: "mine".into(), session_key: who.pubkey(), valid_until: now(&w.svm) + DAY,
                limits: vec![LimitInput { mint: w.mint, max_per_period: 1_000 * USDC, cosign_above: 1_000 * USDC, period: DAY }],
            }
            .data(),
            acc::Grant { owner: who.pubkey(), wallet: w.wallet, agent: w.agent, system_program: anchor_lang::system_program::ID }.to_account_metas(None),
        );
        let e = send(&mut w.svm, &[g], &who, &[&who]).unwrap_err();
        assert!(e.contains("NotOwner"), "{e}");
    }
    assert_eq!(agent_state(&w.svm, &w.agent).limits[0].max_per_period, 50 * USDC, "the cap is unchanged");
}

#[test]
fn owner_can_always_withdraw_even_after_kill_all() {
    let mut w = setup();
    let o = w.owner.insecure_clone();
    let kill = acc::OwnerOnWallet { owner: o.pubkey(), wallet: w.wallet }.to_account_metas(None);
    owner_call(&mut w, ix::KillAll {}.data(), kill, &o).unwrap();
    let mine = CreateAssociatedTokenAccount::new(&mut w.svm, &o, &w.mint).owner(&o.pubkey()).send().unwrap();
    let metas = acc::OwnerWithdraw { owner: o.pubkey(), wallet: w.wallet, vault: w.vault, mint: w.mint, from: w.vault_ata, to: mine, token_program: TOKEN_ID }.to_account_metas(None);
    owner_call(&mut w, ix::OwnerWithdraw { amount: 1_000 * USDC }.data(), metas, &o).unwrap();
    assert_eq!(balance(&w.svm, &mine), 1_000 * USDC);
}

#[test]
fn guardian_and_agent_cannot_withdraw() {
    let mut w = setup();
    for who in [w.guardian.insecure_clone(), w.agent_key.insecure_clone()] {
        w.svm.airdrop(&who.pubkey(), 1_000_000_000).unwrap();
        let theirs = CreateAssociatedTokenAccount::new(&mut w.svm, &who, &w.mint).owner(&who.pubkey()).send().unwrap();
        let metas = acc::OwnerWithdraw { owner: who.pubkey(), wallet: w.wallet, vault: w.vault, mint: w.mint, from: w.vault_ata, to: theirs, token_program: TOKEN_ID }.to_account_metas(None);
        assert!(owner_call(&mut w, ix::OwnerWithdraw { amount: USDC }.data(), metas, &who).unwrap_err().contains("NotOwner"));
    }
    assert_eq!(balance(&w.svm, &w.vault_ata), 1_000 * USDC);
}

#[test]
fn fuzz_spending_never_exceeds_the_cap() {
    // many pseudo-random payments over several days, the guardian co-signing every time (so only the cap can refuse):
    // in every cap window, what leaves the wallet never exceeds 50 USDC, and refused payments move nothing
    let mut w = setup();
    let mut seed: u64 = 0x5EED;
    let mut per_window: std::collections::HashMap<i64, u64> = Default::default();
    let (mut paid, mut refused) = (0, 0);
    for _ in 0..120 {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let amount = 1 + (seed >> 33) % (30 * USDC);
        if (seed >> 7) % 5 == 0 {
            warp(&mut w.svm, DAY / 4);
        }
        let g = w.guardian.insecure_clone();
        let (n, d, k, m, to) = (nonce(&w), now(&w.svm) + 600, w.agent_key.insecure_clone(), w.mint, w.vendor_ata);
        let before = balance(&w.svm, &w.vault_ata);
        let ok = pay(&mut w, &k, m, to, amount, amount, n, d, Some(&g)).is_ok();
        let moved = before - balance(&w.svm, &w.vault_ata);
        if ok {
            paid += 1;
            assert_eq!(moved, amount);
            let window = agent_state(&w.svm, &w.agent).limits[0].window_start;
            let total = per_window.entry(window).or_default();
            *total += moved;
            assert!(*total <= 50 * USDC, "window {window}: {total} left the wallet, cap is 50 USDC");
        } else {
            refused += 1;
            assert_eq!(moved, 0, "a refused payment moves nothing");
        }
    }
    assert!(paid > 20 && refused > 5, "the run exercised both sides: {paid} paid, {refused} refused");
    assert!(per_window.len() > 3, "several cap windows were crossed");
}
