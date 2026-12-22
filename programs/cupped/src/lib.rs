// Cupped program.
//
// Phase 2 scope: base-layer Config, create, join, cancel, Vault accounting, settlement,
// emergency refund. Phase 3 adds ER game logic (docs/ROADMAP.md Phase 3): Match and
// private Hand delegation to the TEE, VRF rolls, commitments, bids, challenges, timeouts,
// leave, scrub and terminal commit-and-undelegate with the settle_match Magic Action.
//
// Sources:
// - docs/SPEC.md, docs/ARCHITECTURE.md, docs/DECISIONS.md
// - MagicBlock Dev Skill v0.5.3 references/delegation.md (delegate/undelegate, ER-local
//   EphemeralPermission flow, TEE validator), references/vrf.md (scoped VRF identity,
//   create_request_randomness_ix_const, #[vrf] + #[vrf_callback], ephemeral queue),
//   references/magic-actions.md (#[action] handler, escrow signer check, commit-and-undelegate
//   with post-commit action), references/fees-and-commit-economics.md, references/security.md
// - ephemeral-rollups-sdk 0.18.2 sources (anchor-compat, access-control, vrf features)

use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, CreateAccount, Transfer as SystemTransfer};
use anchor_lang::{AccountDeserialize, AccountSerialize};
use anchor_spl::associated_token::{
    self, get_associated_token_address, AssociatedToken,
};
use anchor_spl::token::{
    self, CloseAccount, InitializeMint2, Mint, MintTo, Token, TokenAccount,
    Transfer as TokenTransfer,
};
use ephemeral_rollups_sdk::{
    access_control::{
        instructions::{CloseEphemeralPermissionCpi, CreateEphemeralPermissionCpi},
        structs::{
            EphemeralMembersArgs, EphemeralPermission, Member, PERMISSION_SEED,
            TX_BALANCES_FLAG, TX_LOGS_FLAG, TX_MESSAGE_FLAG,
        },
    },
    anchor::{action, commit, delegate, ephemeral, vrf, vrf_callback},
    consts::{EPHEMERAL_VAULT_ID, MAGIC_PROGRAM_ID, PERMISSION_PROGRAM_ID},
    cpi::DelegateConfig,
    ephem::{CallHandler, MagicIntentBundleBuilder},
    vrf::{
        self,
        consts::program_identity_pubkey,
        instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
        types::SerializableAccountMeta,
    },
    ActionArgs, ShortAccountMeta,
};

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
pub const HAND_SEED: &[u8] = b"hand";

// Phase 7 ownership layer seeds (Spike F standard: SPL Token 0 decimals, supply 1).
pub const PACK_CONFIG_SEED: &[u8] = b"pack_config";
pub const COLLECTION_SEED: &[u8] = b"collection";
pub const MINT_AUTHORITY_SEED: &[u8] = b"mint_authority";
pub const PACK_SEED: &[u8] = b"pack";
pub const PACK_GRANT_SEED: &[u8] = b"pack_grant";
pub const ITEM_MINT_SEED: &[u8] = b"item_mint";

// Phase 8 cosmetics: equipped cup/dice per wallet, verified on-chain against owned SPL items.
pub const PROFILE_SEED: &[u8] = b"profile";

// Phase 9 marketplace: peer-to-peer fixed-price escrow listings per unique item mint.
pub const LISTING_SEED: &[u8] = b"listing";

pub const PACK_SIZE: usize = rules::PACK_SIZE;
pub const PACK_STATUS_PENDING: u8 = 0;
pub const PACK_STATUS_DRAWN: u8 = 1;
pub const PACK_STATUS_CLAIMED: u8 = 2;

pub const PACK_SOURCE_MATCH: u8 = 0;
pub const PACK_SOURCE_PURCHASE: u8 = 1;

/// TEE validator pinned when delegating Match and Hands (docs/MAGICBLOCK_NOTES.md, Spike C).
pub const TEE_VALIDATOR: Pubkey =
    anchor_lang::pubkey!("MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo");

/// Pending ER VRF requests may be retried after this many seconds (e.g. dropped request).
pub const VRF_RETRY_SECONDS: i64 = 120;

/// One permission member per Hand (its owner); the Hand PDA is pre-funded with permission rent.
pub const MAX_PERMISSION_MEMBERS: usize = 1;

/// Escrow index used by `ActionArgs::new` (default) for post-commit Magic Actions.
pub const ACTION_ESCROW_INDEX: u8 = 255;

/// Scoped VRF requester identity PDA for this program (SDK 0.18+, references/vrf.md).
const PROGRAM_IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);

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
    // Phase 3 ER / hand errors
    #[msg("Match is not in a delegatable/ER status")]
    InvalidStatus,
    #[msg("Match is not delegated to the ER")]
    MatchNotDelegated,
    #[msg("A VRF roll request is already pending")]
    VrfPending,
    #[msg("No matching pending VRF request")]
    NoPendingVrf,
    #[msg("Invalid VRF callback")]
    InvalidVrfCallback,
    #[msg("Invalid Hand account")]
    InvalidHand,
    #[msg("Hand has not been scrubbed")]
    HandNotScrubbed,
    #[msg("Invalid ephemeral permission")]
    InvalidPermission,
    #[msg("Permission must be closed before finish")]
    PermissionNotClosed,
    #[msg("Invalid delegate account state")]
    InvalidDelegateState,
    // rules::RulesError mappings (packages/rules/src/errors.ts)
    #[msg("Rules: invalid config")]
    RulesInvalidConfig,
    #[msg("Rules: wilds are unsupported")]
    RulesUnsupportedWilds,
    #[msg("Rules: match is finished")]
    RulesMatchFinished,
    #[msg("Rules: match is not finished")]
    RulesMatchNotFinished,
    #[msg("Rules: round not started")]
    RulesRoundNotStarted,
    #[msg("Rules: round already started")]
    RulesRoundAlreadyStarted,
    #[msg("Rules: invalid seat")]
    RulesInvalidSeat,
    #[msg("Rules: seat is inactive")]
    RulesSeatInactive,
    #[msg("Rules: not your turn")]
    RulesNotYourTurn,
    #[msg("Rules: turn expired")]
    RulesTurnExpired,
    #[msg("Rules: bid out of bounds")]
    RulesBidOutOfBounds,
    #[msg("Rules: bid is not strictly higher")]
    RulesBidNotHigher,
    #[msg("Rules: challenge not allowed")]
    RulesChallengeNotAllowed,
    #[msg("Rules: cannot challenge own bid")]
    RulesCannotChallengeOwnBid,
    #[msg("Rules: invalid reveal")]
    RulesInvalidReveal,
    #[msg("Rules: timeout not due")]
    RulesTimeoutNotDue,
    #[msg("Rules: not in round")]
    RulesNotInRound,
    #[msg("Rules: invalid payout")]
    RulesInvalidPayout,
    // Phase 7 ownership / pack errors
    #[msg("Invalid pack type")]
    InvalidPackType,
    #[msg("Pack is not in the required state")]
    InvalidPackStatus,
    #[msg("Invalid pack configuration")]
    InvalidPackConfig,
    #[msg("Match vault is not settled")]
    PackNotSettled,
    #[msg("Mint or token account does not match the expected PDA")]
    InvalidAssetAccount,
    #[msg("Pack draw result is not available")]
    PackNotDrawn,
    // Phase 9 marketplace errors
    #[msg("Listing price is outside the allowed market bounds")]
    InvalidListingPrice,
    #[msg("Listing is not active")]
    ListingInactive,
    #[msg("Seller cannot buy their own listing")]
    SelfBuy,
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
    // Phase 3: public reveal log (written only at challenge time), VRF timing and Match bump.
    pub last_reveal_round: u64,
    pub last_bid_qty: u8,
    pub last_bid_face: u8,
    pub last_actual_count: u8,
    pub last_bidder_wins: bool,
    pub last_loser_seat: u8,
    pub revealed_dice: [[u8; START_DICE_MAX as usize]; MAX_SEATS],
    pub revealed_counts: [u8; MAX_SEATS],
    pub roll_requested_at: i64,
    pub vrf_nonce: u64,
    pub bump: u8,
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
        + 1 // vrf_pending
        + 8 // last_reveal_round
        + 1 // last_bid_qty
        + 1 // last_bid_face
        + 1 // last_actual_count
        + 1 // last_bidder_wins
        + 1 // last_loser_seat
        + 5 * MAX_SEATS // revealed_dice
        + MAX_SEATS // revealed_counts
        + 8 // roll_requested_at
        + 8 // vrf_nonce
        + 1; // bump
}

/// Private per-seat Hand, delegated to the TEE ER and protected by an owner-only
/// EphemeralPermission. Hidden dice/salt must never be committed while populated; they are
/// zeroed by `scrub_hand` inside the TEE before terminal undelegation.
#[account]
pub struct Hand {
    pub match_key: Pubkey,
    pub owner: Pubkey,
    pub seat: u8,
    pub round: u64,
    pub dice: [u8; START_DICE_MAX as usize],
    pub salt: [u8; rules::SALT_BYTES],
    pub bump: u8,
}

impl Hand {
    pub const SIZE: usize = 32 // match_key
        + 32 // owner
        + 1 // seat
        + 8 // round
        + 5 // dice
        + 16 // salt
        + 1; // bump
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
// Phase 7: ownership layer (packs + SPL Token collectibles, Spike F standard)
// ---------------------------------------------------------------------------

/// Public item spec stored in PackDraw. Name/palette/pattern derive from `seed` client-side.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct PackItemSpec {
    pub slot: u8,
    pub rarity: u8,
    pub seed: [u8; rules::SEED_BYTES],
}

/// Pack prices and the exact odds table used by `pack_vrf_callback` and shown by the UI.
/// One source of truth: the program draws with `pack_config.odds[pack_type]`.
#[account]
pub struct PackConfig {
    pub admin: Pubkey,
    pub prices: [u64; 3],
    pub odds: [[[u16; 4]; PACK_SIZE]; 3],
    pub bump: u8,
}

impl PackConfig {
    pub const SIZE: usize = 32 + 8 * 3 + (3 * PACK_SIZE * 4 * 2) + 1;
    pub const ODDS_OFFSET: usize = 32 + 8 * 3; // start of `odds` in the borsh body
}

/// Collection singleton: per-slot mint counters and the global pack id counter.
#[account]
pub struct Collection {
    pub admin: Pubkey,
    pub total_minted: u64,
    pub slot_minted: [u64; 2],
    pub next_pack_id: u64,
    pub bump: u8,
}

impl Collection {
    pub const SIZE: usize = 32 + 8 + 16 + 8 + 1;
}

/// One pack per owner. Created Pending (win grant or purchase), Drawn by the VRF callback
/// (public randomness + items), Claimed when the three item mints are created.
#[account]
pub struct PackDraw {
    pub pack_id: u64,
    pub owner: Pubkey,
    pub pack_type: u8,
    pub source: u8,
    pub status: u8,
    pub match_key: Pubkey,
    pub grant_seat: u8,
    pub vrf_nonce: u64,
    pub fulfilled_nonce: u64,
    pub randomness: [u8; 32],
    pub items: [PackItemSpec; PACK_SIZE],
    pub mints: [Pubkey; PACK_SIZE],
    pub created_at: i64,
    pub bump: u8,
}

impl PackDraw {
    pub const SIZE: usize = 8 + 32 + 1 + 1 + 1 + 32 + 1 + 8 + 8 + 32
        + (PACK_SIZE * (1 + 1 + rules::SEED_BYTES))
        + (PACK_SIZE * 32)
        + 8 + 1;
}

/// One win pack per settled match (idempotence guard for `grant_win_pack`).
#[account]
pub struct PackGrant {
    pub match_key: Pubkey,
    pub winner_seat: u8,
    pub owner: Pubkey,
    pub pack_id: u64,
    pub bump: u8,
}

impl PackGrant {
    pub const SIZE: usize = 32 + 1 + 32 + 8 + 1;
}

/// One equipped cosmetic item (cosmetic only: never read by match rules or odds).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct EquippedCosmetic {
    pub mint: Pubkey,
    pub rarity: u8,
    pub seed: [u8; rules::SEED_BYTES],
}

/// Per-wallet cosmetics profile. Equipped items are validated against the wallet's SPL token
/// account at `equip` time and stored publicly so opponents and spectators can render them.
#[account]
pub struct PlayerProfile {
    pub owner: Pubkey,
    pub equipped_cup: Option<EquippedCosmetic>,
    pub equipped_dice: Option<EquippedCosmetic>,
    pub bump: u8,
}

impl PlayerProfile {
    pub const SIZE: usize = 32 + (1 + 32 + 1 + rules::SEED_BYTES) * 2 + 1;
}

/// Fixed-price peer-to-peer marketplace listing (Phase 9).
/// Seeded by `[b"listing", mint]` because each Cupped item mint has supply 1.
/// Escrows the SPL token in `escrow_ata` (authority = `listing` PDA) until bought or cancelled.
#[account]
pub struct Listing {
    pub seller: Pubkey,
    pub mint: Pubkey,
    pub escrow_ata: Pubkey,
    pub pack_id: u64,
    pub item_index: u8,
    pub slot: u8,
    pub rarity: u8,
    pub seed: [u8; rules::SEED_BYTES],
    pub price: u64,
    pub active: bool,
    pub created_at: i64,
    pub bump: u8,
}

