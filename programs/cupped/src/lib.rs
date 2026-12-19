// Cupped base-layer program (Phase 2).
//
// Scope (docs/ROADMAP.md Phase 2): Config, create, join, cancel, Vault accounting,
// settlement and emergency refund, with length-6 seat arrays from day one.
//
// Sources:
// - docs/SPEC.md (rules, payout modes, emergency_refund)
// - docs/ARCHITECTURE.md (accounts, instructions, invariants)
// - docs/DECISIONS.md (single terminal commit, fees, payout layout)
// - MagicBlock Dev Skill v0.5.3 references/magic-actions.md (action handler owner acceptance;
//   Phase 3 attaches settle_match as the post-commit action and terminal commit is
//   commit-and-undelegate, so the base Match is program-owned when settlement runs)

use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, Transfer as SystemTransfer};
use anchor_lang::{AccountDeserialize, AccountSerialize};

pub mod rules;

declare_id!("G6vasp6BiBnCAeMSeZaCp6icRRA6jefhHh3rcsVaKpRS");

pub const MAX_SEATS: usize = 6;
pub const MIN_PLAYERS: usize = 2;
pub const MAX_BPS: u64 = 10_000;
pub const START_DICE_MAX: u8 = 5;
pub const SEAT_NONE: u8 = 255;

pub const CONFIG_SEED: &[u8] = b"config";
pub const MATCH_SEED: &[u8] = b"match";
pub const VAULT_SEED: &[u8] = b"vault";

// Status enum (docs/ARCHITECTURE.md)
pub const STATUS_OPEN: u8 = 0;
pub const STATUS_FUNDED: u8 = 1;
pub const STATUS_DELEGATED: u8 = 2;
pub const STATUS_AWAITING_ROLL: u8 = 3;
pub const STATUS_IN_ROUND: u8 = 4;
pub const STATUS_REVEALING: u8 = 5;
pub const STATUS_FINISHED: u8 = 6;
pub const STATUS_SETTLED: u8 = 7;
pub const STATUS_CANCELLED: u8 = 8;

// Payout modes
pub const PAYOUT_WINNER_TAKES_ALL: u8 = 0;
pub const PAYOUT_SPLIT_60_30_10: u8 = 1;

/// Delegation Program id on devnet/mainnet (docs/MAGICBLOCK_NOTES.md). While an account is
/// delegated, its base-layer owner is the Delegation Program instead of this program.
pub const DELEGATION_PROGRAM_ID: Pubkey =
    anchor_lang::pubkey!("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");

#[error_code]
pub enum CuppedError {
    #[msg("Unauthorized")]
    Unauthorized,
    #[msg("Invalid configuration")]
    InvalidConfig,
    #[msg("Invalid stake")]
    InvalidStake,
    #[msg("Invalid player count")]
    InvalidPlayerCount,
    #[msg("Match is not open")]
    MatchNotOpen,
    #[msg("Match is full")]
    MatchFull,
    #[msg("Player already joined")]
    AlreadyJoined,
    #[msg("Match is not finished")]
    MatchNotFinished,
    #[msg("Invalid payout")]
    InvalidPayout,
    #[msg("Invalid fee basis points")]
    InvalidFeeBps,
    #[msg("Invalid payout mode")]
    InvalidPayoutMode,
    #[msg("Invalid ranking")]
    InvalidRanking,
    #[msg("Vault already settled")]
    VaultAlreadySettled,
    #[msg("Insufficient vault balance")]
    InsufficientVaultBalance,
    #[msg("Emergency refund not yet available")]
    EmergencyNotAvailable,
    #[msg("Match cannot be refunded in this state")]
    RefundNotAllowed,
    #[msg("Invalid account owner")]
    InvalidAccountOwner,
    #[msg("Invalid match account")]
    InvalidMatchAccount,
    #[msg("Invalid vault account")]
    InvalidVaultAccount,
    #[msg("Invalid treasury account")]
    InvalidTreasury,
    #[msg("Recipient mismatch")]
    RecipientMismatch,
    #[msg("Arithmetic overflow")]
    MathOverflow,
}

#[account]
pub struct Config {
    pub admin: Pubkey,
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub turn_seconds: i64,
    pub min_stake: u64,
    pub max_stake: u64,
    pub max_players_cap: u8,
    pub starting_dice: u8,
    pub emergency_timeout_seconds: i64,
    pub next_match_id: u64,
    pub bump: u8,
}

impl Config {
    pub const SIZE: usize = 32 + 32 + 2 + 8 + 8 + 8 + 1 + 1 + 8 + 8 + 1;
}

#[account]
pub struct Match {
    pub match_id: u64,
    pub host: Pubkey,
    pub stake: u64,
    pub max_players: u8,
    pub player_count: u8,
    pub payout_mode: u8,
    pub fee_bps: u16,
    pub turn_seconds: i64,
    pub starting_dice: u8,
    pub status: u8,
    pub created_at: i64,
    pub emergency_deadline: i64,
    pub vault_bump: u8,
    /// Fixed length-6 seat arrays (docs/ARCHITECTURE.md). Seats >= player_count stay default/inactive.
    pub players: [Pubkey; MAX_SEATS],
    pub active: [bool; MAX_SEATS],
    pub dice_count: [u8; MAX_SEATS],
    pub timeout_streaks: [u8; MAX_SEATS],
    pub elimination_order: [u8; MAX_SEATS],
    pub elimination_len: u8,
    pub final_ranking: [u8; MAX_SEATS],
    pub ranking_len: u8,
    pub winner_seat: u8,
    pub round: u64,
    pub starter_seat: u8,
    pub turn_seat: u8,
    pub turn_deadline: i64,
    pub standing_bid_qty: u8,
    pub standing_bid_face: u8,
    pub bid_seat: u8,
    pub bids_in_round: u64,
    pub commitments: [[u8; 32]; MAX_SEATS],
    pub vrf_pending: bool,
}

