//! $KILL staking and guardian bonds on Solana, every rule checked in an in-memory Solana (LiteSVM) with a real SPL
//! token, mirroring the Base contracts' tests (token/test/StakingAndBonds.t.sol).
use {
    anchor_lang::{prelude::Pubkey, solana_program::instruction::Instruction, AccountDeserialize, InstructionData, ToAccountMetas},
    ks_kill::{accounts as acc, instruction as ix, GuardianAccount, StakeAccount},
    litesvm::LiteSVM,
    litesvm_token::{get_spl_account, spl_token::state::Account as TokenAcc, CreateAssociatedTokenAccount, CreateMint, MintTo, TOKEN_ID},
    solana_clock::Clock,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
};

const KILL: u64 = 1_000_000_000; // 9 decimals
const DAY: i64 = 86_400;
const SYS: Pubkey = anchor_lang::system_program::ID;

struct W {
    svm: LiteSVM,
    admin: Keypair,
    mint: Pubkey,
    pool: Pubkey,
    pool_vault: Pubkey,
    registry: Pubkey,
    bond_vault: Pubkey,
    treasury: Keypair,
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
fn ixn(data: Vec<u8>, metas: Vec<anchor_lang::prelude::AccountMeta>) -> Instruction {
    Instruction::new_with_bytes(ks_kill::id(), &data, metas)
}
fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &ks_kill::id()).0
}

fn setup() -> W {
    let mut svm = LiteSVM::new();
    svm.add_program(ks_kill::id(), include_bytes!(concat!(env!("CARGO_TARGET_TMPDIR"), "/../deploy/ks_kill.so"))).unwrap();
    let (admin, treasury) = (Keypair::new(), Keypair::new());
    svm.airdrop(&admin.pubkey(), 100_000_000_000).unwrap();
    let mint = CreateMint::new(&mut svm, &admin).decimals(9).send().unwrap();
    let pool = pda(&[ks_kill::POOL_SEED, mint.as_ref()]);
    let pool_vault = pda(&[ks_kill::POOL_VAULT_SEED, pool.as_ref()]);
    let registry = pda(&[ks_kill::REGISTRY_SEED, mint.as_ref()]);
    let bond_vault = pda(&[ks_kill::BOND_VAULT_SEED, registry.as_ref()]);
    let init_pool = ixn(
        ix::InitPool { unstake_delay: 7 * DAY }.data(),
        acc::InitPool { admin: admin.pubkey(), mint, pool, vault: pool_vault, token_program: TOKEN_ID, system_program: SYS }.to_account_metas(None),
    );
    let init_reg = ixn(
        ix::InitRegistry { bond_amount: 100_000 * KILL, withdraw_delay: 14 * DAY, challenge_window: 3 * DAY, max_bps: 5_000, treasury: treasury.pubkey() }.data(),
        acc::InitRegistry { admin: admin.pubkey(), mint, registry, vault: bond_vault, token_program: TOKEN_ID, system_program: SYS }.to_account_metas(None),
    );
    send(&mut svm, &[init_pool, init_reg], &admin, &[&admin]).unwrap();
    W { svm, admin, mint, pool, pool_vault, registry, bond_vault, treasury }
}

/// A person with SOL and `kill` KILL in their token account.
fn person(w: &mut W, kill: u64) -> (Keypair, Pubkey) {
    let k = Keypair::new();
    w.svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
    let ata = CreateAssociatedTokenAccount::new(&mut w.svm, &w.admin, &w.mint).owner(&k.pubkey()).send().unwrap();
    if kill > 0 {
        MintTo::new(&mut w.svm, &w.admin, &w.mint, &ata, kill).send().unwrap();
    }
    (k, ata)
}