impl Listing {
    pub const SIZE: usize = 32 + 32 + 32 + 8 + 1 + 1 + 1 + rules::SEED_BYTES + 8 + 1 + 8 + 1;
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

// Phase 3 events. Hidden dice/salt never appear in any event before challenge; the reveal
// fields in ChallengeResolved are written only when a challenge resolves publicly.

#[event]
pub struct MatchStarted {
    pub match_id: u64,
    pub host: Pubkey,
    pub player_count: u8,
    pub starting_dice: u8,
}

#[event]
pub struct HandInitialized {
    pub match_id: u64,
    pub seat: u8,
    pub owner: Pubkey,
}

#[event]
pub struct HandDelegated {
    pub match_id: u64,
    pub seat: u8,
    pub owner: Pubkey,
}

#[event]
pub struct MatchDelegated {
    pub match_id: u64,
    pub host: Pubkey,
}

#[event]
pub struct HandPermissionInitialized {
    pub match_id: u64,
    pub seat: u8,
    pub owner: Pubkey,
}

#[event]
pub struct RollRequested {
    pub match_id: u64,
    pub round: u64,
    pub nonce: u64,
    pub requested_at: i64,
}

#[event]
pub struct RollFulfilled {
    pub match_id: u64,
    pub round: u64,
    pub nonce: u64,
}

#[event]
pub struct BidPlaced {
    pub match_id: u64,
    pub round: u64,
    pub seat: u8,
    pub quantity: u8,
    pub face: u8,
    pub next_turn_seat: u8,
    pub turn_deadline: i64,
}

#[event]
pub struct ChallengeResolved {
    pub match_id: u64,
    pub round: u64,
    pub challenger_seat: u8,
    pub bidder_seat: u8,
    pub bid_qty: u8,
    pub bid_face: u8,
    pub actual_count: u8,
    pub bidder_wins: bool,
    pub loser_seat: u8,
    pub loser_dice_remaining: u8,
    pub eliminated: bool,
    pub match_finished: bool,
    pub winner_seat: u8,
    pub revealed_dice: [[u8; START_DICE_MAX as usize]; MAX_SEATS],
    pub revealed_counts: [u8; MAX_SEATS],
}

#[event]
pub struct TimeoutClaimed {
    pub match_id: u64,
    pub round: u64,
    pub stalled_seat: u8,
    pub timeout_streak: u8,
    pub forfeited: bool,
    pub dice_remaining: u8,
    pub eliminated: bool,
    pub match_finished: bool,
    pub winner_seat: u8,
    pub next_round: u64,
}

#[event]
pub struct PlayerLeft {
    pub match_id: u64,
    pub seat: u8,
    pub match_finished: bool,
    pub winner_seat: u8,
}

#[event]
pub struct HandScrubbed {
    pub match_id: u64,
    pub seat: u8,
    pub permission_closed: bool,
}

#[event]
pub struct MatchFinishSubmitted {
    pub match_id: u64,
    pub winner_seat: u8,
    pub player_count: u8,
    pub hand_count: u8,
}

#[event]
pub struct PackConfigInitialized {
    pub admin: Pubkey,
    pub prices: [u64; 3],
}

#[event]
pub struct PackConfigUpdated {
    pub admin: Pubkey,
    pub prices: [u64; 3],
}

#[event]
pub struct PackPurchased {
    pub pack_id: u64,
    pub owner: Pubkey,
    pub pack_type: u8,
    pub price: u64,
}

#[event]
pub struct PackGranted {
    pub pack_id: u64,
    pub owner: Pubkey,
    pub pack_type: u8,
    pub match_key: Pubkey,
    pub winner_seat: u8,
}

#[event]
pub struct PackDrawRequested {
    pub pack_id: u64,
    pub nonce: u64,
}

#[event]
pub struct PackDrawn {
    pub pack_id: u64,
    pub owner: Pubkey,
    pub pack_type: u8,
    pub randomness: [u8; 32],
    pub items: [PackItemSpec; PACK_SIZE],
}

#[event]
pub struct PackClaimed {
    pub pack_id: u64,
    pub owner: Pubkey,
    pub mints: [Pubkey; PACK_SIZE],
}

#[event]
pub struct CosmeticEquipped {
    pub owner: Pubkey,
    pub slot: u8,
    pub mint: Pubkey,
    pub rarity: u8,
    pub seed: [u8; rules::SEED_BYTES],
}

#[event]
pub struct ItemListed {
    pub listing: Pubkey,
    pub seller: Pubkey,
    pub mint: Pubkey,
    pub pack_id: u64,
    pub item_index: u8,
    pub slot: u8,
    pub rarity: u8,
    pub seed: [u8; rules::SEED_BYTES],
    pub price: u64,
    pub created_at: i64,
}

#[event]
pub struct ListingCancelled {
    pub listing: Pubkey,
    pub seller: Pubkey,
    pub mint: Pubkey,
}

#[event]
pub struct ItemSold {
    pub listing: Pubkey,
    pub seller: Pubkey,
    pub buyer: Pubkey,
    pub mint: Pubkey,
    pub pack_id: u64,
    pub item_index: u8,
    pub slot: u8,
    pub rarity: u8,
    pub seed: [u8; rules::SEED_BYTES],
    pub price: u64,
    pub fee_lamports: u64,
    pub seller_lamports: u64,
    pub sold_at: i64,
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

fn parse_match_strict(match_info: &AccountInfo) -> Result<Match> {
    require!(
        *match_info.owner == crate::ID,
        CuppedError::InvalidAccountOwner
    );
    let data = match_info.try_borrow_data()?;
    let mut slice: &[u8] = &data;
    let m = Match::try_deserialize(&mut slice)?;
    Ok(m)
}

/// Persist Match data on the ER where it must be program-owned (fails if base snapshot).
fn write_match_required(match_info: &AccountInfo, m: &Match) -> Result<()> {
    require!(
        *match_info.owner == crate::ID,
        CuppedError::InvalidAccountOwner
    );
    let mut data = match_info.try_borrow_mut_data()?;
    let mut cursor: &mut [u8] = &mut data[..];
    m.try_serialize(&mut cursor)?;
    Ok(())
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
// Phase 3 rules bridge, Hand helpers and round derivation
// ---------------------------------------------------------------------------

fn map_rules_error(e: rules::RulesError) -> Error {
    match e.code {
        "INVALID_CONFIG" => error!(CuppedError::RulesInvalidConfig),
        "UNSUPPORTED_WILDS" => error!(CuppedError::RulesUnsupportedWilds),
        "MATCH_FINISHED" => error!(CuppedError::RulesMatchFinished),
        "MATCH_NOT_FINISHED" => error!(CuppedError::RulesMatchNotFinished),
        "ROUND_NOT_STARTED" => error!(CuppedError::RulesRoundNotStarted),
        "ROUND_ALREADY_STARTED" => error!(CuppedError::RulesRoundAlreadyStarted),
        "INVALID_SEAT" => error!(CuppedError::RulesInvalidSeat),
        "SEAT_INACTIVE" => error!(CuppedError::RulesSeatInactive),
        "NOT_YOUR_TURN" => error!(CuppedError::RulesNotYourTurn),
        "TURN_EXPIRED" => error!(CuppedError::RulesTurnExpired),
        "BID_OUT_OF_BOUNDS" => error!(CuppedError::RulesBidOutOfBounds),
        "BID_NOT_HIGHER" => error!(CuppedError::RulesBidNotHigher),
        "CHALLENGE_NOT_ALLOWED" => error!(CuppedError::RulesChallengeNotAllowed),
        "CANNOT_CHALLENGE_OWN_BID" => error!(CuppedError::RulesCannotChallengeOwnBid),
        "INVALID_REVEAL" => error!(CuppedError::RulesInvalidReveal),
        "TIMEOUT_NOT_DUE" => error!(CuppedError::RulesTimeoutNotDue),
        "NOT_IN_ROUND" => error!(CuppedError::RulesNotInRound),
        "INVALID_PAYOUT" => error!(CuppedError::RulesInvalidPayout),
        _ => error!(CuppedError::RulesInvalidConfig),
    }
}

fn rules_call<T>(res: rules::RulesResult<T>) -> Result<T> {
    res.map_err(map_rules_error)
}

fn phase_from_status(status: u8) -> Result<rules::Phase> {
    match status {
        STATUS_DELEGATED | STATUS_AWAITING_ROLL => Ok(rules::Phase::AwaitingRoll),
        STATUS_IN_ROUND => Ok(rules::Phase::InRound),
        STATUS_FINISHED => Ok(rules::Phase::Finished),
        _ => Err(error!(CuppedError::InvalidStatus)),
    }
}

/// Convert on-chain Match fields into the shared rules state machine input.
pub fn match_to_rules_state(m: &Match) -> Result<rules::GameState> {
    let phase = phase_from_status(m.status)?;
    let payout_mode = match m.payout_mode {
        PAYOUT_WINNER_TAKES_ALL => rules::PayoutMode::WinnerTakesAll,
        PAYOUT_SPLIT_60_30_10 => rules::PayoutMode::Split603010,
        _ => return Err(error!(CuppedError::InvalidPayoutMode)),
    };
    let mut elimination_order = Vec::new();
    let elim_len = (m.elimination_len as usize).min(MAX_SEATS);
    for i in 0..elim_len {
        elimination_order.push(m.elimination_order[i]);
    }
    let mut final_ranking = Vec::new();
    let rank_len = (m.ranking_len as usize).min(MAX_SEATS);
    for i in 0..rank_len {
        final_ranking.push(m.final_ranking[i]);
    }
    let bids_in_round = u32::try_from(m.bids_in_round)
        .map_err(|_| error!(CuppedError::MathOverflow))?;
    Ok(rules::GameState {
        config: rules::GameConfig {
            starting_dice: m.starting_dice,
            turn_seconds: m.turn_seconds,
            fee_bps: m.fee_bps,
            payout_mode,
            wilds_enabled: false,
        },
        seat_count: m.player_count,
        active: m.active,
        dice_count: m.dice_count,
        timeout_streaks: m.timeout_streaks,
        round: m.round,
        starter_seat: m.starter_seat,
        turn_seat: m.turn_seat,
        turn_deadline: m.turn_deadline,
        phase,
        standing_bid: if m.standing_bid_qty > 0 {
            Some(rules::Bid {
                quantity: m.standing_bid_qty,
                face: m.standing_bid_face,
            })
        } else {
            None
        },
        bid_seat: if m.bid_seat != SEAT_NONE {
            Some(m.bid_seat)
        } else {
            None
        },
        bids_in_round,
        elimination_order,
        winner_seat: if m.winner_seat != SEAT_NONE {
            Some(m.winner_seat)
        } else {
            None
        },
        final_ranking,
    })
}

/// Write a rules state machine output back onto Match fields.
pub fn apply_rules_state(m: &mut Match, s: &rules::GameState) {
    m.active = s.active;
    m.dice_count = s.dice_count;
    m.timeout_streaks = s.timeout_streaks;
    m.round = s.round;
    m.starter_seat = s.starter_seat;
    m.turn_seat = s.turn_seat;
    m.turn_deadline = s.turn_deadline;
    m.elimination_order = [0u8; MAX_SEATS];
    for (i, seat) in s.elimination_order.iter().take(MAX_SEATS).enumerate() {
        m.elimination_order[i] = *seat;
    }
    m.elimination_len = s.elimination_order.len().min(MAX_SEATS) as u8;
    m.final_ranking = [0u8; MAX_SEATS];
    for (i, seat) in s.final_ranking.iter().take(MAX_SEATS).enumerate() {
        m.final_ranking[i] = *seat;
    }
    m.ranking_len = s.final_ranking.len().min(MAX_SEATS) as u8;
    m.winner_seat = s.winner_seat.unwrap_or(SEAT_NONE);
    match s.standing_bid {
        Some(b) => {
            m.standing_bid_qty = b.quantity;
            m.standing_bid_face = b.face;
            m.bid_seat = s.bid_seat.unwrap_or(SEAT_NONE);
        }
        None => {
            m.standing_bid_qty = 0;
            m.standing_bid_face = 0;
            m.bid_seat = SEAT_NONE;
        }
    }
    m.bids_in_round = s.bids_in_round as u64;
    m.status = match s.phase {
        rules::Phase::AwaitingRoll => STATUS_AWAITING_ROLL,
        rules::Phase::InRound => STATUS_IN_ROUND,
        rules::Phase::Finished => STATUS_FINISHED,
    };
}

fn parse_hand(hand_info: &AccountInfo) -> Result<Hand> {
    require!(
        *hand_info.owner == crate::ID,
        CuppedError::InvalidAccountOwner
    );
    let data = hand_info.try_borrow_data()?;
    let mut slice: &[u8] = &data;
    let hand = Hand::try_deserialize(&mut slice)?;
    Ok(hand)
}

/// Parse a Hand during base-layer delegation setup, where the account may already be
/// owned by the Delegation Program right after `delegate_hand`.
fn parse_hand_any_owner(hand_info: &AccountInfo) -> Result<Hand> {
    require!(
        *hand_info.owner == crate::ID || *hand_info.owner == DELEGATION_PROGRAM_ID,
        CuppedError::InvalidAccountOwner
    );
    let data = hand_info.try_borrow_data()?;
    let mut slice: &[u8] = &data;
    let hand = Hand::try_deserialize(&mut slice)?;
    Ok(hand)
}

fn seat_of_player(m: &Match, key: &Pubkey) -> Option<u8> {
    for seat in 0..m.player_count as usize {
        if m.players[seat] == *key {
            return Some(seat as u8);
        }
    }
    None
}

fn is_participant(m: &Match, key: &Pubkey) -> bool {
    seat_of_player(m, key).is_some()
}

fn verify_hand_binding(
    hand: &Hand,
    match_key: &Pubkey,
    seat: u8,
    owner: &Pubkey,
) -> Result<()> {
    require_keys_eq!(hand.match_key, *match_key, CuppedError::InvalidHand);
    require!(hand.seat == seat, CuppedError::InvalidHand);
    require_keys_eq!(hand.owner, *owner, CuppedError::InvalidHand);
    Ok(())
}

/// Verify an ER-local EphemeralPermission for a Hand from its raw account bytes:
/// private, permissioned account = Hand, and the only member with any flags is the
/// owner with logs/message/balances read flags. An implicit zero-flag default member
/// (the owning program) may accompany the owner, matching the 101-byte funded size.
fn verify_private_hand_permission_bytes(
    data: &[u8],
    hand_key: &Pubkey,
    expected_owner: &Pubkey,
) -> Result<()> {
    let perm = EphemeralPermission::from_bytes(data)
        .map_err(|_| error!(CuppedError::InvalidPermission))?;
    require_keys_eq!(
        perm.permissioned_account,
        *hand_key,
        CuppedError::InvalidPermission
    );
    require!(perm.private, CuppedError::InvalidPermission);
    require!(
        perm.members.len() >= MAX_PERMISSION_MEMBERS
            && perm.members.len() <= MAX_PERMISSION_MEMBERS + 1,
        CuppedError::InvalidPermission
    );
    let required_flags = TX_LOGS_FLAG | TX_MESSAGE_FLAG | TX_BALANCES_FLAG;
    let mut owner_seen = false;
    for member in perm.members {
        if member.pubkey == *expected_owner {
            require!(!owner_seen, CuppedError::InvalidPermission);
            require!(
                (member.flags & required_flags) == required_flags,
                CuppedError::InvalidPermission
            );
            owner_seen = true;
        } else {
            // Only the implicit default member may exist, and it must have no extra flags.
            require!(member.flags == 0, CuppedError::InvalidPermission);
        }
    }
    require!(owner_seen, CuppedError::InvalidPermission);
    Ok(())
}

fn verify_private_hand_permission(
    permission_info: &AccountInfo,
    hand_key: &Pubkey,
    expected_owner: &Pubkey,
) -> Result<()> {
    require!(
        *permission_info.owner == PERMISSION_PROGRAM_ID && !permission_info.data_is_empty(),
        CuppedError::InvalidPermission
    );
    let data = permission_info.try_borrow_data()?;
    verify_private_hand_permission_bytes(&data, hand_key, expected_owner)
}

/// Reset a Funded Match into the initial playable AwaitingRoll state. Called by
/// `start_match` and by the local `test_set_round` fixture.
fn initialize_match_for_play(m: &mut Match) {
    let n = m.player_count as usize;
    for seat in 0..MAX_SEATS {
        if seat < n {
            m.active[seat] = true;
            m.dice_count[seat] = m.starting_dice;
        } else {
            m.active[seat] = false;
            m.dice_count[seat] = 0;
        }
        m.timeout_streaks[seat] = 0;
        m.commitments[seat] = [0u8; 32];
    }
    m.elimination_order = [0u8; MAX_SEATS];
    m.elimination_len = 0;
    m.final_ranking = [0u8; MAX_SEATS];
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
    m.vrf_pending = false;
    m.roll_requested_at = 0;
    m.status = STATUS_DELEGATED;
}

fn write_hand(hand_info: &AccountInfo, hand: &Hand) -> Result<()> {
    require!(
        *hand_info.owner == crate::ID,
        CuppedError::InvalidAccountOwner
    );
    let mut data = hand_info.try_borrow_mut_data()?;
    let mut cursor: &mut [u8] = &mut data[..];
    hand.try_serialize(&mut cursor)?;
    Ok(())
}

fn hand_pda_for(match_key: &Pubkey, seat: u8) -> Pubkey {
    Pubkey::find_program_address(
        &[HAND_SEED, match_key.as_ref(), &[seat]],
        &crate::ID,
    )
    .0
}

fn verify_hand_pda(hand_info: &AccountInfo, match_key: &Pubkey, seat: u8) -> Result<()> {
    require_keys_eq!(
        hand_info.key(),
        hand_pda_for(match_key, seat),
        CuppedError::InvalidHand
    );
    Ok(())
}

fn permission_pda_for(hand_key: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[PERMISSION_SEED, hand_key.as_ref()], &PERMISSION_PROGRAM_ID).0
}

fn verify_permission_pda(permission_info: &AccountInfo, hand_key: &Pubkey) -> Result<()> {
    require_keys_eq!(
        permission_info.key(),
        permission_pda_for(hand_key),
        CuppedError::InvalidPermission
    );
    Ok(())
}

fn permission_is_closed(permission_info: &AccountInfo) -> bool {
    // On the ER an open EphemeralPermission has lamports 0 but non-empty data owned by the
    // Permission Program (observed in Phase 0 Spike C), so lamports alone do not mean closed.
    *permission_info.owner != PERMISSION_PROGRAM_ID || permission_info.data_is_empty()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RoundHandPayload {
    pub dice: [u8; START_DICE_MAX as usize],
    pub salt: [u8; rules::SALT_BYTES],
    pub round: u64,
}

/// Shared by `vrf_roll_callback` and the local `test_set_round` harness fixture: derive the
/// next round state and per-seat hand payloads from VRF randomness. Dice/salt stay in memory
/// here and are only written to Hand accounts (never logged or emitted).
pub fn build_round_state(
    m: &Match,
    randomness: &[u8; 32],
    expected_round: u64,
    now_sec: i64,
) -> Result<(
    rules::GameState,
    [[u8; 32]; MAX_SEATS],
    [RoundHandPayload; MAX_SEATS],
)> {
    let state = match_to_rules_state(m)?;
    let next = rules_call(rules::start_round(&state, now_sec))?;
    require!(
        next.round == expected_round,
        CuppedError::InvalidVrfCallback
    );
    let mut commitments = [[0u8; 32]; MAX_SEATS];
    let empty = RoundHandPayload {
        dice: [0u8; START_DICE_MAX as usize],
        salt: [0u8; rules::SALT_BYTES],
        round: 0,
    };
    let mut payloads = [empty; MAX_SEATS];
    let n = m.player_count as usize;
    require!(n >= MIN_PLAYERS && n <= MAX_SEATS, CuppedError::InvalidPlayerCount);
    for seat in 0..n {
        if next.active[seat] {
            let derived = rules_call(rules::hand_from_randomness(
                randomness,
                next.round,
                seat as u8,
                next.dice_count[seat],
            ))?;
            let mut dice = [0u8; START_DICE_MAX as usize];
            for (i, d) in derived.dice.iter().enumerate() {
                dice[i] = *d;
            }
            commitments[seat] = derived.commitment;
            payloads[seat] = RoundHandPayload {
                dice,
                salt: derived.salt,
                round: next.round,
            };
        }
    }
    Ok((next, commitments, payloads))
}

// ---------------------------------------------------------------------------
// Shared settlement validation (direct settle_match and Magic Action handler)
// ---------------------------------------------------------------------------

fn validate_settlement(
    config: &Config,
    config_info: &AccountInfo,
    match_info: &AccountInfo,
    vault_info: &AccountInfo,
    vault: &Vault,
    treasury_info: &AccountInfo,
) -> Result<(Match, PayoutBreakdown)> {
    let (expected_config, _) = Pubkey::find_program_address(&[CONFIG_SEED], &crate::ID);
    require_keys_eq!(config_info.key(), expected_config, CuppedError::InvalidConfig);
    let m = parse_match_unchecked(match_info)?;
    verify_match_pda(match_info, &m)?;
    verify_vault_pda(vault_info, &m, &match_info.key())?;
    require!(!vault.settled, CuppedError::VaultAlreadySettled);
    require_keys_eq!(
        vault.match_key,
        match_info.key(),
        CuppedError::InvalidVaultAccount
    );
    require_keys_eq!(
        treasury_info.key(),
        config.treasury,
        CuppedError::InvalidTreasury
    );
    let n = m.player_count as usize;
    require!(
        n >= MIN_PLAYERS && n <= MAX_SEATS,
        CuppedError::InvalidPlayerCount
    );
    require!(
        vault.match_id == m.match_id
            && vault.stake == m.stake
            && vault.player_count as usize == n
            && vault.bump == m.vault_bump,
        CuppedError::InvalidVaultAccount
    );
    for seat in 0..n {
        require_keys_eq!(
            vault.players[seat],
            m.players[seat],
            CuppedError::InvalidVaultAccount
        );
    }
    let expected_pot = m
        .stake
        .checked_mul(n as u64)
        .ok_or(CuppedError::MathOverflow)?;
    require!(
        vault.total_deposited == expected_pot,
        CuppedError::InvalidVaultAccount
    );
    require!(
        vault.total_paid_out == 0,
        CuppedError::VaultAlreadySettled
    );
    let pot = vault.total_deposited;
    require!(
        config.fee_bps as u64 <= MAX_BPS,
        CuppedError::InvalidFeeBps
    );
    let breakdown = compute_payouts(&m, pot)?;
    let total_out = breakdown
        .fee_lamports
        .checked_add(breakdown.net_lamports)
        .ok_or(CuppedError::MathOverflow)?;
    require!(total_out == pot, CuppedError::InvalidPayout);
    Ok((m, breakdown))
}

fn finalize_settlement(
    match_info: &AccountInfo,
    vault: &mut Vault,
    m: &Match,
    _breakdown: &PayoutBreakdown,
    pot: u64,
) -> Result<bool> {
    vault.total_paid_out = vault
        .total_paid_out
        .checked_add(pot)
        .ok_or(CuppedError::MathOverflow)?;
    vault.settled = true;
    let mut updated = m.clone();
    updated.status = STATUS_SETTLED;
    write_match_if_owned(match_info, &updated)
}

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

#[ephemeral]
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
        m.last_reveal_round = 0;
        m.last_bid_qty = 0;
        m.last_bid_face = 0;
        m.last_actual_count = 0;
        m.last_bidder_wins = false;
        m.last_loser_seat = SEAT_NONE;
        m.revealed_dice = [[0u8; START_DICE_MAX as usize]; MAX_SEATS];
        m.revealed_counts = [0u8; MAX_SEATS];
        m.roll_requested_at = 0;
        m.vrf_nonce = 0;
        m.bump = ctx.bumps.match_account;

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
        let treasury_info = ctx.accounts.treasury.to_account_info();
        let config_info = ctx.accounts.config.to_account_info();
        let (m, breakdown) = validate_settlement(
            &ctx.accounts.config,
            &config_info,
            &match_info,
            &vault_info,
            &ctx.accounts.vault,
            &treasury_info,
        )?;
        let pot = ctx.accounts.vault.total_deposited;

        if breakdown.fee_lamports > 0 {
            pay_from_vault(&vault_info, &treasury_info, breakdown.fee_lamports)?;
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

        let base_status_updated =
            finalize_settlement(&match_info, &mut ctx.accounts.vault, &m, &breakdown, pot)?;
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

    // ------------------------------------------------------------------
    // Phase 3: base-layer setup / delegation
    // ------------------------------------------------------------------

    /// Create the per-seat Hand PDA on base, pre-funded with rent for its ER-local permission.
    pub fn init_hand(ctx: Context<InitHand>, seat: u8) -> Result<()> {
        let match_key = ctx.accounts.match_account.key();
        let m = &ctx.accounts.match_account;
        require!(m.status == STATUS_FUNDED, CuppedError::InvalidStatus);
        require_keys_eq!(
            ctx.accounts.payer.key(),
            m.host,
            CuppedError::Unauthorized
        );
        let n = m.player_count as usize;
        require!(
            n >= MIN_PLAYERS && n <= MAX_SEATS,
            CuppedError::InvalidPlayerCount
        );
        require!((seat as usize) < n, CuppedError::InvalidHand);
        let owner = m.players[seat as usize];

        let hand = &mut ctx.accounts.hand;
        hand.match_key = match_key;
        hand.owner = owner;
        hand.seat = seat;
        hand.round = 0;
        hand.dice = [0u8; START_DICE_MAX as usize];
        hand.salt = [0u8; rules::SALT_BYTES];
        hand.bump = ctx.bumps.hand;

        let permission_rent = ephemeral_rollups_sdk::ephemeral_accounts::rent(
            EphemeralPermission::size_of(MAX_PERMISSION_MEMBERS) as u32,
        );
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                SystemTransfer {
                    from: ctx.accounts.payer.to_account_info(),
                    to: ctx.accounts.hand.to_account_info(),
                },
            ),
            permission_rent,
        )?;

        emit!(HandInitialized {
            match_id: m.match_id,
            seat,
            owner,
        });
        Ok(())
    }

