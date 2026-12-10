//! Funding from the owner's own wallet (Phantom, Solflare…), checked in an in-memory Solana (LiteSVM) with a real SPL
//! token: the owner approves the wallet's vault on their own account and sets a daily limit; only the guardian pulls,
//! only into the wallet, only up to the limit (a new period starts it again), only while the approve lasts; the owner
//! can stop it any time.
use {
    anchor_lang::{prelude::Pubkey, solana_program::instruction::Instruction, InstructionData, ToAccountMetas},
    killswitch::{accounts as acc, instruction as ix},
    litesvm::LiteSVM,
    litesvm_token::{get_spl_account, spl_token, spl_token::state::Account as TokenAcc, CreateAssociatedTokenAccount, CreateMint, MintTo, TOKEN_ID},
    solana_clock::Clock,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
};

const DAY: i64 = 86_400;
const USDC: u64 = 1_000_000;

struct W {
    svm: LiteSVM,
    owner: Keypair,
    guardian: Keypair,
    stranger: Keypair,
    wallet: Pubkey,
    vault: Pubkey,
    mint: Pubkey,
    vault_ata: Pubkey,
    owner_ata: Pubkey,
    funding: Pubkey,
}

fn send(svm: &mut LiteSVM, ixs: &[Instruction], payer: &Keypair, signers: &[&Keypair]) -> Result<(), String> {
    svm.expire_blockhash();
    let msg = Message::new_with_blockhash(ixs, Some(&payer.pubkey()), &svm.latest_blockhash());
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), signers).map_err(|e| e.to_string())?;
    svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?} {}", e.err, e.meta.logs.join(" | ")))
}
fn bal(svm: &LiteSVM, a: &Pubkey) -> u64 {
    get_spl_account::<TokenAcc>(svm, a).unwrap().amount
}
fn warp(svm: &mut LiteSVM, secs: i64) {
    let mut c = svm.get_sysvar::<Clock>();
    c.unix_timestamp += secs;
    svm.set_sysvar(&c);
}

fn setup() -> W {
    let mut svm = LiteSVM::new();
    let pid = killswitch::id();
    svm.add_program(pid, include_bytes!(concat!(env!("CARGO_TARGET_TMPDIR"), "/../deploy/killswitch.so"))).unwrap();
    let (owner, guardian, stranger) = (Keypair::new(), Keypair::new(), Keypair::new());
    for k in [&owner, &guardian, &stranger] {
        svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
    }
    let mint = CreateMint::new(&mut svm, &owner).decimals(6).send().unwrap();
    let salt = [3u8; 32];
    let wallet = Pubkey::find_program_address(&[killswitch::WALLET_SEED, owner.pubkey().as_ref(), &salt], &pid).0;
    let vault = Pubkey::find_program_address(&[killswitch::VAULT_SEED, wallet.as_ref()], &pid).0;
    let create = Instruction::new_with_bytes(pid, &ix::CreateWallet { salt, guardian: guardian.pubkey() }.data(),
        acc::CreateWallet { owner: owner.pubkey(), wallet, system_program: anchor_lang::system_program::ID }.to_account_metas(None));
    send(&mut svm, &[create], &owner, &[&owner]).unwrap();
    let vault_ata = CreateAssociatedTokenAccount::new(&mut svm, &owner, &mint).owner(&vault).send().unwrap();
    // the owner's own money: 500 USDC in their own account (their Phantom)
    let owner_ata = CreateAssociatedTokenAccount::new(&mut svm, &owner, &mint).owner(&owner.pubkey()).send().unwrap();
    MintTo::new(&mut svm, &owner, &mint, &owner_ata, 500 * USDC).send().unwrap();
    let funding = Pubkey::find_program_address(&[killswitch::FUNDING_SEED, wallet.as_ref(), mint.as_ref()], &pid).0;
    W { svm, owner, guardian, stranger, wallet, vault, mint, vault_ata, owner_ata, funding }
}