impl Match {
    pub const SIZE: usize = 8 // match_id
        + 32 // host
        + 8 // stake
        + 1 // max_players
        + 1 // player_count
        + 1 // payout_mode
        + 2 // fee_bps
        + 8 // turn_seconds
        + 1 // starting_dice
        + 1 // status
        + 8 // created_at
        + 8 // emergency_deadline
        + 1 // vault_bump
        + 32 * MAX_SEATS // players
        + MAX_SEATS // active
        + MAX_SEATS // dice_count
        + MAX_SEATS // timeout_streaks
        + MAX_SEATS // elimination_order
        + 1 // elimination_len
        + MAX_SEATS // final_ranking
        + 1 // ranking_len
        + 1 // winner_seat
        + 8 // round
        + 1 // starter_seat
        + 1 // turn_seat
        + 8 // turn_deadline
        + 1 // standing_bid_qty
        + 1 // standing_bid_face
        + 1 // bid_seat
        + 8 // bids_in_round
        + 32 * MAX_SEATS // commitments
        + 1; // vrf_pending
}

/// Per-match escrow PDA. Program-owned data account so settlement/refund idempotence is
/// tracked on-chain even if the base Match account is still owned by the Delegation Program.
/// Stakes are credited to this account with System Program transfers; payouts are direct
/// program-owned lamport debits leaving the rent-exempt minimum untouched.
///
/// The Vault also stores the player list, stake and emergency deadline so `emergency_refund`
/// works from base-layer vault state alone, without depending on delegated Match state.
#[account]
pub struct Vault {
    pub match_key: Pubkey,
    pub match_id: u64,
    pub stake: u64,
    pub emergency_deadline: i64,
    pub total_deposited: u64,
    pub total_paid_out: u64,
    pub player_count: u8,
    pub players: [Pubkey; MAX_SEATS],
    pub settled: bool,
    pub bump: u8,
}