    /// Delegate a Hand PDA to the pinned TEE validator (idempotent if already delegated).
    pub fn delegate_hand(ctx: Context<DelegateHand>, seat: u8) -> Result<()> {
        let match_key = ctx.accounts.match_account.key();
        let m = &ctx.accounts.match_account;
        require!(m.status == STATUS_FUNDED, CuppedError::InvalidStatus);
        require_keys_eq!(
            ctx.accounts.host.key(),
            m.host,
            CuppedError::Unauthorized
        );
        require!((seat as usize) < m.player_count as usize, CuppedError::InvalidHand);
        let hand_info = ctx.accounts.hand.to_account_info();
        let hand = parse_hand_any_owner(&hand_info)?;
        verify_hand_binding(&hand, &match_key, seat, &m.players[seat as usize])?;
        let match_id = m.match_id;
        let owner = hand.owner;

        if *hand_info.owner != ephemeral_rollups_sdk::id() {
            ctx.accounts.delegate_hand(
                &ctx.accounts.host,
                &[HAND_SEED, match_key.as_ref(), &[seat]],
                DelegateConfig {
                    validator: Some(TEE_VALIDATOR),
                    ..Default::default()
                },
            )?;
        }
        emit!(HandDelegated {
            match_id,
            seat,
            owner,
        });
        Ok(())
    }

    /// Validate every seat's delegated Hand and move Match Funded -> Delegated (AwaitingRoll).
    pub fn start_match<'info>(
        ctx: Context<'_, '_, '_, 'info, StartMatch<'info>>,
    ) -> Result<()> {
        let match_key = ctx.accounts.match_account.key();
        let m = &mut ctx.accounts.match_account;
        require!(m.status == STATUS_FUNDED, CuppedError::InvalidStatus);
        require_keys_eq!(
            ctx.accounts.host.key(),
            m.host,
            CuppedError::Unauthorized
        );
        let n = m.player_count as usize;
        require!(
            n >= MIN_PLAYERS && n <= MAX_SEATS,
            CuppedError::InvalidPlayerCount
        );
        require!(
            ctx.remaining_accounts.len() == n,
            CuppedError::InvalidHand
        );
        for seat in 0..n {
            let hand_info = &ctx.remaining_accounts[seat];
            verify_hand_pda(hand_info, &match_key, seat as u8)?;
            require!(
                *hand_info.owner == DELEGATION_PROGRAM_ID,
                CuppedError::InvalidDelegateState
            );
            let hand = parse_hand_any_owner(hand_info)?;
            verify_hand_binding(&hand, &match_key, seat as u8, &m.players[seat])?;
            require!(
                hand.round == 0
                    && hand.dice == [0u8; START_DICE_MAX as usize]
                    && hand.salt == [0u8; rules::SALT_BYTES],
                CuppedError::InvalidDelegateState
            );
        }
        let match_id = m.match_id;
        let host = m.host;
        let player_count = m.player_count;
        let starting_dice = m.starting_dice;
        initialize_match_for_play(m);
        emit!(MatchStarted {
            match_id,
            host,
            player_count,
            starting_dice,
        });
        Ok(())
    }

    /// Delegate the Match PDA to the pinned TEE validator (idempotent if already delegated).
    pub fn delegate_match(ctx: Context<DelegateMatch>, match_id: u64) -> Result<()> {
        let match_info = ctx.accounts.match_account.to_account_info();
        let m = parse_match_unchecked(&match_info)?;
        verify_match_pda(&match_info, &m)?;
        require!(m.match_id == match_id, CuppedError::InvalidMatchAccount);
        require_keys_eq!(
            ctx.accounts.host.key(),
            m.host,
            CuppedError::Unauthorized
        );
        require!(
            m.status == STATUS_DELEGATED,
            CuppedError::InvalidStatus
        );
        if *match_info.owner != ephemeral_rollups_sdk::id() {
            ctx.accounts.delegate_match_account(
                &ctx.accounts.host,
                &[MATCH_SEED, &match_id.to_le_bytes()],
                DelegateConfig {
                    validator: Some(TEE_VALIDATOR),
                    ..Default::default()
                },
            )?;
        }
        emit!(MatchDelegated {
            match_id,
            host: m.host,
        });
        Ok(())
    }

    // ------------------------------------------------------------------
    // Phase 3: ER game logic (Private ER / TEE)
    // ------------------------------------------------------------------

    /// Create the ER-local private EphemeralPermission for a Hand, readable only by its owner.
    pub fn init_hand_permission(ctx: Context<HandPermissionContext>, seat: u8) -> Result<()> {
        let match_key = ctx.accounts.match_account.key();
        let m = &ctx.accounts.match_account;
        verify_match_pda(&ctx.accounts.match_account.to_account_info(), m)?;
        let owner_key = ctx.accounts.owner.key();
        let hand = &ctx.accounts.hand;
        require!(
            hand.owner == owner_key && m.players[seat as usize] == owner_key,
            CuppedError::Unauthorized
        );
        require!(hand.seat == seat, CuppedError::InvalidHand);
        let hand_key = ctx.accounts.hand.key();
        let permission_info = ctx.accounts.permission.to_account_info();

        if *permission_info.owner == PERMISSION_PROGRAM_ID && !permission_info.data_is_empty() {
            verify_private_hand_permission(&permission_info, &hand_key, &owner_key)?;
        } else {
            let seat_bytes = [seat];
            let signer_seeds: &[&[u8]] = &[
                HAND_SEED,
                match_key.as_ref(),
                &seat_bytes,
                &[hand.bump],
            ];
            CreateEphemeralPermissionCpi {
                payer: ctx.accounts.hand.to_account_info(),
                permissioned_account: ctx.accounts.hand.to_account_info(),
                permission: permission_info,
                vault: ctx.accounts.ephemeral_vault.to_account_info(),
                magic_program: ctx.accounts.magic_program.to_account_info(),
                permission_program: ctx.accounts.permission_program.to_account_info(),
                args: EphemeralMembersArgs {
                    is_private: true,
                    members: vec![Member {
                        flags: TX_LOGS_FLAG | TX_MESSAGE_FLAG | TX_BALANCES_FLAG,
                        pubkey: owner_key,
                    }],
                },
            }
            .invoke_signed(&[signer_seeds])?;
        }
        emit!(HandPermissionInitialized {
            match_id: m.match_id,
            seat,
            owner: owner_key,
        });
        Ok(())
    }