/// The owner turns funding on: approve the vault on their account for `allowance`, and a limit of `daily` a day.
fn connect(w: &mut W, signer: &Keypair, daily: u64, allowance: u64) -> Result<(), String> {
    let approve = spl_token::instruction::approve(&TOKEN_ID, &w.owner_ata, &w.vault, &signer.pubkey(), &[], allowance).unwrap();
    let set = Instruction::new_with_bytes(killswitch::id(), &ix::SetFunding { max_per_period: daily, period: DAY }.data(),
        acc::SetFunding { owner: signer.pubkey(), wallet: w.wallet, mint: w.mint, source: w.owner_ata, funding: w.funding, system_program: anchor_lang::system_program::ID }.to_account_metas(None));
    send(&mut w.svm, &[approve, set], signer, &[signer])
}
fn fund(w: &mut W, signer: &Keypair, amount: u64, to: Option<Pubkey>) -> Result<(), String> {
    let to = to.unwrap_or(w.vault_ata);
    let i = Instruction::new_with_bytes(killswitch::id(), &ix::Fund { amount }.data(),
        acc::Fund { guardian: signer.pubkey(), wallet: w.wallet, funding: w.funding, vault: w.vault, mint: w.mint, source: w.owner_ata, to, token_program: TOKEN_ID }.to_account_metas(None));
    send(&mut w.svm, &[i], signer, &[signer])
}

#[test]
fn the_guardian_tops_the_wallet_up_within_the_daily_limit() {
    let mut w = setup();
    let owner = w.owner.insecure_clone();
    let guardian = w.guardian.insecure_clone();
    connect(&mut w, &owner, 50 * USDC, 200 * USDC).unwrap();
    // the money stays in the owner's account until a payment needs it
    assert_eq!((bal(&w.svm, &w.owner_ata), bal(&w.svm, &w.vault_ata)), (500 * USDC, 0));
    fund(&mut w, &guardian, 30 * USDC, None).unwrap();
    assert_eq!((bal(&w.svm, &w.owner_ata), bal(&w.svm, &w.vault_ata)), (470 * USDC, 30 * USDC));
    // 30 + 25 is over the 50 a day
    assert!(fund(&mut w, &guardian, 25 * USDC, None).unwrap_err().contains("FundingLimit"));
    fund(&mut w, &guardian, 20 * USDC, None).unwrap();
    // the next day, the limit starts again
    warp(&mut w.svm, DAY);
    fund(&mut w, &guardian, 50 * USDC, None).unwrap();
    assert_eq!(bal(&w.svm, &w.vault_ata), 100 * USDC);
}

#[test]
fn only_the_guardian_pulls_and_only_into_the_wallet() {
    let mut w = setup();
    let owner = w.owner.insecure_clone();
    let stranger = w.stranger.insecure_clone();
    let guardian = w.guardian.insecure_clone();
    connect(&mut w, &owner, 50 * USDC, 200 * USDC).unwrap();
    assert!(fund(&mut w, &stranger, 10 * USDC, None).unwrap_err().contains("NotGuardian"));
    // not even the guardian can send it anywhere but the wallet's own account
    let elsewhere = CreateAssociatedTokenAccount::new(&mut w.svm, &owner, &w.mint).owner(&guardian.pubkey()).send().unwrap();
    assert!(fund(&mut w, &guardian, 10 * USDC, Some(elsewhere)).is_err());
    assert_eq!(bal(&w.svm, &elsewhere), 0);
    assert_eq!(bal(&w.svm, &w.owner_ata), 500 * USDC);
}

#[test]
fn only_the_owner_turns_it_on_and_the_approve_caps_it() {
    let mut w = setup();
    let stranger = w.stranger.insecure_clone();
    let owner = w.owner.insecure_clone();
    let guardian = w.guardian.insecure_clone();
    assert!(connect(&mut w, &stranger, 50 * USDC, 200 * USDC).is_err(), "a stranger can't set funding on someone's wallet");
    // the approve is the hard ceiling: 40 approved, a 50-a-day limit still stops at 40
    connect(&mut w, &owner, 50 * USDC, 40 * USDC).unwrap();
    fund(&mut w, &guardian, 30 * USDC, None).unwrap();
    assert!(fund(&mut w, &guardian, 15 * USDC, None).is_err(), "over what the owner approved");
}