impl Vault {
    pub const SIZE: usize = 32 // match_key
        + 8 // match_id
        + 8 // stake
        + 8 // emergency_deadline
        + 8 // total_deposited
        + 8 // total_paid_out
        + 1 // player_count
        + 32 * MAX_SEATS // players
        + 1 // settled
        + 1; // bump
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PayoutBreakdown {
    pub fee_lamports: u64,
    pub net_lamports: u64,
    pub payouts: [u64; MAX_SEATS],
}

// ---------------------------------------------------------------------------
// Events (public data only; hidden dice/salt never appear here)
// ---------------------------------------------------------------------------

#[event]
pub struct ConfigInitialized {
    pub admin: Pubkey,
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub turn_seconds: i64,
    pub min_stake: u64,
    pub max_stake: u64,
    pub max_players_cap: u8,
    pub starting_dice: u8,
    pub emergency_timeout_seconds: i64,
}

#[event]
pub struct ConfigUpdated {
    pub admin: Pubkey,
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub turn_seconds: i64,
    pub min_stake: u64,
    pub max_stake: u64,
    pub max_players_cap: u8,
    pub starting_dice: u8,
    pub emergency_timeout_seconds: i64,
}

#[event]
pub struct MatchCreated {
    pub match_id: u64,
    pub host: Pubkey,
    pub stake: u64,
    pub max_players: u8,
    pub payout_mode: u8,
    pub fee_bps: u16,
    pub emergency_deadline: i64,
}

#[event]
pub struct MatchJoined {
    pub match_id: u64,
    pub player: Pubkey,
    pub seat: u8,
    pub player_count: u8,
    pub status: u8,
}

#[event]
pub struct MatchCancelled {
    pub match_id: u64,
    pub player_count: u8,
    pub total_refunded: u64,
}

#[event]
pub struct EmergencyRefunded {
    pub match_id: u64,
    pub player_count: u8,
    pub total_refunded: u64,
    pub base_status_updated: bool,
}

#[event]
pub struct MatchSettled {
    pub match_id: u64,
    pub winner_seat: u8,
    pub fee_lamports: u64,
    pub net_lamports: u64,
    pub payouts: [u64; MAX_SEATS],
    pub base_status_updated: bool,
}

// ---------------------------------------------------------------------------
// Pure validation and payout math (unit-tested on host and mirrored with TS)
// ---------------------------------------------------------------------------

pub fn validate_config_values(
    fee_bps: u16,
    turn_seconds: i64,
    min_stake: u64,
    max_stake: u64,
    max_players_cap: u8,
    starting_dice: u8,
    emergency_timeout_seconds: i64,
) -> Result<()> {
    require!(fee_bps as u64 <= MAX_BPS, CuppedError::InvalidFeeBps);
    require!(turn_seconds >= 1 && turn_seconds <= 3600, CuppedError::InvalidConfig);
    require!(min_stake >= 1, CuppedError::InvalidStake);
    require!(max_stake >= min_stake, CuppedError::InvalidStake);
    require!(
        max_players_cap as usize >= MIN_PLAYERS && max_players_cap as usize <= MAX_SEATS,
        CuppedError::InvalidPlayerCount
    );
    require!(
        starting_dice >= 1 && starting_dice <= START_DICE_MAX,
        CuppedError::InvalidConfig
    );
    require!(emergency_timeout_seconds >= 0, CuppedError::InvalidConfig);
    Ok(())
}

/// Payout math mirrored by packages/rules/src/game.ts computePayout.
/// Fee = floor(pot * fee_bps / 10000); net = pot - fee.
/// Winner-takes-all: winner receives net.
/// Split 60/30/10 (4+ players): 60% / 30% / remainder to final_ranking[0..3].
pub fn compute_payouts(m: &Match, pot_lamports: u64) -> Result<PayoutBreakdown> {
    require!(pot_lamports > 0, CuppedError::InvalidPayout);
    require!(m.status == STATUS_FINISHED, CuppedError::MatchNotFinished);
    require!(m.fee_bps as u64 <= MAX_BPS, CuppedError::InvalidFeeBps);
    let player_count = m.player_count;
    require!(
        player_count as usize >= MIN_PLAYERS && player_count as usize <= MAX_SEATS,
        CuppedError::InvalidPlayerCount
    );
    require!(m.winner_seat < player_count, CuppedError::InvalidRanking);
    require!(m.ranking_len == player_count, CuppedError::InvalidRanking);
    let mut seen = [false; MAX_SEATS];
    for i in 0..player_count as usize {
        let seat = m.final_ranking[i] as usize;
        require!(seat < player_count as usize, CuppedError::InvalidRanking);
        require!(!seen[seat], CuppedError::InvalidRanking);
        seen[seat] = true;
    }
    require!(m.final_ranking[0] == m.winner_seat, CuppedError::InvalidRanking);

    let pot = pot_lamports as u128;
    let fee = (pot * m.fee_bps as u128 / MAX_BPS as u128) as u64;
    let net = pot_lamports.checked_sub(fee).ok_or(CuppedError::MathOverflow)?;
    let mut payouts = [0u64; MAX_SEATS];

    match m.payout_mode {
        PAYOUT_WINNER_TAKES_ALL => {
            payouts[m.winner_seat as usize] = net;
        }
        PAYOUT_SPLIT_60_30_10 => {
            require!(player_count as usize >= 4, CuppedError::InvalidPayoutMode);
            let first = (net as u128 * 6000u128 / 10_000u128) as u64;
            let second = (net as u128 * 3000u128 / 10_000u128) as u64;
            let third = net
                .checked_sub(first)
                .and_then(|v| v.checked_sub(second))
                .ok_or(CuppedError::MathOverflow)?;
            payouts[m.final_ranking[0] as usize] = first;
            payouts[m.final_ranking[1] as usize] = second;
            payouts[m.final_ranking[2] as usize] = third;
        }
        _ => return Err(error!(CuppedError::InvalidPayoutMode)),
    }

    let mut total: u128 = 0;
    for p in payouts.iter() {
        total += *p as u128;
    }
    require!(total == net as u128, CuppedError::InvalidPayout);
    Ok(PayoutBreakdown {
        fee_lamports: fee,
        net_lamports: net,
        payouts,
    })
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

fn parse_match_unchecked(match_info: &AccountInfo) -> Result<Match> {
    require!(
        *match_info.owner == crate::ID || *match_info.owner == DELEGATION_PROGRAM_ID,
        CuppedError::InvalidAccountOwner
    );
    let data = match_info.try_borrow_data()?;
    let mut slice: &[u8] = &data;
    let m = Match::try_deserialize(&mut slice)?;
    Ok(m)
}

/// Persist updated Match data only when the base account is program-owned. A delegated
/// account is read-only for this program; the Vault.settled flag still makes settlement/refund
/// idempotent in that case.
fn write_match_if_owned(match_info: &AccountInfo, m: &Match) -> Result<bool> {
    if *match_info.owner != crate::ID {
        return Ok(false);
    }
    let mut data = match_info.try_borrow_mut_data()?;
    let mut cursor: &mut [u8] = &mut data[..];
    m.try_serialize(&mut cursor)?;
    Ok(true)
}

fn verify_match_pda(match_info: &AccountInfo, m: &Match) -> Result<()> {
    let id_bytes = m.match_id.to_le_bytes();
    let (expected_match, _) =
        Pubkey::find_program_address(&[MATCH_SEED, id_bytes.as_ref()], &crate::ID);
    require_keys_eq!(match_info.key(), expected_match, CuppedError::InvalidMatchAccount);
    Ok(())
}

fn verify_vault_pda(vault_info: &AccountInfo, m: &Match, match_key: &Pubkey) -> Result<()> {
    let (expected_vault, expected_bump) =
        Pubkey::find_program_address(&[VAULT_SEED, match_key.as_ref()], &crate::ID);
    require_keys_eq!(vault_info.key(), expected_vault, CuppedError::InvalidVaultAccount);
    require!(m.vault_bump == expected_bump, CuppedError::InvalidVaultAccount);
    Ok(())
}

fn pay_from_vault(vault_info: &AccountInfo, recipient: &AccountInfo, amount: u64) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    require!(
        recipient.key() != vault_info.key(),
        CuppedError::RecipientMismatch
    );
    require!(recipient.is_writable, CuppedError::RecipientMismatch);
    let vault_lamports = vault_info.lamports();
    require!(vault_lamports >= amount, CuppedError::InsufficientVaultBalance);
    let new_vault_lamports = vault_lamports
        .checked_sub(amount)
        .ok_or(CuppedError::MathOverflow)?;
    let recipient_lamports = recipient
        .lamports()
        .checked_add(amount)
        .ok_or(CuppedError::MathOverflow)?;
    **vault_info.try_borrow_mut_lamports()? = new_vault_lamports;
    **recipient.try_borrow_mut_lamports()? = recipient_lamports;
    Ok(())
}

fn refund_players(
    vault_info: &AccountInfo,
    vault: &mut Vault,
    recipients: &[AccountInfo],
) -> Result<u64> {
    require!(!vault.settled, CuppedError::VaultAlreadySettled);
    let n = vault.player_count as usize;
    require!(
        n >= 1 && n <= MAX_SEATS,
        CuppedError::InvalidPlayerCount
    );
    require!(recipients.len() == n, CuppedError::RecipientMismatch);
    let stake = vault.stake;
    let expected_total = stake
        .checked_mul(n as u64)
        .ok_or(CuppedError::MathOverflow)?;
    require!(
        vault.total_deposited == expected_total,
        CuppedError::InvalidVaultAccount
    );
    require!(vault.total_paid_out == 0, CuppedError::VaultAlreadySettled);
    let players = vault.players;
    for seat in 0..n {
        let recipient = &recipients[seat];
        require_keys_eq!(
            recipient.key(),
            players[seat],
            CuppedError::RecipientMismatch
        );
        pay_from_vault(vault_info, recipient, stake)?;
    }
    vault.total_paid_out = expected_total;
    vault.settled = true;
    Ok(expected_total)
}

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

#[program]
pub mod cupped {
    use super::*;