    /// Request a VRF roll for the next round from inside the ER. Verifies that every Hand is
    /// currently protected by an owner-only private permission before requesting randomness.
    pub fn request_roll<'info>(
        ctx: Context<'_, '_, '_, 'info, RequestRoll<'info>>,
    ) -> Result<()> {
        let match_info = ctx.accounts.match_account.to_account_info();
        let match_key = match_info.key();
        let now = Clock::get()?.unix_timestamp;
        let (match_id, requested_round, nonce) = {
            let m = &mut ctx.accounts.match_account;
            verify_match_pda(&match_info, m)?;
            require!(
                m.status == STATUS_DELEGATED || m.status == STATUS_AWAITING_ROLL,
                CuppedError::InvalidStatus
            );
            require!(
                is_participant(m, &ctx.accounts.payer.key()),
                CuppedError::Unauthorized
            );
            if m.vrf_pending {
                let retry_at = m
                    .roll_requested_at
                    .checked_add(VRF_RETRY_SECONDS)
                    .ok_or(CuppedError::MathOverflow)?;
                require!(now >= retry_at, CuppedError::VrfPending);
            }
            let n = m.player_count as usize;
            require!(
                ctx.remaining_accounts.len() == n * 2,
                CuppedError::InvalidHand
            );

            for seat in 0..n {
                let hand_info = &ctx.remaining_accounts[seat];
                let permission_info = &ctx.remaining_accounts[n + seat];
                verify_hand_pda(hand_info, &match_key, seat as u8)?;
                require!(hand_info.is_writable, CuppedError::InvalidHand);
                let hand = parse_hand(hand_info)?;
                verify_hand_binding(&hand, &match_key, seat as u8, &m.players[seat])?;
                verify_permission_pda(permission_info, &hand_info.key())?;
                verify_private_hand_permission(
                    permission_info,
                    &hand_info.key(),
                    &m.players[seat],
                )?;
            }

            let requested_round = m.round.checked_add(1).ok_or(CuppedError::MathOverflow)?;
            let nonce = m.vrf_nonce.checked_add(1).ok_or(CuppedError::MathOverflow)?;
            m.vrf_nonce = nonce;
            m.vrf_pending = true;
            m.roll_requested_at = now;
            (m.match_id, requested_round, nonce)
        };

        let n = ctx.accounts.match_account.player_count as usize;
        let round_le = requested_round.to_le_bytes();
        let nonce_le = nonce.to_le_bytes();
        let caller_seed = rules::sha256v(&[
            b"cupped-roll-v1",
            match_key.as_ref(),
            &round_le,
            &nonce_le,
        ]);
        let mut callback_args = Vec::with_capacity(16);
        callback_args.extend_from_slice(&round_le);
        callback_args.extend_from_slice(&nonce_le);

        let mut accounts_metas = Vec::with_capacity(n + 1);
        accounts_metas.push(SerializableAccountMeta {
            pubkey: match_key,
            is_signer: false,
            is_writable: true,
        });
        for seat in 0..n {
            accounts_metas.push(SerializableAccountMeta {
                pubkey: ctx.remaining_accounts[seat].key(),
                is_signer: false,
                is_writable: true,
            });
        }

        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: ctx.accounts.payer.key(),
                oracle_queue: ctx.accounts.oracle_queue.key(),
                callback_program_id: crate::ID,
                callback_discriminator: crate::instruction::VrfRollCallback::DISCRIMINATOR.to_vec(),
                caller_seed,
                accounts_metas: Some(accounts_metas),
                callback_args: Some(callback_args),
            },
            PROGRAM_IDENTITY,
        );
        ctx.accounts
            .invoke_signed_vrf(&ctx.accounts.payer.to_account_info(), &ix)?;
        emit!(RollRequested {
            match_id,
            round: requested_round,
            nonce,
            requested_at: now,
        });
        Ok(())
    }

    /// VRF callback: derive the round's hands from randomness, write private Hands and public
    /// commitments, and move the Match to InRound. Never logs dice/salt.
    pub fn vrf_roll_callback<'info>(
        ctx: Context<'_, '_, '_, 'info, VrfRollCallback<'info>>,
        randomness: [u8; 32],
        round: u64,
        nonce: u64,
    ) -> Result<()> {
        let match_info = ctx.accounts.match_account.to_account_info();
        let match_key = match_info.key();
        let m = parse_match_strict(&match_info)?;
        verify_match_pda(&match_info, &m)?;
        require!(
            m.vrf_pending && m.vrf_nonce == nonce,
            CuppedError::NoPendingVrf
        );
        require!(
            m.status == STATUS_DELEGATED || m.status == STATUS_AWAITING_ROLL,
            CuppedError::InvalidStatus
        );
        let expected_round = m
            .round
            .checked_add(1)
            .ok_or(CuppedError::MathOverflow)?;
        require!(round == expected_round, CuppedError::InvalidVrfCallback);
        let n = m.player_count as usize;
        require!(
            ctx.remaining_accounts.len() == n,
            CuppedError::InvalidHand
        );
        let now = Clock::get()?.unix_timestamp;
        let (next, commitments, payloads) =
            build_round_state(&m, &randomness, round, now)?;

        for seat in 0..n {
            let hand_info = &ctx.remaining_accounts[seat];
            verify_hand_pda(hand_info, &match_key, seat as u8)?;
            let mut hand = parse_hand(hand_info)?;
            verify_hand_binding(&hand, &match_key, seat as u8, &m.players[seat])?;
            hand.round = payloads[seat].round;
            hand.dice = payloads[seat].dice;
            hand.salt = payloads[seat].salt;
            write_hand(hand_info, &hand)?;
        }

        let mut updated = m.clone();
        apply_rules_state(&mut updated, &next);
        updated.commitments = commitments;
        updated.vrf_pending = false;
        updated.roll_requested_at = 0;
        write_match_required(&match_info, &updated)?;
        emit!(RollFulfilled {
            match_id: updated.match_id,
            round,
            nonce,
        });
        Ok(())
    }

    pub fn place_bid(ctx: Context<PlayerMatch>, quantity: u8, face: u8) -> Result<()> {
        let match_info = ctx.accounts.match_account.to_account_info();
        let m = &mut ctx.accounts.match_account;
        verify_match_pda(&match_info, m)?;
        let player_key = ctx.accounts.player.key();
        let seat = seat_of_player(m, &player_key)
            .ok_or_else(|| error!(CuppedError::RulesInvalidSeat))?;
        let state = match_to_rules_state(m)?;
        let now = Clock::get()?.unix_timestamp;
        let next = rules_call(rules::apply_bid(
            &state,
            seat as i64,
            rules::Bid { quantity, face },
            now,
        ))?;
        apply_rules_state(m, &next);
        emit!(BidPlaced {
            match_id: m.match_id,
            round: m.round,
            seat,
            quantity,
            face,
            next_turn_seat: m.turn_seat,
            turn_deadline: m.turn_deadline,
        });
        Ok(())
    }

    /// Challenge the standing bid: verify every Hand against its round commitment, resolve via
    /// the shared rules, publish the reveal in the public Match log and event, clear commitments.
    pub fn challenge<'info>(
        ctx: Context<'_, '_, '_, 'info, PlayerMatch<'info>>,
    ) -> Result<()> {
        let match_info = ctx.accounts.match_account.to_account_info();
        let match_key = match_info.key();
        let player_key = ctx.accounts.player.key();
        let m = &mut ctx.accounts.match_account;
        verify_match_pda(&match_info, m)?;
        let seat = seat_of_player(m, &player_key)
            .ok_or_else(|| error!(CuppedError::RulesInvalidSeat))?;
        let n = m.player_count as usize;
        require!(
            ctx.remaining_accounts.len() == n,
            CuppedError::InvalidHand
        );

        let mut revealed_hands: [Vec<u8>; MAX_SEATS] = core::array::from_fn(|_| Vec::new());
        let mut revealed_dice = [[0u8; START_DICE_MAX as usize]; MAX_SEATS];
        let mut revealed_counts = [0u8; MAX_SEATS];
        for s in 0..n {
            let hand_info = &ctx.remaining_accounts[s];
            verify_hand_pda(hand_info, &match_key, s as u8)?;
            let hand = parse_hand(hand_info)?;
            verify_hand_binding(&hand, &match_key, s as u8, &m.players[s])?;
            if m.active[s] {
                let dice_count = m.dice_count[s] as usize;
                require!(
                    dice_count >= 1 && dice_count <= START_DICE_MAX as usize,
                    CuppedError::InvalidHand
                );
                require!(hand.round == m.round, CuppedError::InvalidHand);
                for i in 0..START_DICE_MAX as usize {
                    if i < dice_count {
                        require!(
                            hand.dice[i] >= 1 && hand.dice[i] <= 6,
                            CuppedError::InvalidHand
                        );
                    } else {
                        require!(hand.dice[i] == 0, CuppedError::InvalidHand);
                    }
                }
                let computed = rules_call(rules::compute_hand_commitment(
                    &hand.dice[..dice_count],
                    m.round,
                    s as u8,
                    &hand.salt,
                ))?;
                require!(
                    computed == m.commitments[s],
                    CuppedError::InvalidHand
                );
                revealed_hands[s] = hand.dice[..dice_count].to_vec();
                revealed_dice[s] = hand.dice;
                for i in 0..dice_count {
                    let face = hand.dice[i] as usize;
                    revealed_counts[face - 1] = revealed_counts[face - 1]
                        .checked_add(1)
                        .ok_or(CuppedError::MathOverflow)?;
                }
            } else {
                require!(
                    hand.round == 0
                        && hand.dice == [0u8; START_DICE_MAX as usize]
                        && hand.salt == [0u8; rules::SALT_BYTES],
                    CuppedError::InvalidHand
                );
            }
        }

        let state = match_to_rules_state(m)?;
        let now = Clock::get()?.unix_timestamp;
        let (next, resolution) = rules_call(rules::apply_challenge(
            &state,
            seat as i64,
            &revealed_hands,
            now,
        ))?;
        let round_before = m.round;
        let bidder_seat = state.bid_seat.unwrap_or(SEAT_NONE);
        apply_rules_state(m, &next);
        m.last_reveal_round = round_before;
        m.last_bid_qty = resolution.standing_bid.quantity;
        m.last_bid_face = resolution.standing_bid.face;
        m.last_actual_count = resolution.actual_count;
        m.last_bidder_wins = resolution.bidder_wins;
        m.last_loser_seat = resolution.loser_seat;
        m.revealed_dice = revealed_dice;
        m.revealed_counts = revealed_counts;
        m.commitments = [[0u8; 32]; MAX_SEATS];
        m.vrf_pending = false;
        m.roll_requested_at = 0;

        emit!(ChallengeResolved {
            match_id: m.match_id,
            round: round_before,
            challenger_seat: seat,
            bidder_seat,
            bid_qty: resolution.standing_bid.quantity,
            bid_face: resolution.standing_bid.face,
            actual_count: resolution.actual_count,
            bidder_wins: resolution.bidder_wins,
            loser_seat: resolution.loser_seat,
            loser_dice_remaining: resolution.loser_dice_remaining,
            eliminated: resolution.eliminated,
            match_finished: resolution.match_finished,
            winner_seat: resolution.match_winner_seat.unwrap_or(SEAT_NONE),
            revealed_dice,
            revealed_counts,
        });
        Ok(())
    }

    /// Claim a turn timeout after the turn deadline; permissionless.
    pub fn claim_timeout(ctx: Context<ClaimTimeout>) -> Result<()> {
        let match_info = ctx.accounts.match_account.to_account_info();
        let m = &mut ctx.accounts.match_account;
        verify_match_pda(&match_info, m)?;
        let state = match_to_rules_state(m)?;
        let now = Clock::get()?.unix_timestamp;
        let (next, event) = rules_call(rules::apply_timeout(&state, now))?;
        let round_before = m.round;
        apply_rules_state(m, &next);
        m.commitments = [[0u8; 32]; MAX_SEATS];
        m.vrf_pending = false;
        m.roll_requested_at = 0;
        emit!(TimeoutClaimed {
            match_id: m.match_id,
            round: round_before,
            stalled_seat: event.stalled_seat,
            timeout_streak: event.timeout_streak,
            forfeited: event.forfeited,
            dice_remaining: event.dice_remaining,
            eliminated: event.eliminated,
            match_finished: event.match_finished,
            winner_seat: event.match_winner_seat.unwrap_or(SEAT_NONE),
            next_round: event.next_round.unwrap_or(0),
        });
        Ok(())
    }

    /// A seated player leaves/forfeits.
    pub fn leave_match(ctx: Context<PlayerMatch>) -> Result<()> {
        let match_info = ctx.accounts.match_account.to_account_info();
        let m = &mut ctx.accounts.match_account;
        verify_match_pda(&match_info, m)?;
        let player_key = ctx.accounts.player.key();
        let seat = seat_of_player(m, &player_key)
            .ok_or_else(|| error!(CuppedError::RulesInvalidSeat))?;
        let state = match_to_rules_state(m)?;
        let (next, event) = rules_call(rules::apply_leave(&state, seat as i64))?;
        apply_rules_state(m, &next);
        m.commitments = [[0u8; 32]; MAX_SEATS];
        m.vrf_pending = false;
        m.roll_requested_at = 0;
        emit!(PlayerLeft {
            match_id: m.match_id,
            seat: event.left_seat,
            match_finished: event.match_finished,
            winner_seat: event.match_winner_seat.unwrap_or(SEAT_NONE),
        });
        Ok(())
    }

    /// Scrub a Finished match's Hand inside the ER: zero dice/salt/round and close the ER-local
    /// permission. Must be called for every seat before `finish_match`.
    pub fn scrub_hand(ctx: Context<ScrubHand>, seat: u8) -> Result<()> {
        let match_key = ctx.accounts.match_account.key();
        let m = &ctx.accounts.match_account;
        verify_match_pda(&ctx.accounts.match_account.to_account_info(), m)?;
        require!(m.status == STATUS_FINISHED, CuppedError::InvalidStatus);
        require!(
            (seat as usize) < m.player_count as usize,
            CuppedError::InvalidHand
        );
        let match_id = m.match_id;
        let expected_owner = m.players[seat as usize];
        let hand = &mut ctx.accounts.hand;
        verify_hand_binding(hand, &match_key, seat, &expected_owner)?;
        hand.round = 0;
        hand.dice = [0u8; START_DICE_MAX as usize];
        hand.salt = [0u8; rules::SALT_BYTES];

        let permission_info = ctx.accounts.permission.to_account_info();
        let permission_open = !permission_is_closed(&permission_info);
        if permission_open {
            let seat_bytes = [seat];
            let signer_seeds: &[&[u8]] = &[
                HAND_SEED,
                match_key.as_ref(),
                &seat_bytes,
                &[hand.bump],
            ];
            CloseEphemeralPermissionCpi {
                payer: ctx.accounts.hand.to_account_info(),
                permissioned_account: ctx.accounts.hand.to_account_info(),
                permission: permission_info.clone(),
                vault: ctx.accounts.ephemeral_vault.to_account_info(),
                magic_program: ctx.accounts.magic_program.to_account_info(),
                permission_program: ctx.accounts.permission_program.to_account_info(),
                authority: ctx.accounts.hand.to_account_info(),
                authority_is_signer: false,
            }
            .invoke_signed(&[signer_seeds])?;
        }
        emit!(HandScrubbed {
            match_id,
            seat,
            permission_closed: permission_open || permission_is_closed(&permission_info),
        });
        Ok(())
    }

    /// Terminal single commit-and-undelegate of the Finished Match and all scrubbed Hands,
    /// with the post-commit `settle_match_action` Magic Action attached.
    pub fn finish_match<'info>(
        ctx: Context<'_, '_, '_, 'info, FinishMatch<'info>>,
    ) -> Result<()> {
        let match_key = ctx.accounts.match_account.key();
        let payer_key = ctx.accounts.payer.key();
        let m = &ctx.accounts.match_account;
        verify_match_pda(&ctx.accounts.match_account.to_account_info(), m)?;
        require!(m.status == STATUS_FINISHED, CuppedError::InvalidStatus);
        require!(is_participant(m, &payer_key), CuppedError::Unauthorized);
        let n = m.player_count as usize;
        require!(
            ctx.remaining_accounts.len() == n * 3,
            CuppedError::InvalidHand
        );
        for seat in 0..n {
            let hand_info = &ctx.remaining_accounts[seat];
            let permission_info = &ctx.remaining_accounts[n + seat];
            let wallet_info = &ctx.remaining_accounts[2 * n + seat];
            verify_hand_pda(hand_info, &match_key, seat as u8)?;
            let hand = parse_hand(hand_info)?;
            verify_hand_binding(&hand, &match_key, seat as u8, &m.players[seat])?;
            require!(
                hand.round == 0
                    && hand.dice == [0u8; START_DICE_MAX as usize]
                    && hand.salt == [0u8; rules::SALT_BYTES],
                CuppedError::HandNotScrubbed
            );
            verify_permission_pda(permission_info, &hand_info.key())?;
            require!(
                permission_is_closed(permission_info),
                CuppedError::PermissionNotClosed
            );
            require_keys_eq!(
                wallet_info.key(),
                m.players[seat],
                CuppedError::RecipientMismatch
            );
        }

        let config_key = ctx.accounts.config.key();
        let vault_key = Pubkey::find_program_address(
            &[VAULT_SEED, match_key.as_ref()],
            &crate::ID,
        )
        .0;
        let treasury_key = ctx.accounts.config.treasury;
        let instruction_data =
            anchor_lang::InstructionData::data(&crate::instruction::SettleMatchAction {});
        let mut action_accounts = Vec::with_capacity(4 + MAX_SEATS);
        action_accounts.push(ShortAccountMeta {
            pubkey: config_key.to_bytes().into(),
            is_writable: false,
        });
        action_accounts.push(ShortAccountMeta {
            pubkey: match_key.to_bytes().into(),
            is_writable: true,
        });
        action_accounts.push(ShortAccountMeta {
            pubkey: vault_key.to_bytes().into(),
            is_writable: true,
        });
        action_accounts.push(ShortAccountMeta {
            pubkey: treasury_key.to_bytes().into(),
            is_writable: true,
        });
        for seat in 0..MAX_SEATS {
            let (pubkey, is_writable) = if seat < n {
                (m.players[seat], true)
            } else {
                (config_key, false)
            };
            action_accounts.push(ShortAccountMeta {
                pubkey: pubkey.to_bytes().into(),
                is_writable,
            });
        }
        let action = CallHandler {
            destination_program: crate::ID,
            accounts: action_accounts,
            args: ActionArgs::new(instruction_data),
            escrow_authority: ctx.accounts.payer.to_account_info(),
            compute_units: 400_000,
        };

        let mut infos: Vec<AccountInfo> = Vec::with_capacity(n + 1);
        infos.push(ctx.accounts.match_account.to_account_info());
        for seat in 0..n {
            infos.push(ctx.remaining_accounts[seat].clone());
        }
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&infos)
        .add_post_commit_actions([action])
        .build_and_invoke()?;

        emit!(MatchFinishSubmitted {
            match_id: m.match_id,
            winner_seat: m.winner_seat,
            player_count: m.player_count,
            hand_count: n as u8,
        });
        Ok(())
    }

    /// Base-layer post-commit Magic Action handler: pays out the committed Finished Match once.
    pub fn settle_match_action(ctx: Context<SettleMatchAction>) -> Result<()> {
        let config_info = ctx.accounts.config.to_account_info();
        let match_info = ctx.accounts.match_account.to_account_info();
        let vault_info = ctx.accounts.vault.to_account_info();
        let treasury_info = ctx.accounts.treasury.to_account_info();
        let (m, breakdown) = validate_settlement(
            &ctx.accounts.config,
            &config_info,
            &match_info,
            &vault_info,
            &ctx.accounts.vault,
            &treasury_info,
        )?;
        let pot = ctx.accounts.vault.total_deposited;
        if breakdown.fee_lamports > 0 {
            pay_from_vault(&vault_info, &treasury_info, breakdown.fee_lamports)?;
        }
        let payout_infos = [
            ctx.accounts.payout_0.to_account_info(),
            ctx.accounts.payout_1.to_account_info(),
            ctx.accounts.payout_2.to_account_info(),
            ctx.accounts.payout_3.to_account_info(),
            ctx.accounts.payout_4.to_account_info(),
            ctx.accounts.payout_5.to_account_info(),
        ];
        for seat in 0..MAX_SEATS {
            let amount = breakdown.payouts[seat];
            if amount == 0 {
                continue;
            }
            require_keys_eq!(
                payout_infos[seat].key(),
                m.players[seat],
                CuppedError::RecipientMismatch
            );
            pay_from_vault(&vault_info, &payout_infos[seat], amount)?;
        }
        let base_status_updated =
            finalize_settlement(&match_info, &mut ctx.accounts.vault, &m, &breakdown, pot)?;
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

    // ------------------------------------------------------------------
    // Phase 7: packs and collectibles (ownership layer, base layer)
    // ------------------------------------------------------------------

    /// Admin creates the PackConfig singleton (prices + published odds tables) and the
    /// Collection singleton. Odds come from the same table the rules package tests.
    pub fn initialize_pack_config(ctx: Context<InitializePackConfig>, prices: [u64; 3]) -> Result<()> {
        for price in prices.iter() {
            require!(*price > 0, CuppedError::InvalidPackConfig);
        }
        let pack_config = &mut ctx.accounts.pack_config;
        pack_config.admin = ctx.accounts.admin.key();
        pack_config.prices = prices;
        pack_config.odds = rules::PACK_ODDS_BPS;
        pack_config.bump = ctx.bumps.pack_config;

        let collection = &mut ctx.accounts.collection;
        collection.admin = ctx.accounts.admin.key();
        collection.total_minted = 0;
        collection.slot_minted = [0, 0];
        collection.next_pack_id = 0;
        collection.bump = ctx.bumps.collection;

        emit!(PackConfigInitialized {
            admin: ctx.accounts.admin.key(),
            prices,
        });
        Ok(())
    }

    /// Admin updates prices and/or the odds tables. Every slot of every pack type must sum
    /// to 10000 bps. The program draws from this config, so the UI reads the same account.
    pub fn update_pack_config(
        ctx: Context<UpdatePackConfig>,
        prices: [u64; 3],
        odds: [[[u16; 4]; PACK_SIZE]; 3],
    ) -> Result<()> {
        for price in prices.iter() {
            require!(*price > 0, CuppedError::InvalidPackConfig);
        }
        for pack_type in 0..3usize {
            require!(
                rules::pack_odds_sum_to_denominator(&odds[pack_type]),
                CuppedError::InvalidPackConfig
            );
        }
        let pack_config = &mut ctx.accounts.pack_config;
        pack_config.prices = prices;
        pack_config.odds = odds;
        emit!(PackConfigUpdated {
            admin: pack_config.admin,
            prices,
        });
        Ok(())
    }

    /// Buy a pack with SOL (price goes to the treasury). Creates a Pending PackDraw.
    /// `pack_id` must equal the Collection's next id; the PDA seed is derived from it.
    pub fn buy_pack(ctx: Context<BuyPack>, pack_type: u8, pack_id: u64) -> Result<()> {
        require!((pack_type as usize) < 3, CuppedError::InvalidPackType);
        require!(
            pack_id == ctx.accounts.collection.next_pack_id,
            CuppedError::InvalidPackConfig
        );
        let price = ctx.accounts.pack_config.prices[pack_type as usize];
        require!(price > 0, CuppedError::InvalidPackConfig);
        require_keys_eq!(
            ctx.accounts.treasury.key(),
            ctx.accounts.config.treasury,
            CuppedError::InvalidTreasury
        );
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                SystemTransfer {
                    from: ctx.accounts.buyer.to_account_info(),
                    to: ctx.accounts.treasury.to_account_info(),
                },
            ),
            price,
        )?;
        let now = Clock::get()?.unix_timestamp;
        let buyer_key = ctx.accounts.buyer.key();
        let draw = &mut ctx.accounts.pack_draw;
        draw.pack_id = pack_id;
        draw.owner = buyer_key;
        draw.pack_type = pack_type;
        draw.source = PACK_SOURCE_PURCHASE;
        draw.status = PACK_STATUS_PENDING;
        draw.match_key = Pubkey::default();
        draw.grant_seat = SEAT_NONE;
        draw.vrf_nonce = 0;
        draw.fulfilled_nonce = 0;
        draw.randomness = [0u8; 32];
        draw.items = [PackItemSpec::default(); PACK_SIZE];
        draw.mints = [Pubkey::default(); PACK_SIZE];
        draw.created_at = now;
        draw.bump = ctx.bumps.pack_draw;
        ctx.accounts.collection.next_pack_id = pack_id
            .checked_add(1)
            .ok_or(CuppedError::MathOverflow)?;
        emit!(PackPurchased {
            pack_id,
            owner: buyer_key,
            pack_type,
            price,
        });
        Ok(())
    }

    /// Winner claims the pack dropped by a settled match (one per match). 2-3 player wins
    /// drop a Standard pack; 4+ player wins drop a Premium pack. Idempotent via the
    /// PackGrant PDA (`[pack_grant, match]`): a second call fails creating it.
    pub fn grant_win_pack(ctx: Context<GrantWinPack>, pack_id: u64) -> Result<()> {
        require!(
            ctx.accounts.vault.settled,
            CuppedError::PackNotSettled
        );
        let match_info = ctx.accounts.match_account.to_account_info();
        let m = parse_match_unchecked(&match_info)?;
        verify_match_pda(&match_info, &m)?;
        require!(
            m.status == STATUS_FINISHED || m.status == STATUS_SETTLED,
            CuppedError::MatchNotFinished
        );
        require_keys_eq!(
            ctx.accounts.vault.match_key,
            match_info.key(),
            CuppedError::InvalidVaultAccount
        );
        require!(
            m.winner_seat < m.player_count,
            CuppedError::InvalidRanking
        );
        let owner_key = ctx.accounts.owner.key();
        require_keys_eq!(
            m.players[m.winner_seat as usize],
            owner_key,
            CuppedError::Unauthorized
        );
        require!(
            pack_id == ctx.accounts.collection.next_pack_id,
            CuppedError::InvalidPackConfig
        );
        let pack_type = if m.player_count >= 4 {
            rules::PACK_TYPE_PREMIUM
        } else {
            rules::PACK_TYPE_STANDARD
        };
        let now = Clock::get()?.unix_timestamp;

        let grant = &mut ctx.accounts.pack_grant;
        grant.match_key = match_info.key();
        grant.winner_seat = m.winner_seat;
        grant.owner = owner_key;
        grant.pack_id = pack_id;
        grant.bump = ctx.bumps.pack_grant;

        let draw = &mut ctx.accounts.pack_draw;
        draw.pack_id = pack_id;
        draw.owner = owner_key;
        draw.pack_type = pack_type;
        draw.source = PACK_SOURCE_MATCH;
        draw.status = PACK_STATUS_PENDING;
        draw.match_key = match_info.key();
        draw.grant_seat = m.winner_seat;
        draw.vrf_nonce = 0;
        draw.fulfilled_nonce = 0;
        draw.randomness = [0u8; 32];
        draw.items = [PackItemSpec::default(); PACK_SIZE];
        draw.mints = [Pubkey::default(); PACK_SIZE];
        draw.created_at = now;
        draw.bump = ctx.bumps.pack_draw;

        ctx.accounts.collection.next_pack_id = pack_id
            .checked_add(1)
            .ok_or(CuppedError::MathOverflow)?;
        emit!(PackGranted {
            pack_id,
            owner: owner_key,
            pack_type,
            match_key: match_info.key(),
            winner_seat: m.winner_seat,
        });
        Ok(())
    }

    /// Base-layer VRF request for a Pending pack draw owned by the payer (DEFAULT_QUEUE).
    /// The callback receives `[pack_draw (writable), pack_config (readonly)]`.
    pub fn request_pack_draw(ctx: Context<RequestPackDraw>, pack_id: u64) -> Result<()> {
        let draw = &mut ctx.accounts.pack_draw;
        require!(
            draw.status == PACK_STATUS_PENDING,
            CuppedError::InvalidPackStatus
        );
        require_keys_eq!(
            draw.owner,
            ctx.accounts.payer.key(),
            CuppedError::Unauthorized
        );
        let nonce = draw
            .vrf_nonce
            .checked_add(1)
            .ok_or(CuppedError::MathOverflow)?;
        draw.vrf_nonce = nonce;

        let pack_id_le = pack_id.to_le_bytes();
        let nonce_le = nonce.to_le_bytes();
        let caller_seed = rules::sha256v(&[
            b"cupped-packdraw-v1",
            draw.key().as_ref(),
            &pack_id_le,
            &nonce_le,
        ]);
        let accounts_metas = vec![
            SerializableAccountMeta {
                pubkey: draw.key(),
                is_signer: false,
                is_writable: true,
            },
            SerializableAccountMeta {
                pubkey: ctx.accounts.pack_config.key(),
                is_signer: false,
                is_writable: false,
            },
        ];
        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: ctx.accounts.payer.key(),
                oracle_queue: ctx.accounts.oracle_queue.key(),
                callback_program_id: crate::ID,
                callback_discriminator: crate::instruction::PackVrfCallback::DISCRIMINATOR.to_vec(),
                caller_seed,
                accounts_metas: Some(accounts_metas),
                callback_args: Some(nonce_le.to_vec()),
            },
            PROGRAM_IDENTITY,
        );
        ctx.accounts
            .invoke_signed_vrf(&ctx.accounts.payer.to_account_info(), &ix)?;
        emit!(PackDrawRequested { pack_id, nonce });
        Ok(())
    }

    /// VRF callback: derive the three items from the randomness with the on-chain odds
    /// table, write them publicly and mark the draw Drawn. Never mints here.
    pub fn pack_vrf_callback(
        ctx: Context<PackVrfCallback>,
        randomness: [u8; 32],
        nonce: u64,
    ) -> Result<()> {
        let draw = &mut ctx.accounts.pack_draw;
        require!(
            draw.status == PACK_STATUS_PENDING,
            CuppedError::InvalidPackStatus
        );
        require!(draw.vrf_nonce == nonce, CuppedError::NoPendingVrf);
        require!(
            draw.fulfilled_nonce != nonce,
            CuppedError::InvalidVrfCallback
        );
        let pack_type = draw.pack_type;
        require!((pack_type as usize) < 3, CuppedError::InvalidPackType);
        let odds = ctx.accounts.pack_config.odds[pack_type as usize];
        let items = rules_call(rules::draw_pack_with_odds(pack_type, &randomness, &odds))?;
        let mut specs = [PackItemSpec::default(); PACK_SIZE];
        for i in 0..PACK_SIZE {
            specs[i] = PackItemSpec {
                slot: items[i].slot,
                rarity: items[i].rarity,
                seed: items[i].seed,
            };
        }
        draw.randomness = randomness;
        draw.items = specs;
        draw.fulfilled_nonce = nonce;
        draw.status = PACK_STATUS_DRAWN;
        emit!(PackDrawn {
            pack_id: draw.pack_id,
            owner: draw.owner,
            pack_type,
            randomness,
            items: specs,
        });
        Ok(())
    }

    /// Mint the three drawn items (SPL Token, 0 decimals, supply 1) to the owner's ATAs.
    /// Guarded by status: a second claim fails `InvalidPackStatus` and mints nothing.
    pub fn claim_pack(ctx: Context<ClaimPack>, pack_id: u64) -> Result<()> {
        let draw = &mut ctx.accounts.pack_draw;
        require!(
            draw.status == PACK_STATUS_DRAWN,
            CuppedError::InvalidPackStatus
        );
        let owner_key = ctx.accounts.owner.key();
        require_keys_eq!(draw.owner, owner_key, CuppedError::Unauthorized);

        let mint_auth_key = ctx.accounts.mint_authority.key();
        let mint_auth_bump = ctx.bumps.mint_authority;
        let draw_key = draw.key();
        let rent = Rent::get()?.minimum_balance(Mint::LEN);

        let mint_infos = [
            ctx.accounts.mint_0.to_account_info(),
            ctx.accounts.mint_1.to_account_info(),
            ctx.accounts.mint_2.to_account_info(),
        ];
        let ata_infos = [
            ctx.accounts.ata_0.to_account_info(),
            ctx.accounts.ata_1.to_account_info(),
            ctx.accounts.ata_2.to_account_info(),
        ];

        // Mark claimed before CPIs; the transaction is atomic so failure reverts this too.
        draw.status = PACK_STATUS_CLAIMED;

        let items = draw.items;
        for i in 0..PACK_SIZE {
            let index_seed = [i as u8];
            let seeds: [&[u8]; 3] = [ITEM_MINT_SEED, draw_key.as_ref(), &index_seed];
            let (expected_mint, mint_bump) = Pubkey::find_program_address(&seeds, &crate::ID);
            require_keys_eq!(
                mint_infos[i].key(),
                expected_mint,
                CuppedError::InvalidAssetAccount
            );
            let expected_ata = get_associated_token_address(&owner_key, &expected_mint);
            require_keys_eq!(
                ata_infos[i].key(),
                expected_ata,
                CuppedError::InvalidAssetAccount
            );

            let mint_seeds: [&[u8]; 4] = [
                ITEM_MINT_SEED,
                draw_key.as_ref(),
                &index_seed,
                &[mint_bump],
            ];
            system_program::create_account(
                CpiContext::new_with_signer(
                    ctx.accounts.system_program.to_account_info(),
                    CreateAccount {
                        from: ctx.accounts.owner.to_account_info(),
                        to: mint_infos[i].clone(),
                    },
                    &[&mint_seeds],
                ),
                rent,
                Mint::LEN as u64,
                &token::ID,
            )?;

            token::initialize_mint2(
                CpiContext::new(
                    ctx.accounts.token_program.to_account_info(),
                    InitializeMint2 {
                        mint: mint_infos[i].clone(),
                    },
                ),
                0,
                &mint_auth_key,
                None,
            )?;

            associated_token::create_idempotent(CpiContext::new(
                ctx.accounts.associated_token_program.to_account_info(),
                associated_token::Create {
                    payer: ctx.accounts.owner.to_account_info(),
                    associated_token: ata_infos[i].clone(),
                    authority: ctx.accounts.owner.to_account_info(),
                    mint: mint_infos[i].clone(),
                    system_program: ctx.accounts.system_program.to_account_info(),
                    token_program: ctx.accounts.token_program.to_account_info(),
                },
            ))?;

            let auth_seeds: [&[u8]; 2] = [MINT_AUTHORITY_SEED, &[mint_auth_bump]];
            token::mint_to(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    MintTo {
                        mint: mint_infos[i].clone(),
                        to: ata_infos[i].clone(),
                        authority: ctx.accounts.mint_authority.to_account_info(),
                    },
                    &[&auth_seeds],
                ),
                1,
            )?;

            let slot = items[i].slot as usize;
            if slot < 2 {
                ctx.accounts.collection.slot_minted[slot] = ctx.accounts.collection.slot_minted[slot]
                    .checked_add(1)
                    .ok_or(CuppedError::MathOverflow)?;
            }
        }

        draw.mints = [
            mint_infos[0].key(),
            mint_infos[1].key(),
            mint_infos[2].key(),
        ];
        ctx.accounts.collection.total_minted = ctx
            .accounts
            .collection
            .total_minted
            .checked_add(PACK_SIZE as u64)
            .ok_or(CuppedError::MathOverflow)?;
        emit!(PackClaimed {
            pack_id,
            owner: owner_key,
            mints: draw.mints,
        });
        Ok(())
    }

    /// Equip one claimed item (cup or dice set) held in the signer's wallet.
    /// Ownership is verified on-chain: PackDraw must be Claimed, the mint must match
    /// `PackDraw.mints[item_index]`, and the signer's canonical ATA must belong to the signer
    /// and hold >= 1 unit (works for both pack openers and secondary-market buyers, while
    /// blocking listed items whose token sits in escrow). Cosmetic only — never affects match
    /// rules or odds.
    pub fn equip(ctx: Context<Equip>, pack_id: u64, item_index: u8) -> Result<()> {
        let _ = pack_id;
        let owner_key = ctx.accounts.owner.key();
        let draw = &ctx.accounts.pack_draw;
        require!(
            draw.status == PACK_STATUS_CLAIMED,
            CuppedError::InvalidPackStatus
        );
        require!(
            (item_index as usize) < PACK_SIZE,
            CuppedError::InvalidAssetAccount
        );
        let spec = draw.items[item_index as usize];
        let mint_key = draw.mints[item_index as usize];
        require_keys_eq!(
            mint_key,
            ctx.accounts.mint.key(),
            CuppedError::InvalidAssetAccount
        );
        require_keys_eq!(
            ctx.accounts.owner_ata.owner,
            owner_key,
            CuppedError::Unauthorized
        );
        let expected_ata = get_associated_token_address(&owner_key, &mint_key);
        require_keys_eq!(
            ctx.accounts.owner_ata.key(),
            expected_ata,
            CuppedError::InvalidAssetAccount
        );
        require_keys_eq!(
            ctx.accounts.owner_ata.mint,
            mint_key,
            CuppedError::InvalidAssetAccount
        );
        require!(
            ctx.accounts.owner_ata.amount >= 1,
            CuppedError::InvalidAssetAccount
        );
        let slot = spec.slot;
        require!((slot as usize) < 2, CuppedError::InvalidAssetAccount);

        let item = EquippedCosmetic {
            mint: mint_key,
            rarity: spec.rarity,
            seed: spec.seed,
        };
        let profile = &mut ctx.accounts.profile;
        profile.owner = owner_key;
        profile.bump = ctx.bumps.profile;
        if slot == 0 {
            profile.equipped_cup = Some(item);
        } else {
            profile.equipped_dice = Some(item);
        }
        emit!(CosmeticEquipped {
            owner: owner_key,
            slot,
            mint: mint_key,
            rarity: item.rarity,
            seed: item.seed,
        });
        Ok(())
    }

    /// List an owned Cupped item on the peer-to-peer marketplace at a fixed SOL price.
    /// Transfers the supply-1 token into a listing-owned escrow ATA.
    /// Price bounds are enforced from `Config` (`min_stake <= price <= max_stake`).
    pub fn list_item(
        ctx: Context<ListItem>,
        pack_id: u64,
        item_index: u8,
        price: u64,
    ) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(
            price >= config.min_stake && price <= config.max_stake,
            CuppedError::InvalidListingPrice
        );
        let draw = &ctx.accounts.pack_draw;
        require!(
            draw.status == PACK_STATUS_CLAIMED,
            CuppedError::InvalidPackStatus
        );
        require!(
            (item_index as usize) < PACK_SIZE,
            CuppedError::InvalidAssetAccount
        );
        let spec = draw.items[item_index as usize];
        require!((spec.slot as usize) < 2, CuppedError::InvalidAssetAccount);
        let mint_key = draw.mints[item_index as usize];
        require_keys_eq!(
            mint_key,
            ctx.accounts.mint.key(),
            CuppedError::InvalidAssetAccount
        );

        let seller_key = ctx.accounts.seller.key();
        require_keys_eq!(
            ctx.accounts.seller_ata.owner,
            seller_key,
            CuppedError::Unauthorized
        );
        require_keys_eq!(
            ctx.accounts.seller_ata.key(),
            get_associated_token_address(&seller_key, &mint_key),
            CuppedError::InvalidAssetAccount
        );
        require_keys_eq!(
            ctx.accounts.seller_ata.mint,
            mint_key,
            CuppedError::InvalidAssetAccount
        );
        require!(
            ctx.accounts.seller_ata.amount >= 1,
            CuppedError::InvalidAssetAccount
        );

        let listing_key = ctx.accounts.listing.key();
        let expected_escrow = get_associated_token_address(&listing_key, &mint_key);
        require_keys_eq!(
            ctx.accounts.escrow_ata.key(),
            expected_escrow,
            CuppedError::InvalidAssetAccount
        );

        let now = Clock::get()?.unix_timestamp;
        let listing = &mut ctx.accounts.listing;
        listing.seller = seller_key;
        listing.mint = mint_key;
        listing.escrow_ata = expected_escrow;
        listing.pack_id = pack_id;
        listing.item_index = item_index;
        listing.slot = spec.slot;
        listing.rarity = spec.rarity;
        listing.seed = spec.seed;
        listing.price = price;
        listing.active = true;
        listing.created_at = now;
        listing.bump = ctx.bumps.listing;

        associated_token::create_idempotent(CpiContext::new(
            ctx.accounts.associated_token_program.to_account_info(),
            associated_token::Create {
                payer: ctx.accounts.seller.to_account_info(),
                associated_token: ctx.accounts.escrow_ata.to_account_info(),
                authority: ctx.accounts.listing.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                system_program: ctx.accounts.system_program.to_account_info(),
                token_program: ctx.accounts.token_program.to_account_info(),
            },
        ))?;

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TokenTransfer {
                    from: ctx.accounts.seller_ata.to_account_info(),
                    to: ctx.accounts.escrow_ata.to_account_info(),
                    authority: ctx.accounts.seller.to_account_info(),
                },
            ),
            1,
        )?;

        emit!(ItemListed {
            listing: listing_key,
            seller: seller_key,
            mint: mint_key,
            pack_id,
            item_index,
            slot: spec.slot,
            rarity: spec.rarity,
            seed: spec.seed,
            price,
            created_at: now,
        });
        Ok(())
    }

    /// Seller cancels an active listing, reclaiming the item from escrow and closing both
    /// the escrow ATA and Listing PDA back to the seller.
    pub fn cancel_listing(ctx: Context<CancelListing>) -> Result<()> {
        let listing = &ctx.accounts.listing;
        require!(listing.active, CuppedError::ListingInactive);
        let mint_key = ctx.accounts.mint.key();
        let seller_key = ctx.accounts.seller.key();
        require_keys_eq!(listing.mint, mint_key, CuppedError::InvalidAssetAccount);
        require_keys_eq!(
            listing.escrow_ata,
            ctx.accounts.escrow_ata.key(),
            CuppedError::InvalidAssetAccount
        );
        require_keys_eq!(
            ctx.accounts.seller_ata.key(),
            get_associated_token_address(&seller_key, &mint_key),
            CuppedError::InvalidAssetAccount
        );

        associated_token::create_idempotent(CpiContext::new(
            ctx.accounts.associated_token_program.to_account_info(),
            associated_token::Create {
                payer: ctx.accounts.seller.to_account_info(),
                associated_token: ctx.accounts.seller_ata.to_account_info(),
                authority: ctx.accounts.seller.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                system_program: ctx.accounts.system_program.to_account_info(),
                token_program: ctx.accounts.token_program.to_account_info(),
            },
        ))?;

        let signer_seeds: &[&[u8]] = &[LISTING_SEED, mint_key.as_ref(), &[listing.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TokenTransfer {
                    from: ctx.accounts.escrow_ata.to_account_info(),
                    to: ctx.accounts.seller_ata.to_account_info(),
                    authority: ctx.accounts.listing.to_account_info(),
                },
                &[signer_seeds],
            ),
            1,
        )?;
        token::close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            CloseAccount {
                account: ctx.accounts.escrow_ata.to_account_info(),
                destination: ctx.accounts.seller.to_account_info(),
                authority: ctx.accounts.listing.to_account_info(),
            },
            &[signer_seeds],
        ))?;

        emit!(ListingCancelled {
            listing: ctx.accounts.listing.key(),
            seller: seller_key,
            mint: mint_key,
        });
        Ok(())
    }

    /// Atomic peer-to-peer purchase: buyer pays SOL (net to seller, protocol fee to treasury)
    /// and receives the escrowed token; escrow ATA and Listing PDA close back to the seller.
    pub fn buy_item(ctx: Context<BuyItem>) -> Result<()> {
        let listing = &ctx.accounts.listing;
        require!(listing.active, CuppedError::ListingInactive);
        let mint_key = ctx.accounts.mint.key();
        let seller_key = ctx.accounts.seller.key();
        let buyer_key = ctx.accounts.buyer.key();
        require_keys_eq!(listing.mint, mint_key, CuppedError::InvalidAssetAccount);
        require_keys_eq!(
            listing.escrow_ata,
            ctx.accounts.escrow_ata.key(),
            CuppedError::InvalidAssetAccount
        );
        require_keys_eq!(listing.seller, seller_key, CuppedError::Unauthorized);
        require_keys_neq!(listing.seller, buyer_key, CuppedError::SelfBuy);
        require_keys_eq!(
            ctx.accounts.treasury.key(),
            ctx.accounts.config.treasury,
            CuppedError::InvalidTreasury
        );
        require_keys_eq!(
            ctx.accounts.buyer_ata.key(),
            get_associated_token_address(&buyer_key, &mint_key),
            CuppedError::InvalidAssetAccount
        );

        let price = listing.price;
        let fee_lamports = ((price as u128)
            .checked_mul(ctx.accounts.config.fee_bps as u128)
            .ok_or(CuppedError::MathOverflow)?
            / (MAX_BPS as u128)) as u64;
        let seller_lamports = price
            .checked_sub(fee_lamports)
            .ok_or(CuppedError::MathOverflow)?;

        if fee_lamports > 0 {
            system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.to_account_info(),
                    SystemTransfer {
                        from: ctx.accounts.buyer.to_account_info(),
                        to: ctx.accounts.treasury.to_account_info(),
                    },
                ),
                fee_lamports,
            )?;
        }
        if seller_lamports > 0 {
            system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.to_account_info(),
                    SystemTransfer {
                        from: ctx.accounts.buyer.to_account_info(),
                        to: ctx.accounts.seller.to_account_info(),
                    },
                ),
                seller_lamports,
            )?;
        }

        associated_token::create_idempotent(CpiContext::new(
            ctx.accounts.associated_token_program.to_account_info(),
            associated_token::Create {
                payer: ctx.accounts.buyer.to_account_info(),
                associated_token: ctx.accounts.buyer_ata.to_account_info(),
                authority: ctx.accounts.buyer.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                system_program: ctx.accounts.system_program.to_account_info(),
                token_program: ctx.accounts.token_program.to_account_info(),
            },
        ))?;

        let signer_seeds: &[&[u8]] = &[LISTING_SEED, mint_key.as_ref(), &[listing.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TokenTransfer {
                    from: ctx.accounts.escrow_ata.to_account_info(),
                    to: ctx.accounts.buyer_ata.to_account_info(),
                    authority: ctx.accounts.listing.to_account_info(),
                },
                &[signer_seeds],
            ),
            1,
        )?;
        token::close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            CloseAccount {
                account: ctx.accounts.escrow_ata.to_account_info(),
                destination: ctx.accounts.seller.to_account_info(),
                authority: ctx.accounts.listing.to_account_info(),
            },
            &[signer_seeds],
        ))?;

        let sold_at = Clock::get()?.unix_timestamp;
        emit!(ItemSold {
            listing: ctx.accounts.listing.key(),
            seller: seller_key,
            buyer: buyer_key,
            mint: mint_key,
            pack_id: listing.pack_id,
            item_index: listing.item_index,
            slot: listing.slot,
            rarity: listing.rarity,
            seed: listing.seed,
            price,
            fee_lamports,
            seller_lamports,
            sold_at,
        });
        Ok(())
    }

    /// Test-only fixture: derive a round from provided randomness without VRF/permissions.
    /// Compiled only with `--features test-harness`; never part of the production SBF build.
    #[cfg(feature = "test-harness")]
    pub fn test_set_round<'info>(
        ctx: Context<'_, '_, '_, 'info, TestSetRound<'info>>,
        randomness: [u8; 32],
    ) -> Result<()> {
        let match_info = ctx.accounts.match_account.to_account_info();
        let match_key = match_info.key();
        let m = &mut ctx.accounts.match_account;
        verify_match_pda(&match_info, m)?;
        if m.status == STATUS_FUNDED {
            initialize_match_for_play(m);
        }
        require!(
            m.status == STATUS_DELEGATED || m.status == STATUS_AWAITING_ROLL,
            CuppedError::InvalidStatus
        );
        let n = m.player_count as usize;
        require!(
            ctx.remaining_accounts.len() == n,
            CuppedError::InvalidHand
        );
        let round = m.round.checked_add(1).ok_or(CuppedError::MathOverflow)?;
        let now = Clock::get()?.unix_timestamp;
        let (next, commitments, payloads) = build_round_state(m, &randomness, round, now)?;
        for seat in 0..n {
            let hand_info = &ctx.remaining_accounts[seat];
            verify_hand_pda(hand_info, &match_key, seat as u8)?;
            let mut hand = parse_hand(hand_info)?;
            verify_hand_binding(&hand, &match_key, seat as u8, &m.players[seat])?;
            hand.round = payloads[seat].round;
            hand.dice = payloads[seat].dice;
            hand.salt = payloads[seat].salt;
            write_hand(hand_info, &hand)?;
        }
        apply_rules_state(m, &next);
        m.commitments = commitments;
        m.vrf_pending = false;
        m.roll_requested_at = 0;
        emit!(RollFulfilled {
            match_id: m.match_id,
            round,
            nonce: m.vrf_nonce,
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

    /// Test-only fixture: simulate the VRF callback drawing a pack with provided randomness.
    /// Compiled only with `--features test-harness`; never part of the production SBF build.
    #[cfg(feature = "test-harness")]
    pub fn test_draw_pack(ctx: Context<TestDrawPack>, randomness: [u8; 32]) -> Result<()> {
        let draw = &mut ctx.accounts.pack_draw;
        require!(
            draw.status == PACK_STATUS_PENDING,
            CuppedError::InvalidPackStatus
        );
        let pack_type = draw.pack_type;
        require!((pack_type as usize) < 3, CuppedError::InvalidPackType);
        let odds = ctx.accounts.pack_config.odds[pack_type as usize];
        let items = rules_call(rules::draw_pack_with_odds(pack_type, &randomness, &odds))?;
        let mut specs = [PackItemSpec::default(); PACK_SIZE];
        for i in 0..PACK_SIZE {
            specs[i] = PackItemSpec {
                slot: items[i].slot,
                rarity: items[i].rarity,
                seed: items[i].seed,
            };
        }
        draw.randomness = randomness;
        draw.items = specs;
        draw.fulfilled_nonce = draw.vrf_nonce;
        draw.status = PACK_STATUS_DRAWN;
        emit!(PackDrawn {
            pack_id: draw.pack_id,
            owner: draw.owner,
            pack_type,
            randomness,
            items: specs,
        });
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
// Phase 3 contexts (base setup/delegation, ER game logic, terminal commit)
// ---------------------------------------------------------------------------

#[derive(Accounts)]
#[instruction(seat: u8)]
pub struct InitHand<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub match_account: Account<'info, Match>,
    #[account(
        init,
        payer = payer,
        space = 8 + Hand::SIZE,
        seeds = [HAND_SEED, match_account.key().as_ref(), &[seat]],
        bump
    )]
    pub hand: Account<'info, Hand>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(seat: u8)]
pub struct DelegateHand<'info> {
    #[account(mut)]
    pub host: Signer<'info>,
    pub match_account: Account<'info, Match>,
    /// CHECK: Hand PDA to delegate to the TEE validator.
    #[account(
        mut,
        del,
        seeds = [HAND_SEED, match_account.key().as_ref(), &[seat]],
        bump
    )]
    pub hand: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct StartMatch<'info> {
    pub host: Signer<'info>,
    #[account(mut)]
    pub match_account: Account<'info, Match>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(match_id: u64)]