// ------------------------------------------------------------------ staking calls
fn stake(w: &mut W, who: &Keypair, from: Pubkey, amount: u64) -> Result<(), String> {
    let s = pda(&[ks_kill::STAKE_SEED, w.pool.as_ref(), who.pubkey().as_ref()]);
    let i = ixn(ix::Stake { amount }.data(), acc::Stake { owner: who.pubkey(), pool: w.pool, stake: s, mint: w.mint, from, vault: w.pool_vault, token_program: TOKEN_ID, system_program: SYS }.to_account_metas(None));
    send(&mut w.svm, &[i], who, &[who])
}
fn request_unstake(w: &mut W, who: &Keypair, amount: u64) -> Result<(), String> {
    let s = pda(&[ks_kill::STAKE_SEED, w.pool.as_ref(), who.pubkey().as_ref()]);
    let i = ixn(ix::RequestUnstake { amount }.data(), acc::StakeOwner { owner: who.pubkey(), pool: w.pool, stake: s }.to_account_metas(None));
    send(&mut w.svm, &[i], who, &[who])
}
fn stake_move(w: &mut W, who: &Keypair, to: Pubkey, claim: bool) -> Result<(), String> {
    let s = pda(&[ks_kill::STAKE_SEED, w.pool.as_ref(), who.pubkey().as_ref()]);
    let metas = acc::StakeMove { owner: who.pubkey(), pool: w.pool, stake: s, mint: w.mint, vault: w.pool_vault, to, token_program: TOKEN_ID }.to_account_metas(None);
    let i = if claim { ixn(ix::Claim {}.data(), metas) } else { ixn(ix::Withdraw {}.data(), metas) };
    send(&mut w.svm, &[i], who, &[who])
}
fn add_rewards(w: &mut W, signer: &Keypair, from: Pubkey, amount: u64, duration: i64) -> Result<(), String> {
    let i = ixn(ix::AddRewards { amount, duration }.data(), acc::AddRewards { admin: signer.pubkey(), pool: w.pool, mint: w.mint, from, vault: w.pool_vault, token_program: TOKEN_ID }.to_account_metas(None));
    send(&mut w.svm, &[i], signer, &[signer])
}
fn stake_of(w: &W, who: &Pubkey) -> StakeAccount {
    let s = pda(&[ks_kill::STAKE_SEED, w.pool.as_ref(), who.as_ref()]);
    StakeAccount::try_deserialize(&mut w.svm.get_account(&s).unwrap().data.as_slice()).unwrap()
}

// ------------------------------------------------------------------ registry calls
fn guardian_pda(w: &W, g: &Pubkey) -> Pubkey {
    pda(&[ks_kill::GUARDIAN_SEED, w.registry.as_ref(), g.as_ref()])
}
fn guardian_of(w: &W, g: &Pubkey) -> GuardianAccount {
    GuardianAccount::try_deserialize(&mut w.svm.get_account(&guardian_pda(w, g)).unwrap().data.as_slice()).unwrap()
}
fn approve(w: &mut W, signer: &Keypair, g: &Pubkey, ok: bool) -> Result<(), String> {
    let i = ixn(ix::SetApproved { ok }.data(), acc::SetApproved { admin: signer.pubkey(), registry: w.registry, guardian_key: *g, guardian: guardian_pda(w, g), system_program: SYS }.to_account_metas(None));
    send(&mut w.svm, &[i], signer, &[signer])
}
fn bond(w: &mut W, payer: &Keypair, from: Pubkey, g: &Pubkey, amount: u64) -> Result<(), String> {
    let i = ixn(ix::Bond { amount }.data(), acc::Bond { payer: payer.pubkey(), registry: w.registry, guardian_key: *g, guardian: guardian_pda(w, g), mint: w.mint, from, vault: w.bond_vault, token_program: TOKEN_ID, system_program: SYS }.to_account_metas(None));
    send(&mut w.svm, &[i], payer, &[payer])
}
fn request_exit(w: &mut W, g: &Keypair) -> Result<(), String> {
    let i = ixn(ix::RequestExit {}.data(), acc::GuardianSelf { signer: g.pubkey(), registry: w.registry, guardian: guardian_pda(w, &g.pubkey()) }.to_account_metas(None));
    send(&mut w.svm, &[i], g, &[g])
}
fn withdraw_bond(w: &mut W, g: &Keypair, to: Pubkey) -> Result<(), String> {
    let i = ixn(ix::WithdrawBond {}.data(), acc::WithdrawBond { signer: g.pubkey(), registry: w.registry, guardian: guardian_pda(w, &g.pubkey()), mint: w.mint, vault: w.bond_vault, to, token_program: TOKEN_ID }.to_account_metas(None));
    send(&mut w.svm, &[i], g, &[g])
}
fn case_pda(w: &W, id: u64) -> Pubkey {
    pda(&[ks_kill::CASE_SEED, w.registry.as_ref(), &id.to_le_bytes()])
}
fn propose(w: &mut W, signer: &Keypair, g: &Pubkey, id: u64, bps: u16, victim: Pubkey, loss: u64) -> Result<(), String> {
    let i = ixn(
        ix::Propose { bps, victim, loss, evidence: "https://example.com/case".into() }.data(),
        acc::Propose { slasher: signer.pubkey(), registry: w.registry, guardian: guardian_pda(w, g), case: case_pda(w, id), system_program: SYS }.to_account_metas(None),
    );
    send(&mut w.svm, &[i], signer, &[signer])
}
fn answer(w: &mut W, signer: &Keypair, id: u64) -> Result<(), String> {
    let i = ixn(ix::Answer { text: "my side: https://example.com/answer".into() }.data(), acc::Answer { signer: signer.pubkey(), case: case_pda(w, id) }.to_account_metas(None));
    send(&mut w.svm, &[i], signer, &[signer])
}
fn drop_case(w: &mut W, signer: &Keypair, g: &Pubkey, id: u64) -> Result<(), String> {
    let i = ixn(ix::DropCase { why: "mistake".into() }.data(), acc::DropCase { slasher: signer.pubkey(), registry: w.registry, case: case_pda(w, id), guardian: guardian_pda(w, g) }.to_account_metas(None));
    send(&mut w.svm, &[i], signer, &[signer])
}
fn execute(w: &mut W, payer: &Keypair, g: &Pubkey, id: u64, victim_ata: Pubkey, treasury_ata: Pubkey) -> Result<(), String> {
    let i = ixn(
        ix::Execute {}.data(),
        acc::Execute { registry: w.registry, case: case_pda(w, id), guardian: guardian_pda(w, g), mint: w.mint, vault: w.bond_vault, victim_account: victim_ata, treasury_account: treasury_ata, token_program: TOKEN_ID }.to_account_metas(None),
    );
    send(&mut w.svm, &[i], payer, &[payer])
}