    pub fn initialize_config(
        ctx: Context<InitializeConfig>,
        fee_bps: u16,
        turn_seconds: i64,
        min_stake: u64,
        max_stake: u64,
        max_players_cap: u8,
        starting_dice: u8,
        emergency_timeout_seconds: i64,
        treasury: Pubkey,
    ) -> Result<()> {
        validate_config_values(
            fee_bps,
            turn_seconds,
            min_stake,
            max_stake,
            max_players_cap,
            starting_dice,
            emergency_timeout_seconds,
        )?;
        require!(treasury != Pubkey::default(), CuppedError::InvalidTreasury);
        let config = &mut ctx.accounts.config;
        config.admin = ctx.accounts.admin.key();
        config.treasury = treasury;
        config.fee_bps = fee_bps;
        config.turn_seconds = turn_seconds;
        config.min_stake = min_stake;
        config.max_stake = max_stake;
        config.max_players_cap = max_players_cap;
        config.starting_dice = starting_dice;
        config.emergency_timeout_seconds = emergency_timeout_seconds;
        config.next_match_id = 0;
        config.bump = ctx.bumps.config;
        emit!(ConfigInitialized {
            admin: config.admin,
            treasury,
            fee_bps,
            turn_seconds,
            min_stake,
            max_stake,
            max_players_cap,
            starting_dice,
            emergency_timeout_seconds,
        });
        Ok(())
    }

    pub fn update_config(
        ctx: Context<UpdateConfig>,
        fee_bps: u16,
        turn_seconds: i64,
        min_stake: u64,
        max_stake: u64,
        max_players_cap: u8,
        starting_dice: u8,
        emergency_timeout_seconds: i64,
        treasury: Pubkey,
    ) -> Result<()> {
        validate_config_values(
            fee_bps,
            turn_seconds,
            min_stake,
            max_stake,
            max_players_cap,
            starting_dice,
            emergency_timeout_seconds,
        )?;
        require!(treasury != Pubkey::default(), CuppedError::InvalidTreasury);
        let config = &mut ctx.accounts.config;
        config.treasury = treasury;
        config.fee_bps = fee_bps;
        config.turn_seconds = turn_seconds;
        config.min_stake = min_stake;
        config.max_stake = max_stake;
        config.max_players_cap = max_players_cap;
        config.starting_dice = starting_dice;
        config.emergency_timeout_seconds = emergency_timeout_seconds;
        emit!(ConfigUpdated {
            admin: config.admin,
            treasury,
            fee_bps,
            turn_seconds,
            min_stake,
            max_stake,
            max_players_cap,
            starting_dice,
            emergency_timeout_seconds,
        });
        Ok(())
    }

    pub fn create_match(
        ctx: Context<CreateMatch>,
        stake: u64,
        max_players: u8,
        payout_mode: u8,
    ) -> Result<()> {
        let config = &ctx.accounts.config;
        let fee_bps = config.fee_bps;
        let turn_seconds = config.turn_seconds;
        let starting_dice = config.starting_dice;
        require!(
            stake >= config.min_stake && stake <= config.max_stake,
            CuppedError::InvalidStake
        );
        require!(
            max_players as usize >= MIN_PLAYERS
                && max_players <= config.max_players_cap
                && max_players as usize <= MAX_SEATS,
            CuppedError::InvalidPlayerCount
        );
        require!(
            payout_mode == PAYOUT_WINNER_TAKES_ALL || payout_mode == PAYOUT_SPLIT_60_30_10,
            CuppedError::InvalidPayoutMode
        );
        if payout_mode == PAYOUT_SPLIT_60_30_10 {
            require!(max_players as usize >= 4, CuppedError::InvalidPayoutMode);
        }

        let now = Clock::get()?.unix_timestamp;
        let emergency_deadline = now
            .checked_add(config.emergency_timeout_seconds)
            .ok_or(CuppedError::MathOverflow)?;
        let match_id = config.next_match_id;
        let next_id = match_id.checked_add(1).ok_or(CuppedError::MathOverflow)?;

        let host_key = ctx.accounts.host.key();
        let match_key = ctx.accounts.match_account.key();
        let stake_lamports = stake;

        // Seed the Match with fixed-size arrays. Host occupies seat 0.
        let m = &mut ctx.accounts.match_account;
        m.match_id = match_id;
        m.host = host_key;
        m.stake = stake;
        m.max_players = max_players;
        m.player_count = 1;
        m.payout_mode = payout_mode;
        m.fee_bps = fee_bps;
        m.turn_seconds = turn_seconds;
        m.starting_dice = starting_dice;
        m.status = STATUS_OPEN;
        m.created_at = now;
        m.emergency_deadline = emergency_deadline;
        m.vault_bump = ctx.bumps.vault;
        m.players = [Pubkey::default(); MAX_SEATS];
        m.players[0] = host_key;
        m.active = [false; MAX_SEATS];
        m.active[0] = true;
        m.dice_count = [0; MAX_SEATS];
        m.timeout_streaks = [0; MAX_SEATS];
        m.elimination_order = [0; MAX_SEATS];
        m.elimination_len = 0;
        m.final_ranking = [0; MAX_SEATS];
        m.ranking_len = 0;
        m.winner_seat = SEAT_NONE;
        m.round = 0;
        m.starter_seat = 0;
        m.turn_seat = 0;
        m.turn_deadline = 0;
        m.standing_bid_qty = 0;
        m.standing_bid_face = 0;
        m.bid_seat = SEAT_NONE;
        m.bids_in_round = 0;
        m.commitments = [[0u8; 32]; MAX_SEATS];
        m.vrf_pending = false;

        let vault = &mut ctx.accounts.vault;
        vault.match_key = match_key;
        vault.match_id = match_id;
        vault.stake = stake;
        vault.emergency_deadline = emergency_deadline;
        vault.total_deposited = stake;
        vault.total_paid_out = 0;
        vault.player_count = 1;
        vault.players = [Pubkey::default(); MAX_SEATS];
        vault.players[0] = host_key;
        vault.settled = false;
        vault.bump = ctx.bumps.vault;

        ctx.accounts.config.next_match_id = next_id;

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                SystemTransfer {
                    from: ctx.accounts.host.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                },
            ),
            stake_lamports,
        )?;