pub struct DelegateMatch<'info> {
    #[account(mut)]
    pub host: Signer<'info>,
    /// CHECK: Match PDA to delegate to the TEE validator.
    #[account(
        mut,
        del,
        seeds = [MATCH_SEED, match_id.to_le_bytes().as_ref()],
        bump
    )]
    pub match_account: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(seat: u8)]
pub struct HandPermissionContext<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    pub match_account: Account<'info, Match>,
    #[account(
        mut,
        seeds = [HAND_SEED, match_account.key().as_ref(), &[seat]],
        bump = hand.bump,
        constraint = hand.owner == owner.key() @ CuppedError::Unauthorized
    )]
    pub hand: Account<'info, Hand>,
    /// CHECK: ER-local ephemeral permission PDA, derived under the Permission Program.
    #[account(
        mut,
        seeds = [PERMISSION_SEED, hand.key().as_ref()],
        bump,
        seeds::program = PERMISSION_PROGRAM_ID
    )]
    pub permission: UncheckedAccount<'info>,
    /// CHECK: Permission Program.
    #[account(address = PERMISSION_PROGRAM_ID)]
    pub permission_program: UncheckedAccount<'info>,
    /// CHECK: ephemeral vault that collects permission rent.
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub ephemeral_vault: UncheckedAccount<'info>,
    /// CHECK: Magic Program.
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
}