// ================================================================== staking
#[test]
fn rewards_are_shared_by_stake_and_time() {
    let mut w = setup();
    let (alice, a_ata) = person(&mut w, 1_000 * KILL);
    let (bob, b_ata) = person(&mut w, 3_000 * KILL);
    let admin = w.admin.insecure_clone();
    let (_, admin_ata) = { let a = CreateAssociatedTokenAccount::new(&mut w.svm, &admin, &w.mint).owner(&admin.pubkey()).send().unwrap(); MintTo::new(&mut w.svm, &admin, &w.mint, &a, 1_000_000 * KILL).send().unwrap(); ((), a) };
    stake(&mut w, &alice, a_ata, 1_000 * KILL).unwrap();
    stake(&mut w, &bob, b_ata, 3_000 * KILL).unwrap();
    // 1,000 KILL over 10 days: alice has 1/4 of the stake, bob 3/4
    add_rewards(&mut w, &admin, admin_ata, 1_000 * KILL, 10 * DAY).unwrap();
    warp(&mut w.svm, 10 * DAY);
    stake_move(&mut w, &alice, a_ata, true).unwrap();
    stake_move(&mut w, &bob, b_ata, true).unwrap();
    let (a, b) = (bal(&w.svm, &a_ata), bal(&w.svm, &b_ata));
    assert!(a > 249 * KILL && a <= 250 * KILL, "alice got {a}");
    assert!(b > 749 * KILL && b <= 750 * KILL, "bob got {b}");
    // nothing more after the period ends
    warp(&mut w.svm, 5 * DAY);
    stake_move(&mut w, &alice, a_ata, true).unwrap();
    assert_eq!(bal(&w.svm, &a_ata), a);
}

#[test]
fn unstaking_stops_earning_and_waits_out_the_delay() {
    let mut w = setup();
    let (alice, a_ata) = person(&mut w, 1_000 * KILL);
    let admin = w.admin.insecure_clone();
    let admin_ata = CreateAssociatedTokenAccount::new(&mut w.svm, &admin, &w.mint).owner(&admin.pubkey()).send().unwrap();
    MintTo::new(&mut w.svm, &admin, &w.mint, &admin_ata, 10_000 * KILL).send().unwrap();
    stake(&mut w, &alice, a_ata, 1_000 * KILL).unwrap();
    add_rewards(&mut w, &admin, admin_ata, 1_000 * KILL, 10 * DAY).unwrap();
    warp(&mut w.svm, 5 * DAY);
    assert!(request_unstake(&mut w, &alice, 2_000 * KILL).is_err(), "can't unstake more than staked");
    request_unstake(&mut w, &alice, 1_000 * KILL).unwrap();
    let earned = stake_of(&w, &alice.pubkey()).earned;
    warp(&mut w.svm, 3 * DAY);
    assert!(stake_move(&mut w, &alice, a_ata, false).unwrap_err().contains("NotReady"));
    warp(&mut w.svm, 4 * DAY);
    stake_move(&mut w, &alice, a_ata, false).unwrap();
    assert_eq!(bal(&w.svm, &a_ata), 1_000 * KILL, "staked tokens back");
    stake_move(&mut w, &alice, a_ata, true).unwrap();
    assert_eq!(bal(&w.svm, &a_ata), 1_000 * KILL + earned, "rewards stopped at the request");
    assert!(earned > 499 * KILL && earned <= 500 * KILL);
}