#[test]
fn funding_from_a_second_wallet_needs_that_wallets_own_approval() {
    // the owner logs in with one wallet (Phantom) and funds from another of theirs (Solflare), like Coinbase next to
    // MetaMask on Base: both sign, the second wallet approving its own account
    let mut w = setup();
    let owner = w.owner.insecure_clone();
    let guardian = w.guardian.insecure_clone();
    let second = Keypair::new();
    w.svm.airdrop(&second.pubkey(), 1_000_000_000).unwrap();
    let second_ata = CreateAssociatedTokenAccount::new(&mut w.svm, &owner, &w.mint).owner(&second.pubkey()).send().unwrap();
    MintTo::new(&mut w.svm, &owner, &w.mint, &second_ata, 300 * USDC).send().unwrap();
    let set = |w: &W| Instruction::new_with_bytes(killswitch::id(), &ix::SetFunding { max_per_period: 50 * USDC, period: DAY }.data(),
        acc::SetFunding { owner: owner.pubkey(), wallet: w.wallet, mint: w.mint, source: second_ata, funding: w.funding, system_program: anchor_lang::system_program::ID }.to_account_metas(None));
    // the owner alone can point at it, but without the second wallet's approve nothing can be pulled
    let i = set(&w);
    send(&mut w.svm, &[i], &owner, &[&owner]).unwrap();
    let pull = |w: &W, amount: u64| Instruction::new_with_bytes(killswitch::id(), &ix::Fund { amount }.data(),
        acc::Fund { guardian: guardian.pubkey(), wallet: w.wallet, funding: w.funding, vault: w.vault, mint: w.mint, source: second_ata, to: w.vault_ata, token_program: TOKEN_ID }.to_account_metas(None));
    let i = pull(&w, 10 * USDC);
    assert!(send(&mut w.svm, &[i], &guardian, &[&guardian]).is_err(), "no approve from the second wallet: nothing moves");
    // the second wallet approves its own account (one transaction, both wallets sign)
    let approve = spl_token::instruction::approve(&TOKEN_ID, &second_ata, &w.vault, &second.pubkey(), &[], 100 * USDC).unwrap();
    let i = set(&w);
    send(&mut w.svm, &[approve, i], &owner, &[&owner, &second]).unwrap();
    let i = pull(&w, 30 * USDC);
    send(&mut w.svm, &[i], &guardian, &[&guardian]).unwrap();
    assert_eq!((bal(&w.svm, &second_ata), bal(&w.svm, &w.vault_ata)), (270 * USDC, 30 * USDC));
    assert_eq!(bal(&w.svm, &w.owner_ata), 500 * USDC, "the login wallet's own money is untouched");
}

#[test]
fn the_owner_stops_it_any_time() {
    let mut w = setup();
    let owner = w.owner.insecure_clone();
    let guardian = w.guardian.insecure_clone();
    connect(&mut w, &owner, 50 * USDC, 200 * USDC).unwrap();
    // revoke in their wallet: nothing more can be taken
    let revoke = spl_token::instruction::revoke(&TOKEN_ID, &w.owner_ata, &owner.pubkey(), &[]).unwrap();
    send(&mut w.svm, &[revoke], &owner, &[&owner]).unwrap();
    assert!(fund(&mut w, &guardian, 10 * USDC, None).is_err());
    // turn it off in Killswitch too
    let rm = Instruction::new_with_bytes(killswitch::id(), &ix::RemoveFunding {}.data(),
        acc::RemoveFunding { owner: owner.pubkey(), wallet: w.wallet, funding: w.funding }.to_account_metas(None));
    let stranger = w.stranger.insecure_clone();
    let rm_stranger = Instruction::new_with_bytes(killswitch::id(), &ix::RemoveFunding {}.data(),
        acc::RemoveFunding { owner: stranger.pubkey(), wallet: w.wallet, funding: w.funding }.to_account_metas(None));
    assert!(send(&mut w.svm, &[rm_stranger], &stranger, &[&stranger]).unwrap_err().contains("NotOwner"));
    send(&mut w.svm, &[rm], &owner, &[&owner]).unwrap();
    assert!(w.svm.get_account(&w.funding).map(|a| a.lamports == 0).unwrap_or(true), "closed");
    assert_eq!(bal(&w.svm, &w.owner_ata), 500 * USDC);
}