#[vrf]
#[derive(Accounts)]
pub struct RequestRoll<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub match_account: Account<'info, Match>,
    /// CHECK: delegated ephemeral oracle queue.
    #[account(mut, address = vrf::consts::DEFAULT_EPHEMERAL_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct VrfRollCallback<'info> {
    /// CHECK: Match PDA on the ER; owner and fields validated in the handler.
    #[account(mut)]
    pub match_account: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct PlayerMatch<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut)]
    pub match_account: Account<'info, Match>,
}

#[derive(Accounts)]
pub struct ClaimTimeout<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(mut)]
    pub match_account: Account<'info, Match>,
}

#[derive(Accounts)]
#[instruction(seat: u8)]
pub struct ScrubHand<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub match_account: Account<'info, Match>,
    #[account(
        mut,
        seeds = [HAND_SEED, match_account.key().as_ref(), &[seat]],
        bump = hand.bump
    )]
    pub hand: Account<'info, Hand>,
    /// CHECK: ER-local ephemeral permission PDA; may already be closed/absent.
    #[account(
        mut,
        seeds = [PERMISSION_SEED, hand.key().as_ref()],
        bump,
        seeds::program = PERMISSION_PROGRAM_ID
    )]
    pub permission: UncheckedAccount<'info>,
    /// CHECK: Permission Program.
    #[account(address = PERMISSION_PROGRAM_ID)]
    pub permission_program: UncheckedAccount<'info>,
    /// CHECK: ephemeral vault.
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub ephemeral_vault: UncheckedAccount<'info>,
    /// CHECK: Magic Program.
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
}