#[test]
fn only_the_admin_adds_rewards_and_never_from_holders_money() {
    let mut w = setup();
    let (alice, a_ata) = person(&mut w, 1_000 * KILL);
    stake(&mut w, &alice, a_ata, 500 * KILL).unwrap();
    let (mallory, m_ata) = person(&mut w, 100 * KILL);
    assert!(add_rewards(&mut w, &mallory, m_ata, 100 * KILL, DAY).unwrap_err().contains("NotAdmin"));
    let admin = w.admin.insecure_clone();
    let admin_ata = CreateAssociatedTokenAccount::new(&mut w.svm, &admin, &w.mint).owner(&admin.pubkey()).send().unwrap();
    MintTo::new(&mut w.svm, &admin, &w.mint, &admin_ata, 100 * KILL).send().unwrap();
    add_rewards(&mut w, &admin, admin_ata, 100 * KILL, DAY).unwrap();
    // the vault holds 500 staked + 100 reward: a holder can always get their 500 back
    assert_eq!(bal(&w.svm, &w.pool_vault), 600 * KILL);
    assert!(stake(&mut w, &alice, a_ata, 0).unwrap_err().contains("ZeroAmount"));
}

// ================================================================== guardian bonds
#[test]
fn only_approved_guardians_bond_and_leaving_takes_the_delay() {
    let mut w = setup();
    let (g, g_ata) = person(&mut w, 200_000 * KILL);
    assert!(bond(&mut w, &g, g_ata, &g.pubkey(), 100_000 * KILL).unwrap_err().contains("NotApproved"));
    let (mallory, _) = person(&mut w, 0);
    assert!(approve(&mut w, &mallory, &g.pubkey(), true).unwrap_err().contains("NotAdmin"));
    let admin = w.admin.insecure_clone();
    approve(&mut w, &admin, &g.pubkey(), true).unwrap();
    bond(&mut w, &g, g_ata, &g.pubkey(), 100_000 * KILL).unwrap();
    let x = guardian_of(&w, &g.pubkey());
    assert_eq!(x.bond, 100_000 * KILL);
    assert!(x.approved && x.exit_ready_at == 0, "active: bonded, approved, not leaving");
    // only the guardian takes it out: a stranger can't start its exit
    assert!(request_exit(&mut w, &mallory).is_err());
    assert!(withdraw_bond(&mut w, &g, g_ata).unwrap_err().contains("NotLeaving"));
    request_exit(&mut w, &g).unwrap();
    assert!(bond(&mut w, &g, g_ata, &g.pubkey(), KILL).unwrap_err().contains("Leaving"));
    warp(&mut w.svm, 13 * DAY);
    assert!(withdraw_bond(&mut w, &g, g_ata).unwrap_err().contains("NotReady"));
    warp(&mut w.svm, DAY);
    withdraw_bond(&mut w, &g, g_ata).unwrap();
    assert_eq!(bal(&w.svm, &g_ata), 200_000 * KILL);
}