        emit!(MatchCreated {
            match_id,
            host: host_key,
            stake,
            max_players,
            payout_mode,
            fee_bps,
            emergency_deadline,
        });
        Ok(())
    }

    pub fn join_match(ctx: Context<JoinMatch>) -> Result<()> {
        let player_key = ctx.accounts.player.key();
        let match_key = ctx.accounts.match_account.key();
        require!(!ctx.accounts.vault.settled, CuppedError::VaultAlreadySettled);
        require_keys_eq!(
            ctx.accounts.vault.match_key,
            match_key,
            CuppedError::InvalidVaultAccount
        );

        let (expected_vault, that_bump) =
            Pubkey::find_program_address(&[VAULT_SEED, match_key.as_ref()], &crate::ID);
        require_keys_eq!(
            ctx.accounts.vault.key(),
            expected_vault,
            CuppedError::InvalidVaultAccount
        );
        require!(
            ctx.accounts.vault.bump == that_bump
                && ctx.accounts.vault.bump == ctx.accounts.match_account.vault_bump,
            CuppedError::InvalidVaultAccount
        );

        let m = &ctx.accounts.match_account;
        require!(m.status == STATUS_OPEN, CuppedError::MatchNotOpen);
        let n = m.player_count as usize;
        require!(
            ctx.accounts.vault.total_deposited == m.stake.saturating_mul(n as u64),
            CuppedError::InvalidVaultAccount
        );
        require!(
            ctx.accounts.vault.player_count as usize == n
                && ctx.accounts.vault.stake == m.stake
                && ctx.accounts.vault.match_id == m.match_id,
            CuppedError::InvalidVaultAccount
        );
        require!(n < m.max_players as usize, CuppedError::MatchFull);
        require!(n < MAX_SEATS, CuppedError::InvalidPlayerCount);
        for i in 0..n {
            require_keys_neq!(m.players[i], player_key, CuppedError::AlreadyJoined);
        }
        let stake = m.stake;
        let seat = n as u8;

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                SystemTransfer {
                    from: ctx.accounts.player.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                },
            ),
            stake,
        )?;

        let m = &mut ctx.accounts.match_account;
        m.players[n] = player_key;
        m.active[n] = true;
        m.player_count = m
            .player_count
            .checked_add(1)
            .ok_or(CuppedError::MathOverflow)?;
        if m.player_count == m.max_players {
            m.status = STATUS_FUNDED;
        }
        let new_count = m.player_count;
        let new_status = m.status;
        let match_id = m.match_id;

        let vault = &mut ctx.accounts.vault;
        vault.total_deposited = vault
            .total_deposited
            .checked_add(stake)
            .ok_or(CuppedError::MathOverflow)?;
        vault.players[n] = player_key;
        vault.player_count = vault
            .player_count
            .checked_add(1)
            .ok_or(CuppedError::MathOverflow)?;

        emit!(MatchJoined {
            match_id,
            player: player_key,
            seat,
            player_count: new_count,
            status: new_status,
        });
        Ok(())
    }

    /// Host cancels an Open match; every joined player gets their stake back.
    pub fn cancel_match<'info>(ctx: Context<'_, '_, '_, 'info, CancelMatch<'info>>) -> Result<()> {
        let match_key = ctx.accounts.match_account.key();
        let vault_info = ctx.accounts.vault.to_account_info();
        let (expected_vault, _) =
            Pubkey::find_program_address(&[VAULT_SEED, match_key.as_ref()], &crate::ID);
        require_keys_eq!(vault_info.key(), expected_vault, CuppedError::InvalidVaultAccount);
        require_keys_eq!(
            ctx.accounts.vault.match_key,
            match_key,
            CuppedError::InvalidVaultAccount
        );
        require!(
            ctx.accounts.vault.bump == ctx.accounts.match_account.vault_bump,
            CuppedError::InvalidVaultAccount
        );
        require_keys_eq!(
            ctx.accounts.match_account.host,
            ctx.accounts.host.key(),
            CuppedError::Unauthorized
        );
        require!(
            ctx.accounts.match_account.status == STATUS_OPEN,
            CuppedError::MatchNotOpen
        );

        let n = ctx.accounts.match_account.player_count as usize;
        require!(n >= 1 && n <= MAX_SEATS, CuppedError::InvalidPlayerCount);
        require!(
            ctx.remaining_accounts.len() == n.saturating_sub(1),
            CuppedError::RecipientMismatch
        );
        require_keys_eq!(
            ctx.accounts.match_account.players[0],
            ctx.accounts.host.key(),
            CuppedError::RecipientMismatch
        );
        let mut recipients: Vec<AccountInfo> = Vec::with_capacity(n);
        recipients.push(ctx.accounts.host.to_account_info());
        for a in ctx.remaining_accounts.iter() {
            recipients.push(a.clone());
        }
        let match_id = ctx.accounts.match_account.match_id;
        require!(
            ctx.accounts.vault.match_id == match_id,
            CuppedError::InvalidVaultAccount
        );
        let total_refunded = refund_players(
            &vault_info,
            &mut ctx.accounts.vault,
            &recipients,
        )?;
        ctx.accounts.match_account.status = STATUS_CANCELLED;
        emit!(MatchCancelled {
            match_id,
            player_count: n as u8,
            total_refunded,
        });
        Ok(())
    }

    /// Base-layer safety valve: after the vault's emergency deadline, refund every joined
    /// player's stake. Operates from base Vault state only (players, stake, deadline); never
    /// depends on delegated Match/Hand state. If the base Match is program-owned, its status
    /// is also updated to Cancelled. Vault.settled provides idempotence in all cases.
    pub fn emergency_refund<'info>(
        ctx: Context<'_, '_, '_, 'info, EmergencyRefund<'info>>,
    ) -> Result<()> {
        let match_key = ctx.accounts.match_account.key();
        let match_info = ctx.accounts.match_account.to_account_info();
        let vault_info = ctx.accounts.vault.to_account_info();
        require!(
            *match_info.owner == crate::ID || *match_info.owner == DELEGATION_PROGRAM_ID,
            CuppedError::InvalidAccountOwner
        );
        require_keys_eq!(
            ctx.accounts.vault.match_key,
            match_key,
            CuppedError::InvalidVaultAccount
        );
        let (expected_vault, expected_bump) =
            Pubkey::find_program_address(&[VAULT_SEED, match_key.as_ref()], &crate::ID);
        require_keys_eq!(
            vault_info.key(),
            expected_vault,
            CuppedError::InvalidVaultAccount
        );
        require!(
            ctx.accounts.vault.bump == expected_bump,
            CuppedError::InvalidVaultAccount
        );
        require!(
            !ctx.accounts.vault.settled,
            CuppedError::VaultAlreadySettled
        );
        let n = ctx.accounts.vault.player_count as usize;
        require!(
            n >= 1 && n <= MAX_SEATS,
            CuppedError::InvalidPlayerCount
        );
        require!(
            ctx.remaining_accounts.len() == n,
            CuppedError::RecipientMismatch
        );
        let now = Clock::get()?.unix_timestamp;
        require!(
            now >= ctx.accounts.vault.emergency_deadline,
            CuppedError::EmergencyNotAvailable
        );
        let recipients: Vec<AccountInfo> = ctx.remaining_accounts.iter().cloned().collect();
        let match_id = ctx.accounts.vault.match_id;
        let total_refunded = refund_players(
            &vault_info,
            &mut ctx.accounts.vault,
            &recipients,
        )?;

        // Best-effort base status update only when the base Match is program-owned.
        // While delegated (owner = Delegation Program), the base snapshot is left untouched
        // and Vault.settled remains the authoritative idempotence guard.
        let base_status_updated = if *match_info.owner == crate::ID {
            match parse_match_unchecked(&match_info) {
                Ok(mut m) => {
                    let pda_ok = verify_match_pda(&match_info, &m).is_ok();
                    if pda_ok
                        && m.status != STATUS_SETTLED
                        && m.status != STATUS_CANCELLED
                    {
                        m.status = STATUS_CANCELLED;
                        write_match_if_owned(&match_info, &m)?
                    } else {
                        false
                    }
                }
                Err(_) => false,
            }
        } else {
            false
        };
        emit!(EmergencyRefunded {
            match_id,
            player_count: n as u8,
            total_refunded,
            base_status_updated,
        });
        Ok(())
    }

    /// Pay out a Finished match from its Vault and mark it Settled (idempotent).
    /// In Phase 3 this is scheduled as the post-commit Magic Action on the single terminal
    /// Match commit-and-undelegate. A direct call is also safe: it only pays according to the
    /// committed Finished Match data, and Vault.settled blocks a second payout.
    pub fn settle_match(ctx: Context<SettleMatch>) -> Result<()> {
        let match_info = ctx.accounts.match_account.to_account_info();
        let vault_info = ctx.accounts.vault.to_account_info();
        let m = parse_match_unchecked(&match_info)?;
        verify_match_pda(&match_info, &m)?;
        verify_vault_pda(&vault_info, &m, &ctx.accounts.match_account.key())?;
        require!(!ctx.accounts.vault.settled, CuppedError::VaultAlreadySettled);
        require_keys_eq!(
            ctx.accounts.vault.match_key,
            ctx.accounts.match_account.key(),
            CuppedError::InvalidVaultAccount
        );
        require_keys_eq!(
            ctx.accounts.treasury.key(),
            ctx.accounts.config.treasury,
            CuppedError::InvalidTreasury
        );
        let n = m.player_count as usize;
        require!(
            n >= MIN_PLAYERS && n <= MAX_SEATS,
            CuppedError::InvalidPlayerCount
        );
        require!(
            ctx.accounts.vault.match_id == m.match_id
                && ctx.accounts.vault.stake == m.stake
                && ctx.accounts.vault.player_count as usize == n
                && ctx.accounts.vault.bump == m.vault_bump,
            CuppedError::InvalidVaultAccount
        );
        for seat in 0..n {
            require_keys_eq!(
                ctx.accounts.vault.players[seat],
                m.players[seat],
                CuppedError::InvalidVaultAccount
            );
        }
        let expected_pot = m
            .stake
            .checked_mul(n as u64)
            .ok_or(CuppedError::MathOverflow)?;
        require!(
            ctx.accounts.vault.total_deposited == expected_pot,
            CuppedError::InvalidVaultAccount
        );
        require!(
            ctx.accounts.vault.total_paid_out == 0,
            CuppedError::VaultAlreadySettled
        );
        let pot = ctx.accounts.vault.total_deposited;
        let breakdown = compute_payouts(&m, pot)?;
        let total_out = breakdown
            .fee_lamports
            .checked_add(breakdown.net_lamports)
            .ok_or(CuppedError::MathOverflow)?;
        require!(total_out == pot, CuppedError::InvalidPayout);

        if breakdown.fee_lamports > 0 {
            pay_from_vault(
                &vault_info,
                &ctx.accounts.treasury.to_account_info(),
                breakdown.fee_lamports,
            )?;
        }

        // Remaining accounts: payout recipients in ascending seat order for seats with nonzero payout.
        let mut idx = 0usize;
        for seat in 0..MAX_SEATS {
            let amount = breakdown.payouts[seat];
            if amount == 0 {
                continue;
            }
            require!(
                idx < ctx.remaining_accounts.len(),
                CuppedError::RecipientMismatch
            );
            let recipient = &ctx.remaining_accounts[idx];
            require_keys_eq!(recipient.key(), m.players[seat], CuppedError::RecipientMismatch);
            pay_from_vault(&vault_info, recipient, amount)?;
            idx += 1;
        }
        require!(
            idx == ctx.remaining_accounts.len(),
            CuppedError::RecipientMismatch
        );

        let vault = &mut ctx.accounts.vault;
        vault.total_paid_out = vault
            .total_paid_out
            .checked_add(pot)
            .ok_or(CuppedError::MathOverflow)?;
        vault.settled = true;

        let mut updated = m.clone();
        updated.status = STATUS_SETTLED;
        let base_status_updated = write_match_if_owned(&match_info, &updated)?;
        emit!(MatchSettled {
            match_id: m.match_id,
            winner_seat: m.winner_seat,
            fee_lamports: breakdown.fee_lamports,
            net_lamports: breakdown.net_lamports,
            payouts: breakdown.payouts,
            base_status_updated,
        });
        Ok(())
    }
    /// Test-only helper to place a base Match into Finished state for settlement tests.
    /// Compiled only with `--features test-harness`; never part of the production SBF build.
    #[cfg(feature = "test-harness")]
    pub fn test_finish_match(
        ctx: Context<TestFinishMatch>,
        winner_seat: u8,
        ranking: Vec<u8>,
    ) -> Result<()> {
        let m = &mut ctx.accounts.match_account;
        let n = m.player_count as usize;
        require!(
            n >= MIN_PLAYERS && n <= MAX_SEATS,
            CuppedError::InvalidPlayerCount
        );
        require!(ranking.len() == n, CuppedError::InvalidRanking);
        require!(winner_seat < m.player_count, CuppedError::InvalidRanking);
        require!(ranking[0] == winner_seat, CuppedError::InvalidRanking);
        let mut seen = [false; MAX_SEATS];
        for seat in ranking.iter() {
            require!((*seat as usize) < n, CuppedError::InvalidRanking);
            require!(!seen[*seat as usize], CuppedError::InvalidRanking);
            seen[*seat as usize] = true;
        }
        let mut final_ranking = [0u8; MAX_SEATS];
        for (i, seat) in ranking.iter().enumerate() {
            final_ranking[i] = *seat;
        }
        m.final_ranking = final_ranking;
        m.ranking_len = n as u8;
        m.winner_seat = winner_seat;
        m.status = STATUS_FINISHED;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Contexts
// ---------------------------------------------------------------------------

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        init,
        payer = admin,
        space = 8 + Config::SIZE,
        seeds = [CONFIG_SEED],
        bump
    )]
    pub config: Account<'info, Config>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct CreateMatch<'info> {
    #[account(mut)]
    pub host: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        init,
        payer = host,
        space = 8 + Match::SIZE,
        seeds = [MATCH_SEED, config.next_match_id.to_le_bytes().as_ref()],
        bump
    )]
    pub match_account: Account<'info, Match>,
    #[account(
        init,
        payer = host,
        space = 8 + Vault::SIZE,
        seeds = [VAULT_SEED, match_account.key().as_ref()],
        bump
    )]
    pub vault: Account<'info, Vault>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct JoinMatch<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut)]
    pub match_account: Account<'info, Match>,
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelMatch<'info> {
    #[account(mut)]
    pub host: Signer<'info>,
    #[account(mut)]
    pub match_account: Account<'info, Match>,
    #[account(mut)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct EmergencyRefund<'info> {
    /// CHECK: Match PDA base account; owner may be this program or the Delegation Program.
    /// Only updated to Cancelled when program-owned; refund math never reads Match data.
    #[account(mut)]
    pub match_account: UncheckedAccount<'info>,
    #[account(mut)]
    pub vault: Account<'info, Vault>,
}