#[commit]
#[derive(Accounts)]
pub struct FinishMatch<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub match_account: Account<'info, Match>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
}

#[action]
#[derive(Accounts)]
pub struct SettleMatchAction<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    /// CHECK: Match PDA on base; owner may be this program or the Delegation Program.
    #[account(mut)]
    pub match_account: UncheckedAccount<'info>,
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    /// CHECK: pinned to config.treasury; receives the protocol fee.
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,
    /// CHECK: payout recipient for seat 0; validated in handler if nonzero.
    pub payout_0: UncheckedAccount<'info>,
    /// CHECK: payout recipient for seat 1; validated in handler if nonzero.
    pub payout_1: UncheckedAccount<'info>,
    /// CHECK: payout recipient for seat 2; validated in handler if nonzero.
    pub payout_2: UncheckedAccount<'info>,
    /// CHECK: payout recipient for seat 3; validated in handler if nonzero.
    pub payout_3: UncheckedAccount<'info>,
    /// CHECK: payout recipient for seat 4; validated in handler if nonzero.
    pub payout_4: UncheckedAccount<'info>,
    /// CHECK: payout recipient for seat 5; validated in handler if nonzero.
    pub payout_5: UncheckedAccount<'info>,
    /// CHECK: program that scheduled this action.
    #[account(address = crate::ID)]
    pub source_program: UncheckedAccount<'info>,
    /// CHECK: escrow authority the action was scheduled with.
    pub escrow_auth: UncheckedAccount<'info>,
    /// CHECK: only the Delegation Program can sign for this PDA.
    #[account(
        signer @ CuppedError::Unauthorized,
        address = ephemeral_rollups_sdk::pda::ephemeral_balance_pda_from_payer(
            &escrow_auth.key(),
            ACTION_ESCROW_INDEX,
        ) @ CuppedError::Unauthorized,
    )]
    pub escrow: UncheckedAccount<'info>,
}

// ---------------------------------------------------------------------------
// Phase 7 contexts (packs + collectibles)
// ---------------------------------------------------------------------------

#[derive(Accounts)]
pub struct InitializePackConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    #[account(
        init,
        payer = admin,
        space = 8 + PackConfig::SIZE,
        seeds = [PACK_CONFIG_SEED],
        bump
    )]
    pub pack_config: Account<'info, PackConfig>,
    #[account(
        init,
        payer = admin,
        space = 8 + Collection::SIZE,
        seeds = [COLLECTION_SEED],
        bump
    )]
    pub collection: Account<'info, Collection>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdatePackConfig<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [PACK_CONFIG_SEED],
        bump = pack_config.bump,
        has_one = admin
    )]
    pub pack_config: Account<'info, PackConfig>,
}

#[derive(Accounts)]
#[instruction(pack_type: u8, pack_id: u64)]
pub struct BuyPack<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(seeds = [PACK_CONFIG_SEED], bump = pack_config.bump)]
    pub pack_config: Account<'info, PackConfig>,
    #[account(mut, seeds = [COLLECTION_SEED], bump = collection.bump)]
    pub collection: Account<'info, Collection>,
    #[account(
        init,
        payer = buyer,
        space = 8 + PackDraw::SIZE,
        seeds = [PACK_SEED, pack_id.to_le_bytes().as_ref()],
        bump
    )]
    pub pack_draw: Account<'info, PackDraw>,
    /// CHECK: must equal config.treasury; receives the pack price.
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(pack_id: u64)]
pub struct GrantWinPack<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    /// CHECK: base Match PDA; owner may be this program or the Delegation Program.
    pub match_account: UncheckedAccount<'info>,
    #[account(seeds = [VAULT_SEED, match_account.key().as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(seeds = [PACK_CONFIG_SEED], bump = pack_config.bump)]
    pub pack_config: Account<'info, PackConfig>,
    #[account(mut, seeds = [COLLECTION_SEED], bump = collection.bump)]
    pub collection: Account<'info, Collection>,
    #[account(
        init,
        payer = owner,
        space = 8 + PackGrant::SIZE,
        seeds = [PACK_GRANT_SEED, match_account.key().as_ref()],
        bump
    )]
    pub pack_grant: Account<'info, PackGrant>,
    #[account(
        init,
        payer = owner,
        space = 8 + PackDraw::SIZE,
        seeds = [PACK_SEED, pack_id.to_le_bytes().as_ref()],
        bump
    )]
    pub pack_draw: Account<'info, PackDraw>,
    pub system_program: Program<'info, System>,
}

#[vrf]
#[derive(Accounts)]
#[instruction(pack_id: u64)]
pub struct RequestPackDraw<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        mut,
        seeds = [PACK_SEED, pack_id.to_le_bytes().as_ref()],
        bump = pack_draw.bump
    )]
    pub pack_draw: Account<'info, PackDraw>,
    #[account(seeds = [PACK_CONFIG_SEED], bump = pack_config.bump)]
    pub pack_config: Account<'info, PackConfig>,
    /// CHECK: base-layer oracle queue.
    #[account(mut, address = vrf::consts::DEFAULT_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct PackVrfCallback<'info> {
    #[account(mut)]
    pub pack_draw: Account<'info, PackDraw>,
    pub pack_config: Account<'info, PackConfig>,
}

#[derive(Accounts)]
#[instruction(pack_id: u64)]
pub struct ClaimPack<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [PACK_SEED, pack_id.to_le_bytes().as_ref()],
        bump = pack_draw.bump
    )]
    pub pack_draw: Account<'info, PackDraw>,
    #[account(mut, seeds = [COLLECTION_SEED], bump = collection.bump)]
    pub collection: Account<'info, Collection>,
    /// CHECK: PDA that signs item mints.
    #[account(seeds = [MINT_AUTHORITY_SEED], bump)]
    pub mint_authority: UncheckedAccount<'info>,
    /// CHECK: item mint PDA, validated in handler.
    #[account(mut)]
    pub mint_0: UncheckedAccount<'info>,
    /// CHECK: item mint PDA, validated in handler.
    #[account(mut)]
    pub mint_1: UncheckedAccount<'info>,
    /// CHECK: item mint PDA, validated in handler.
    #[account(mut)]
    pub mint_2: UncheckedAccount<'info>,
    /// CHECK: owner ATA, validated in handler.
    #[account(mut)]
    pub ata_0: UncheckedAccount<'info>,
    /// CHECK: owner ATA, validated in handler.
    #[account(mut)]
    pub ata_1: UncheckedAccount<'info>,
    /// CHECK: owner ATA, validated in handler.
    #[account(mut)]
    pub ata_2: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(pack_id: u64, item_index: u8)]
pub struct Equip<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + PlayerProfile::SIZE,
        seeds = [PROFILE_SEED, owner.key().as_ref()],
        bump
    )]
    pub profile: Account<'info, PlayerProfile>,
    #[account(
        seeds = [PACK_SEED, pack_id.to_le_bytes().as_ref()],
        bump = pack_draw.bump
    )]
    pub pack_draw: Account<'info, PackDraw>,
    pub mint: Account<'info, Mint>,
    pub owner_ata: Account<'info, TokenAccount>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(pack_id: u64, item_index: u8, price: u64)]