#[test]
fn a_slashing_case_blocks_the_exit_then_pays_the_victim_first() {
    let mut w = setup();
    let admin = w.admin.insecure_clone();
    let (g, g_ata) = person(&mut w, 100_000 * KILL);
    let (victim, victim_ata) = person(&mut w, 0);
    let treasury = w.treasury.insecure_clone();
    let treasury_ata = CreateAssociatedTokenAccount::new(&mut w.svm, &admin, &w.mint).owner(&treasury.pubkey()).send().unwrap();
    approve(&mut w, &admin, &g.pubkey(), true).unwrap();
    bond(&mut w, &g, g_ata, &g.pubkey(), 100_000 * KILL).unwrap();

    // only the slasher opens a case, within the per-case maximum
    assert!(propose(&mut w, &g, &g.pubkey(), 0, 1_000, victim.pubkey(), 5_000 * KILL).unwrap_err().contains("NotSlasher"));
    assert!(propose(&mut w, &admin, &g.pubkey(), 0, 6_000, victim.pubkey(), 5_000 * KILL).unwrap_err().contains("TooMuch"));
    // 20% of the bond (20,000), the victim lost 5,000: 5,000 to the victim, 15,000 to the treasury
    propose(&mut w, &admin, &g.pubkey(), 0, 2_000, victim.pubkey(), 5_000 * KILL).unwrap();
    assert_eq!(guardian_of(&w, &g.pubkey()).open_cases, 1);
    // the guardian answers; nobody else can
    answer(&mut w, &g, 0).unwrap();
    assert!(answer(&mut w, &victim, 0).unwrap_err().contains("NotTheGuardian"));
    // it can't leave with its bond while the case is open
    request_exit(&mut w, &g).unwrap();
    warp(&mut w.svm, 14 * DAY);
    assert!(withdraw_bond(&mut w, &g, g_ata).unwrap_err().contains("UnderCase"));
    // the money goes only to the case's victim and the treasury
    assert!(execute(&mut w, &victim, &g.pubkey(), 0, g_ata, treasury_ata).unwrap_err().contains("WrongRecipient"));
    execute(&mut w, &victim, &g.pubkey(), 0, victim_ata, treasury_ata).unwrap();
    assert_eq!(bal(&w.svm, &victim_ata), 5_000 * KILL);
    assert_eq!(bal(&w.svm, &treasury_ata), 15_000 * KILL);
    let x = guardian_of(&w, &g.pubkey());
    assert_eq!((x.bond, x.open_cases), (80_000 * KILL, 0));
    assert!(execute(&mut w, &victim, &g.pubkey(), 0, victim_ata, treasury_ata).unwrap_err().contains("NotOpen"));
    // now it can leave with what is left
    withdraw_bond(&mut w, &g, g_ata).unwrap();
    assert_eq!(bal(&w.svm, &g_ata), 80_000 * KILL);
}

#[test]
fn the_window_must_pass_and_the_slasher_can_drop_a_case() {
    let mut w = setup();
    let admin = w.admin.insecure_clone();
    let (g, g_ata) = person(&mut w, 100_000 * KILL);
    let (victim, victim_ata) = person(&mut w, 0);
    let treasury = w.treasury.insecure_clone();
    let treasury_ata = CreateAssociatedTokenAccount::new(&mut w.svm, &admin, &w.mint).owner(&treasury.pubkey()).send().unwrap();
    approve(&mut w, &admin, &g.pubkey(), true).unwrap();
    bond(&mut w, &g, g_ata, &g.pubkey(), 100_000 * KILL).unwrap();
    propose(&mut w, &admin, &g.pubkey(), 0, 5_000, victim.pubkey(), 1_000_000 * KILL).unwrap();
    warp(&mut w.svm, 2 * DAY);
    assert!(execute(&mut w, &victim, &g.pubkey(), 0, victim_ata, treasury_ata).unwrap_err().contains("TooEarly"));
    assert!(drop_case(&mut w, &victim, &g.pubkey(), 0).unwrap_err().contains("NotSlasher"));
    drop_case(&mut w, &admin, &g.pubkey(), 0).unwrap();
    warp(&mut w.svm, 2 * DAY);
    assert!(execute(&mut w, &victim, &g.pubkey(), 0, victim_ata, treasury_ata).unwrap_err().contains("NotOpen"));
    let x = guardian_of(&w, &g.pubkey());
    assert_eq!((x.bond, x.open_cases), (100_000 * KILL, 0));
    // a second case: half the bond, all to the victim (its loss is larger)
    propose(&mut w, &admin, &g.pubkey(), 1, 5_000, victim.pubkey(), 1_000_000 * KILL).unwrap();
    warp(&mut w.svm, 3 * DAY);
    execute(&mut w, &victim, &g.pubkey(), 1, victim_ata, treasury_ata).unwrap();
    assert_eq!(bal(&w.svm, &victim_ata), 50_000 * KILL);
    assert_eq!(bal(&w.svm, &treasury_ata), 0);
}