#[cfg(feature = "test-harness")]
#[derive(Accounts)]
pub struct TestFinishMatch<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub match_account: Account<'info, Match>,
}

#[derive(Accounts)]
pub struct SettleMatch<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    /// CHECK: Match PDA; owner may be this program or the Delegation Program.
    #[account(mut)]
    pub match_account: UncheckedAccount<'info>,
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    /// CHECK: must equal config.treasury; receives the protocol fee.
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,
}

// ---------------------------------------------------------------------------
// Host unit tests (payout/fee invariants and failure cases)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn finished_match(
        player_count: u8,
        payout_mode: u8,
        fee_bps: u16,
        ranking: &[u8],
    ) -> Match {
        let mut m = Match {
            match_id: 0,
            host: Pubkey::default(),
            stake: 100,
            max_players: player_count,
            player_count,
            payout_mode,
            fee_bps,
            turn_seconds: 20,
            starting_dice: 5,
            status: STATUS_FINISHED,
            created_at: 0,
            emergency_deadline: 0,
            vault_bump: 0,
            players: [Pubkey::default(); MAX_SEATS],
            active: [false; MAX_SEATS],
            dice_count: [0; MAX_SEATS],
            timeout_streaks: [0; MAX_SEATS],
            elimination_order: [0; MAX_SEATS],
            elimination_len: 0,
            final_ranking: [0; MAX_SEATS],
            ranking_len: 0,
            winner_seat: SEAT_NONE,
            round: 0,
            starter_seat: 0,
            turn_seat: 0,
            turn_deadline: 0,
            standing_bid_qty: 0,
            standing_bid_face: 0,
            bid_seat: SEAT_NONE,
            bids_in_round: 0,
            commitments: [[0u8; 32]; MAX_SEATS],
            vrf_pending: false,
        };
        for (i, seat) in ranking.iter().enumerate() {
            m.final_ranking[i] = *seat;
        }
        m.ranking_len = ranking.len() as u8;
        m.winner_seat = ranking[0];
        m
    }

    #[test]
    fn winner_takes_all_fee_rounding() {
        let m = finished_match(2, PAYOUT_WINNER_TAKES_ALL, 250, &[0, 1]);
        let b = compute_payouts(&m, 1001).unwrap();
        assert_eq!(b.fee_lamports, 25);
        assert_eq!(b.net_lamports, 976);
        assert_eq!(b.payouts, [976, 0, 0, 0, 0, 0]);

        let b2 = compute_payouts(&m, 1000).unwrap();
        assert_eq!(b2.fee_lamports, 25);
        assert_eq!(b2.net_lamports, 975);
    }

    #[test]
    fn winner_takes_all_zero_fee_and_winner_other_seat() {
        let m = finished_match(2, PAYOUT_WINNER_TAKES_ALL, 0, &[1, 0]);
        let b = compute_payouts(&m, 12345).unwrap();
        assert_eq!(b.fee_lamports, 0);
        assert_eq!(b.payouts, [0, 12345, 0, 0, 0, 0]);
    }

    #[test]
    fn split_60_30_10_exact_and_odd_remainder() {
        let m = finished_match(4, PAYOUT_SPLIT_60_30_10, 1000, &[1, 2, 3, 0]);
        let b = compute_payouts(&m, 1000).unwrap();
        assert_eq!(b.fee_lamports, 100);
        assert_eq!(b.net_lamports, 900);
        assert_eq!(b.payouts, [0, 540, 270, 90, 0, 0]);

        // pot 1001, fee 1000 bps -> fee 100, net 901 -> 540 + 270 + remainder 91
        let odd = compute_payouts(&m, 1001).unwrap();
        assert_eq!(odd.fee_lamports, 100);
        assert_eq!(odd.net_lamports, 901);
        assert_eq!(odd.payouts, [0, 540, 270, 91, 0, 0]);

        // pot 1033, fee 1000 bps -> fee 103, net 930 -> 558/279/93
        let odd2 = compute_payouts(&m, 1033).unwrap();
        assert_eq!(odd2.fee_lamports, 103);
        assert_eq!(odd2.net_lamports, 930);
        assert_eq!(odd2.payouts, [0, 558, 279, 93, 0, 0]);
    }

    #[test]
    fn payouts_plus_fee_always_equal_pot() {
        for player_count in [2u8, 3, 4, 5, 6] {
            let mut ranking = Vec::new();
            for s in 0..player_count {
                ranking.push(s);
            }
            for fee_bps in [0u16, 1, 250, 333, 999, 1000, 10000] {
                let mut mode = PAYOUT_WINNER_TAKES_ALL;
                if player_count >= 4 {
                    ranking.rotate_left(1);
                    mode = PAYOUT_SPLIT_60_30_10;
                }
                let m = finished_match(player_count, mode, fee_bps, &ranking);
                for pot in [1u64, 2, 3, 7, 100, 1001, 123_456, 1_000_000_007] {
                    let b = compute_payouts(&m, pot).unwrap();
                    let sum: u128 = b.payouts.iter().map(|p| *p as u128).sum();
                    assert_eq!(sum, b.net_lamports as u128);
                    assert_eq!(b.fee_lamports + b.net_lamports, pot);
                }
            }
        }
    }

    #[test]
    fn settlement_failure_cases() {
        // zero pot
        let m = finished_match(2, PAYOUT_WINNER_TAKES_ALL, 250, &[0, 1]);
        assert!(compute_payouts(&m, 0).is_err());
        // not finished
        let mut not_finished = m.clone();
        not_finished.status = STATUS_IN_ROUND;
        assert!(compute_payouts(&not_finished, 1000).is_err());
        // invalid fee bps (> 10000)
        let mut bad_fee = m.clone();
        bad_fee.fee_bps = 10_001;
        assert!(compute_payouts(&bad_fee, 1000).is_err());
        // winner seat out of range
        let mut bad_winner = m.clone();
        bad_winner.winner_seat = 2;
        assert!(compute_payouts(&bad_winner, 1000).is_err());
        // ranking length mismatch
        let mut short_ranking = m.clone();
        short_ranking.ranking_len = 1;
        assert!(compute_payouts(&short_ranking, 1000).is_err());
        // duplicate ranking seat
        let mut duplicate = finished_match(3, PAYOUT_WINNER_TAKES_ALL, 250, &[0, 1, 1]);
        duplicate.ranking_len = 3;
        assert!(compute_payouts(&duplicate, 1000).is_err());
        // ranking[0] != winner
        let mut mismatch = finished_match(2, PAYOUT_WINNER_TAKES_ALL, 250, &[0, 1]);
        mismatch.winner_seat = 1;
        assert!(compute_payouts(&mismatch, 1000).is_err());
        // split mode with fewer than 4 players
        let small_split = finished_match(3, PAYOUT_SPLIT_60_30_10, 250, &[0, 1, 2]);
        assert!(compute_payouts(&small_split, 1000).is_err());
        // unknown payout mode
        let mut bad_mode = m.clone();
        bad_mode.payout_mode = 9;
        assert!(compute_payouts(&bad_mode, 1000).is_err());
    }

    #[test]
    fn config_validation_failure_cases() {
        assert!(validate_config_values(250, 20, 1_000, 10_000, 6, 5, 0).is_ok());
        assert!(validate_config_values(10_001, 20, 1_000, 10_000, 6, 5, 0).is_err());
        assert!(validate_config_values(250, 0, 1_000, 10_000, 6, 5, 0).is_err());
        assert!(validate_config_values(250, 20, 0, 10_000, 6, 5, 0).is_err());
        assert!(validate_config_values(250, 20, 10_000, 1_000, 6, 5, 0).is_err());
        assert!(validate_config_values(250, 20, 1_000, 10_000, 1, 5, 0).is_err());
        assert!(validate_config_values(250, 20, 1_000, 10_000, 7, 5, 0).is_err());
        assert!(validate_config_values(250, 20, 1_000, 10_000, 6, 0, 0).is_err());
        assert!(validate_config_values(250, 20, 1_000, 10_000, 6, 6, 0).is_err());
        assert!(validate_config_values(250, 20, 1_000, 10_000, 6, 5, -1).is_err());
    }

    #[test]
    fn account_sizes_are_serialized_borsh_sizes() {
        // Matches the fixed layout used by Anchor init space checks.
        assert_eq!(Config::SIZE, 109);
        assert_eq!(Match::SIZE, 527);
        assert_eq!(Vault::SIZE, 267);

        use anchor_lang::Discriminator;
        let config = Config {
            admin: Pubkey::new_unique(),
            treasury: Pubkey::new_unique(),
            fee_bps: 250,
            turn_seconds: 20,
            min_stake: 1,
            max_stake: 100,
            max_players_cap: 6,
            starting_dice: 5,
            emergency_timeout_seconds: 600,
            next_match_id: 7,
            bump: 255,
        };
        let config_bytes = config.try_to_vec().unwrap();
        assert_eq!(config_bytes.len(), Config::SIZE);
        assert_eq!(Config::DISCRIMINATOR.len() + Config::SIZE, 8 + Config::SIZE);

        let m = finished_match(4, PAYOUT_SPLIT_60_30_10, 250, &[2, 0, 3, 1]);
        let match_bytes = m.try_to_vec().unwrap();
        assert_eq!(match_bytes.len(), Match::SIZE);

        let vault = Vault {
            match_key: Pubkey::new_unique(),
            match_id: 12,
            stake: 100,
            emergency_deadline: 1_800_000_000,
            total_deposited: 400,
            total_paid_out: 0,
            player_count: 4,
            players: [Pubkey::default(); MAX_SEATS],
            settled: false,
            bump: 254,
        };
        let vault_bytes = vault.try_to_vec().unwrap();
        assert_eq!(vault_bytes.len(), Vault::SIZE);
    }
}