pub struct ListItem<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        seeds = [PACK_SEED, pack_id.to_le_bytes().as_ref()],
        bump = pack_draw.bump
    )]
    pub pack_draw: Account<'info, PackDraw>,
    pub mint: Account<'info, Mint>,
    #[account(mut)]
    pub seller_ata: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = seller,
        space = 8 + Listing::SIZE,
        seeds = [LISTING_SEED, mint.key().as_ref()],
        bump
    )]
    pub listing: Account<'info, Listing>,
    /// CHECK: escrow ATA owned by the listing PDA; validated and created idempotently in handler.
    #[account(mut)]
    pub escrow_ata: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelListing<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,
    #[account(
        mut,
        close = seller,
        seeds = [LISTING_SEED, mint.key().as_ref()],
        bump = listing.bump,
        constraint = listing.seller == seller.key() @ CuppedError::Unauthorized
    )]
    pub listing: Account<'info, Listing>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        constraint = escrow_ata.mint == mint.key() @ CuppedError::InvalidAssetAccount,
        constraint = escrow_ata.owner == listing.key() @ CuppedError::InvalidAssetAccount
    )]
    pub escrow_ata: Account<'info, TokenAccount>,
    /// CHECK: seller ATA, validated and created idempotently in handler.
    #[account(mut)]
    pub seller_ata: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct BuyItem<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    /// CHECK: receives seller SOL + closed listing/escrow rent; validated against listing.seller.
    #[account(mut)]
    pub seller: UncheckedAccount<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    /// CHECK: receives protocol fee; validated against config.treasury.
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,
    #[account(
        mut,
        close = seller,
        seeds = [LISTING_SEED, mint.key().as_ref()],
        bump = listing.bump
    )]
    pub listing: Account<'info, Listing>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        constraint = escrow_ata.mint == mint.key() @ CuppedError::InvalidAssetAccount,
        constraint = escrow_ata.owner == listing.key() @ CuppedError::InvalidAssetAccount
    )]
    pub escrow_ata: Account<'info, TokenAccount>,
    /// CHECK: buyer ATA, validated and created idempotently in handler.
    #[account(mut)]
    pub buyer_ata: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[cfg(feature = "test-harness")]
#[derive(Accounts)]
pub struct TestDrawPack<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub pack_draw: Account<'info, PackDraw>,
    #[account(seeds = [PACK_CONFIG_SEED], bump = pack_config.bump)]
    pub pack_config: Account<'info, PackConfig>,
}

#[cfg(feature = "test-harness")]
#[derive(Accounts)]
pub struct TestSetRound<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub match_account: Account<'info, Match>,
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
            last_reveal_round: 0,
            last_bid_qty: 0,
            last_bid_face: 0,
            last_actual_count: 0,
            last_bidder_wins: false,
            last_loser_seat: SEAT_NONE,
            revealed_dice: [[0u8; START_DICE_MAX as usize]; MAX_SEATS],
            revealed_counts: [0u8; MAX_SEATS],
            roll_requested_at: 0,
            vrf_nonce: 0,
            bump: 0,
        };
        for (i, seat) in ranking.iter().enumerate() {
            m.final_ranking[i] = *seat;
        }
        m.ranking_len = ranking.len() as u8;
        m.winner_seat = ranking[0];
        m
    }

    fn playable_match(player_count: u8) -> Match {
        let mut m = finished_match(player_count, PAYOUT_WINNER_TAKES_ALL, 250, &[0, 1]);
        m.ranking_len = 0;
        m.final_ranking = [0u8; MAX_SEATS];
        m.winner_seat = SEAT_NONE;
        m.status = STATUS_DELEGATED;
        initialize_match_for_play(&mut m);
        for seat in 0..player_count as usize {
            m.players[seat] = Pubkey::new_unique();
        }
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
        assert_eq!(Match::SIZE, 593);
        assert_eq!(Hand::SIZE, 95);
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

        let hand = Hand {
            match_key: Pubkey::new_unique(),
            owner: Pubkey::new_unique(),
            seat: 2,
            round: 7,
            dice: [1, 6, 3, 4, 5],
            salt: [9u8; rules::SALT_BYTES],
            bump: 253,
        };
        let hand_bytes = hand.try_to_vec().unwrap();
        assert_eq!(hand_bytes.len(), Hand::SIZE);
        // On-chain allocated size is 8-byte discriminator + borsh body.
        assert_eq!(Hand::DISCRIMINATOR.len() + Hand::SIZE, 103);
    }

    #[test]
    fn build_round_state_is_deterministic_and_hides_inactive_seats() {
        let mut m = playable_match(3);
        m.active[2] = false;
        m.dice_count[2] = 0;
        let randomness = [7u8; 32];
        let (next, commitments, payloads) =
            build_round_state(&m, &randomness, 1, 1_000).unwrap();
        assert_eq!(next.round, 1);
        assert_eq!(next.phase, rules::Phase::InRound);
        assert_eq!(next.turn_seat, 0);
        assert_eq!(next.turn_deadline, 1_000 + m.turn_seconds);

        for seat in 0..3usize {
            if seat < 2 {
                let derived = rules::hand_from_randomness(
                    &randomness,
                    1,
                    seat as u8,
                    next.dice_count[seat],
                )
                .unwrap();
                assert_eq!(commitments[seat], derived.commitment);
                assert_eq!(payloads[seat].salt, derived.salt);
                assert_eq!(payloads[seat].round, 1);
                for (i, d) in derived.dice.iter().enumerate() {
                    assert_eq!(payloads[seat].dice[i], *d);
                    assert!(*d >= 1 && *d <= 6);
                }
                for i in derived.dice.len()..START_DICE_MAX as usize {
                    assert_eq!(payloads[seat].dice[i], 0);
                }
            } else {
                assert_eq!(commitments[seat], [0u8; 32]);
                assert_eq!(payloads[seat].dice, [0u8; START_DICE_MAX as usize]);
                assert_eq!(payloads[seat].salt, [0u8; rules::SALT_BYTES]);
                assert_eq!(payloads[seat].round, 0);
            }
        }

        // Same randomness + state gives the same commitments and hands.
        let (_, commitments2, payloads2) =
            build_round_state(&m, &randomness, 1, 1_000).unwrap();
        assert_eq!(commitments, commitments2);
        assert_eq!(payloads, payloads2);
        // Different randomness changes them.
        let (_, commitments3, _) =
            build_round_state(&m, &[8u8; 32], 1, 1_000).unwrap();
        assert_ne!(commitments, commitments3);
    }

    #[test]
    fn build_round_state_rejects_wrong_expected_round_and_phase() {
        let m = playable_match(2);
        assert!(build_round_state(&m, &[1u8; 32], 2, 1_000).is_err());
        let mut in_round = m.clone();
        in_round.status = STATUS_IN_ROUND;
        assert!(build_round_state(&in_round, &[1u8; 32], 1, 1_000).is_err());
        let mut finished = m.clone();
        finished.status = STATUS_FINISHED;
        assert!(build_round_state(&finished, &[1u8; 32], 1, 1_000).is_err());
    }

    #[test]
    fn rules_state_roundtrip_maps_all_fields() {
        let mut m = playable_match(4);
        m.status = STATUS_AWAITING_ROLL;
        let s = match_to_rules_state(&m).unwrap();
        assert_eq!(s.phase, rules::Phase::AwaitingRoll);
        assert_eq!(s.seat_count, 4);
        assert_eq!(s.round, 0);
        let mut back = m.clone();
        apply_rules_state(&mut back, &s);
        assert_eq!(back.status, STATUS_AWAITING_ROLL);
        assert_eq!(back.active, m.active);
        assert_eq!(back.dice_count, m.dice_count);
        assert_eq!(back.round, 0);
    }

    fn permission_bytes(
        permissioned_account: &Pubkey,
        private: bool,
        members: &[(u8, Pubkey)],
    ) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.push(1);
        bytes.push(254);
        bytes.extend_from_slice(permissioned_account.as_ref());
        bytes.push(if private { 1 } else { 0 });
        for (flags, pubkey) in members {
            bytes.push(*flags);
            bytes.extend_from_slice(pubkey.as_ref());
        }
        bytes
    }

    #[test]
    fn private_hand_permission_bytes_accepts_owner_layout() {
        let hand = Pubkey::new_unique();
        let owner = Pubkey::new_unique();
        let required = TX_LOGS_FLAG | TX_MESSAGE_FLAG | TX_BALANCES_FLAG;

        // Observed TEE layout from Phase 0 Spike C: implicit zero-flag default member
        // (the owning program) plus the owner with read flags.
        let two_members = permission_bytes(
            &hand,
            true,
            &[(0, crate::ID), (required, owner)],
        );
        assert_eq!(two_members.len(), EphemeralPermission::size_of(1));
        assert!(verify_private_hand_permission_bytes(&two_members, &hand, &owner).is_ok());

        // Owner-only member layout is also a valid private permission.
        let one_member = permission_bytes(&hand, true, &[(required, owner)]);
        assert!(verify_private_hand_permission_bytes(&one_member, &hand, &owner).is_ok());
    }

    #[test]
    fn private_hand_permission_bytes_rejects_invalid_layouts() {
        let hand = Pubkey::new_unique();
        let owner = Pubkey::new_unique();
        let other = Pubkey::new_unique();
        let required = TX_LOGS_FLAG | TX_MESSAGE_FLAG | TX_BALANCES_FLAG;

        // Public permission or permission on another account.
        let public = permission_bytes(&hand, false, &[]);
        assert!(verify_private_hand_permission_bytes(&public, &hand, &owner).is_err());
        let wrong_hand = permission_bytes(&hand, true, &[(required, owner)]);
        assert!(verify_private_hand_permission_bytes(&wrong_hand, &other, &owner).is_err());

        // Missing owner or wrong owner key.
        let only_other = permission_bytes(&hand, true, &[(0, other)]);
        assert!(verify_private_hand_permission_bytes(&only_other, &hand, &owner).is_err());

        // Owner lacking any required read flag.
        for flags in [
            0u8,
            TX_LOGS_FLAG,
            TX_MESSAGE_FLAG,
            TX_BALANCES_FLAG,
            TX_LOGS_FLAG | TX_MESSAGE_FLAG,
            TX_LOGS_FLAG | TX_BALANCES_FLAG,
            TX_MESSAGE_FLAG | TX_BALANCES_FLAG,
        ] {
            let bytes = permission_bytes(&hand, true, &[(flags, owner)]);
            assert!(
                verify_private_hand_permission_bytes(&bytes, &hand, &owner).is_err(),
                "flags {flags} must be rejected"
            );
        }

        // Another member with read flags must not be granted access.
        let extra_flagged = permission_bytes(
            &hand,
            true,
            &[(0, crate::ID), (required, owner), (required, other)],
        );
        assert!(verify_private_hand_permission_bytes(&extra_flagged, &hand, &owner).is_err());
        // Too many zero-flag members beyond the implicit default one.
        let too_many = permission_bytes(
            &hand,
            true,
            &[(0, crate::ID), (0, other), (required, owner)],
        );
        assert!(verify_private_hand_permission_bytes(&too_many, &hand, &owner).is_err());
        // Duplicate owner member.
        let duplicate = permission_bytes(
            &hand,
            true,
            &[(required, owner), (required, owner)],
        );
        assert!(verify_private_hand_permission_bytes(&duplicate, &hand, &owner).is_err());
        // Malformed data.
        let truncated = permission_bytes(&hand, true, &[(required, owner)]);
        assert!(verify_private_hand_permission_bytes(&truncated[..20], &hand, &owner).is_err());
        assert!(verify_private_hand_permission_bytes(
            &permission_bytes(&hand, false, &[])[..34],
            &hand,
            &owner
        )
        .is_err());
    }

    #[test]
    fn permission_is_closed_distinguishes_open_er_accounts_from_closed() {
        let key = Pubkey::new_unique();
        let open_data = permission_bytes(&key, false, &[]);
        let mut open_buf = open_data.clone();
        let mut zero_lamports = 0u64;
        let open = AccountInfo::new(
            &key,
            false,
            false,
            &mut zero_lamports,
            &mut open_buf,
            &PERMISSION_PROGRAM_ID,
            false,
            0,
        );
        // Open ER permissions have 0 lamports but non-empty data owned by the Permission Program.
        assert!(!permission_is_closed(&open));

        let mut empty_data: Vec<u8> = Vec::new();
        let mut empty_lamports = 0u64;
        let closed = AccountInfo::new(
            &key,
            false,
            false,
            &mut empty_lamports,
            &mut empty_data,
            &PERMISSION_PROGRAM_ID,
            false,
            0,
        );
        assert!(permission_is_closed(&closed));

        let mut foreign_data = open_data;
        let mut foreign_lamports = 0u64;
        let foreign = AccountInfo::new(
            &key,
            false,
            false,
            &mut foreign_lamports,
            &mut foreign_data,
            &crate::ID,
            false,
            0,
        );
        assert!(permission_is_closed(&foreign));
    }

    #[test]
    fn pack_config_and_draw_sizes_match_borsh() {
        assert_eq!(PackConfig::SIZE, 129);
        assert_eq!(Collection::SIZE, 65);
        assert_eq!(PackDraw::SIZE, 259);
        assert_eq!(PackGrant::SIZE, 74);

        let pc = PackConfig {
            admin: Pubkey::new_unique(),
            prices: [1, 2, 3],
            odds: rules::PACK_ODDS_BPS,
            bump: 255,
        };
        assert_eq!(pc.try_to_vec().unwrap().len(), PackConfig::SIZE);
        let col = Collection {
            admin: Pubkey::new_unique(),
            total_minted: 9,
            slot_minted: [4, 5],
            next_pack_id: 3,
            bump: 254,
        };
        assert_eq!(col.try_to_vec().unwrap().len(), Collection::SIZE);
        let draw = PackDraw {
            pack_id: 1,
            owner: Pubkey::new_unique(),
            pack_type: 0,
            source: 0,
            status: 1,
            match_key: Pubkey::new_unique(),
            grant_seat: 0,
            vrf_nonce: 1,
            fulfilled_nonce: 1,
            randomness: [3u8; 32],
            items: [PackItemSpec { slot: 1, rarity: 2, seed: [4u8; 8] }; PACK_SIZE],
            mints: [Pubkey::new_unique(); PACK_SIZE],
            created_at: 10,
            bump: 253,
        };
        assert_eq!(draw.try_to_vec().unwrap().len(), PackDraw::SIZE);
        let grant = PackGrant {
            match_key: Pubkey::new_unique(),
            winner_seat: 1,
            owner: Pubkey::new_unique(),
            pack_id: 2,
            bump: 252,
        };
        assert_eq!(grant.try_to_vec().unwrap().len(), PackGrant::SIZE);
    }

    #[test]
    fn draw_pack_with_odds_matches_published_tables_and_rejects_bad_odds() {
        let randomness = [42u8; 32];
        for pack_type in 0..3u8 {
            let a = rules::draw_pack(pack_type, &randomness).unwrap();
            let b = rules::draw_pack_with_odds(
                pack_type,
                &randomness,
                &rules::PACK_ODDS_BPS[pack_type as usize],
            )
            .unwrap();
            assert_eq!(a, b);
        }
        let mut broken = rules::PACK_ODDS_BPS[0];
        broken[0][0] = 6999;
        assert!(rules::draw_pack_with_odds(0, &randomness, &broken).is_err());
        assert!(rules::draw_pack_with_odds(3, &randomness, &rules::PACK_ODDS_BPS[0]).is_err());
    }

    #[test]
    fn listing_size_matches_borsh() {
        assert_eq!(Listing::SIZE, 133);
        let listing = Listing {
            seller: Pubkey::new_unique(),
            mint: Pubkey::new_unique(),
            escrow_ata: Pubkey::new_unique(),
            pack_id: 7,
            item_index: 1,
            slot: 1,
            rarity: 2,
            seed: [9u8; rules::SEED_BYTES],
            price: 10_000_000,
            active: true,
            created_at: 123456,
            bump: 251,
        };
        assert_eq!(listing.try_to_vec().unwrap().len(), Listing::SIZE);
    }
}
