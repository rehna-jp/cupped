// Cupped Phase 0 risk-spike program (devnet only).
//
// Sources (read before writing this code):
// - MagicBlock Dev Skill v0.5.3:
//   - references/delegation.md (delegate/commit/undelegate, ER-local EphemeralPermission flow)
//   - references/vrf.md (scoped VRF request via create_request_randomness_ix_const, #[vrf], #[vrf_callback])
//   - references/magic-actions.md (#[action] handler escrow signer check, commit + post-commit action)
//   - references/fees-and-commit-economics.md (commit limits, delegation deposit/refund)
// - Official examples:
//   - magicblock-engine-examples/private-counter/anchor/programs/private-counter/src/lib.rs
//   - magicblock-engine-examples/magic-actions/anchor/programs/magic-actions/src/lib.rs
//   - magicblock-engine-examples/rewards-delegated-vrf/anchor/.../request_random_reward.rs
// - Docs: https://docs.magicblock.gg/pages/private-ephemeral-rollups-pers/how-to-guide/quickstart
//
// This program is a spike harness only; it is not part of the Cupped production program.

use anchor_lang::prelude::*;
use sha2::{Digest, Sha256};
use anchor_lang::system_program::{self, CreateAccount, Transfer as SystemTransfer};
use anchor_spl::associated_token::{
    self, get_associated_token_address, AssociatedToken,
};
use anchor_spl::token::{
    self, InitializeMint2, Mint, MintTo, Token, TokenAccount, Transfer as TokenTransfer,
};
use ephemeral_rollups_sdk::{
    access_control::{
        instructions::{
            CloseEphemeralPermissionCpi, CreateEphemeralPermissionCpi,
            UpdateEphemeralPermissionCpi,
        },
        structs::{
            EphemeralMembersArgs, EphemeralPermission, Member, PERMISSION_SEED, TX_BALANCES_FLAG,
            TX_LOGS_FLAG, TX_MESSAGE_FLAG,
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

declare_id!("BicwpNKWVSkYtAX6NjrqfxzQbpj9d3vrLw2SH7BuoixM");

pub const TOY_SEED: &[u8] = b"toy";
pub const HAND_SEED: &[u8] = b"hand";
pub const ROLL_SEED: &[u8] = b"roll";
pub const LEADERBOARD_SEED: &[u8] = b"leaderboard";
pub const COLLECTION_SEED: &[u8] = b"collection";
pub const MINT_AUTHORITY_SEED: &[u8] = b"mint_authority";
pub const DRAW_SEED: &[u8] = b"draw";
pub const ITEM_MINT_SEED: &[u8] = b"item_mint";
pub const LISTING_SEED: &[u8] = b"listing";

/// Escrow index used by `ActionArgs::new` when scheduling post-commit actions.
pub const ACTION_ESCROW_INDEX: u8 = 255;

/// Maximum members funded in the ephemeral permission account for a Hand.
pub const MAX_PERMISSION_MEMBERS: usize = 4;

pub const PACK_STATUS_PENDING: u8 = 0;
pub const PACK_STATUS_DRAWN: u8 = 1;
pub const PACK_STATUS_CLAIMED: u8 = 2;

/// Compile-time scoped VRF requester identity PDA (SDK 0.18+; see references/vrf.md).
const PROGRAM_IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);

#[error_code]
pub enum SpikeError {
    #[msg("Unauthorized")]
    Unauthorized,
    #[msg("Dice must be in 1..=6")]
    InvalidDice,
    #[msg("A VRF request with this nonce is already pending")]
    PendingRequest,
    #[msg("No matching pending VRF request")]
    NoPendingRequest,
    #[msg("VRF request was already fulfilled")]
    AlreadyFulfilled,
    #[msg("Nonce must be greater than the previous request nonce")]
    NonceNotIncreasing,
    #[msg("Pack draw is not in the required state")]
    InvalidPackStatus,
    #[msg("Pack draw was already claimed")]
    AlreadyClaimed,
    #[msg("Mint or token account does not match the expected PDA")]
    InvalidAssetAccount,
    #[msg("Listing is not active")]
    ListingInactive,
    #[msg("Cannot buy your own listing")]
    SelfBuy,
    #[msg("Insufficient token balance")]
    InsufficientTokenBalance,
}

/// Spike A/B account: delegated Toy counter + VRF result on a public ER.
#[account]
pub struct Toy {
    pub authority: Pubkey,
    pub count: u64,
    pub last_random: [u8; 32],
    pub vrf_nonce: u64,
    pub fulfilled_nonce: u64,
}

impl Toy {
    pub const SIZE: usize = 32 + 8 + 32 + 8 + 8;
}

/// Spike C/D account: private Hand. Hidden dice/salt must never be logged or written to a public account.
#[account]
pub struct Hand {
    pub owner: Pubkey,
    pub dice: [u8; 5],
    pub salt: [u8; 16],
    pub round: u64,
    pub pending_nonce: u64,
    pub fulfilled_nonce: u64,
}

impl Hand {
    pub const SIZE: usize = 32 + 5 + 16 + 8 + 8 + 8;
}

/// Public commitment written by the VRF callback alongside the private Hand.
#[account]
pub struct PublicRoll {
    pub hand: Pubkey,
    pub owner: Pubkey,
    pub round: u64,
    pub dice_hash: [u8; 32],
    pub fulfilled_nonce: u64,
}

impl PublicRoll {
    pub const SIZE: usize = 32 + 32 + 8 + 32 + 8;
}

#[account]
pub struct Leaderboard {
    pub high_score: u64,
    pub last_toy: Pubkey,
    pub settle_count: u64,
}

impl Leaderboard {
    pub const SIZE: usize = 8 + 32 + 8;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct ItemSpec {
    pub slot: u8,
    pub rarity: u8,
    pub seed: [u8; 8],
}

#[account]
pub struct ItemCollection {
    pub admin: Pubkey,
    pub total_minted: u64,
}

impl ItemCollection {
    pub const SIZE: usize = 32 + 8;
}

#[account]
pub struct PackDraw {
    pub owner: Pubkey,
    pub draw_id: u64,
    pub pack_type: u8,
    pub source: u8,
    pub status: u8,
    pub vrf_nonce: u64,
    pub fulfilled_nonce: u64,
    pub randomness: [u8; 32],
    pub items: [ItemSpec; 3],
    pub mints: [Pubkey; 3],
}

impl PackDraw {
    pub const SIZE: usize = 32
        + 8
        + 1
        + 1
        + 1
        + 8
        + 8
        + 32
        + (3 * (1 + 1 + 8))
        + (3 * 32);
}

#[account]
pub struct Listing {
    pub seller: Pubkey,
    pub mint: Pubkey,
    pub price: u64,
    pub escrow: Pubkey,
    pub active: bool,
}

impl Listing {
    pub const SIZE: usize = 32 + 32 + 8 + 32 + 1;
}

#[ephemeral]
#[program]
pub mod phase0_spike {
    use super::*;

    // ------------------------------------------------------------------
    // Spike A/B/E: Toy counter, delegation round trip, VRF in the ER
    // ------------------------------------------------------------------

    pub fn init_toy(ctx: Context<InitToy>) -> Result<()> {
        let toy = &mut ctx.accounts.toy;
        toy.authority = ctx.accounts.authority.key();
        toy.count = 0;
        toy.last_random = [0u8; 32];
        toy.vrf_nonce = 0;
        toy.fulfilled_nonce = 0;
        Ok(())
    }

    pub fn init_leaderboard(ctx: Context<InitLeaderboard>) -> Result<()> {
        let leaderboard = &mut ctx.accounts.leaderboard;
        leaderboard.high_score = 0;
        leaderboard.last_toy = Pubkey::default();
        leaderboard.settle_count = 0;
        Ok(())
    }

    pub fn increment_toy(ctx: Context<IncrementToy>) -> Result<()> {
        let toy = &mut ctx.accounts.toy;
        toy.count = toy.count.checked_add(1).ok_or(SpikeError::Unauthorized)?;
        Ok(())
    }

    pub fn delegate_toy(ctx: Context<DelegateToy>) -> Result<()> {
        if ctx.accounts.toy.owner != &ephemeral_rollups_sdk::id() {
            ctx.accounts.delegate_toy(
                &ctx.accounts.authority,
                &[TOY_SEED, ctx.accounts.authority.key().as_ref()],
                DelegateConfig {
                    validator: ctx.accounts.validator.as_ref().map(|v| v.key()),
                    ..Default::default()
                },
            )?;
        }
        Ok(())
    }

    pub fn commit_toy(ctx: Context<CommitToy>) -> Result<()> {
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit(&[ctx.accounts.toy.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    pub fn commit_toy_with_action(ctx: Context<CommitToyWithAction>) -> Result<()> {
        let instruction_data =
            anchor_lang::InstructionData::data(&crate::instruction::SettleAction {});
        let action = CallHandler {
            destination_program: crate::ID,
            accounts: vec![
                ShortAccountMeta {
                    pubkey: ctx.accounts.leaderboard.key().to_bytes().into(),
                    is_writable: true,
                },
                ShortAccountMeta {
                    pubkey: ctx.accounts.toy.key().to_bytes().into(),
                    is_writable: false,
                },
            ],
            args: ActionArgs::new(instruction_data),
            escrow_authority: ctx.accounts.payer.to_account_info(),
            compute_units: 200_000,
        };

        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit(&[ctx.accounts.toy.to_account_info()])
        .add_post_commit_actions([action])
        .build_and_invoke()?;
        Ok(())
    }

    /// Base-layer post-commit Magic Action handler. Authenticated with the injected
    /// `escrow` signer pinned to the `ephemeral_balance_pda_from_payer(escrow_auth, 255)`.
    pub fn settle_action(ctx: Context<SettleAction>) -> Result<()> {
        let toy_info = ctx.accounts.toy.to_account_info();
        // On a plain commit the account stays delegated (owner = Delegation Program) on base;
        // after commit-and-undelegate it is owned by this program. Accept both and deserialize
        // the committed data below (per references/magic-actions.md handler example).
        require!(
            *toy_info.owner == crate::ID
                || *toy_info.owner == ephemeral_rollups_sdk::consts::DELEGATION_PROGRAM_ID,
            SpikeError::Unauthorized
        );
        let mut data: &[u8] = &toy_info.try_borrow_data()?;
        let toy = Toy::try_deserialize(&mut data)?;
        let leaderboard = &mut ctx.accounts.leaderboard;
        if toy.count > leaderboard.high_score {
            leaderboard.high_score = toy.count;
        }
        leaderboard.last_toy = ctx.accounts.toy.key();
        leaderboard.settle_count = leaderboard
            .settle_count
            .checked_add(1)
            .ok_or(SpikeError::Unauthorized)?;
        msg!(
            "SettleAction: toy_count={} high_score={} settle_count={}",
            toy.count,
            leaderboard.high_score,
            leaderboard.settle_count
        );
        Ok(())
    }

    pub fn undelegate_toy(ctx: Context<UndelegateToy>) -> Result<()> {
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.toy.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    /// Spike B: request VRF from inside the ER using the delegated ephemeral queue.
    pub fn request_toy_roll(ctx: Context<RequestToyRoll>, nonce: u64) -> Result<()> {
        let toy = &mut ctx.accounts.toy;
        require!(nonce > toy.vrf_nonce, SpikeError::NonceNotIncreasing);
        toy.vrf_nonce = nonce;

        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: ctx.accounts.payer.key(),
                oracle_queue: ctx.accounts.oracle_queue.key(),
                callback_program_id: crate::ID,
                callback_discriminator: crate::instruction::VrfCallbackToy::DISCRIMINATOR.to_vec(),
                caller_seed: caller_seed(b"toyroll", nonce, 0),
                accounts_metas: Some(vec![SerializableAccountMeta {
                    pubkey: ctx.accounts.toy.key(),
                    is_signer: false,
                    is_writable: true,
                }]),
                callback_args: Some(nonce.to_le_bytes().to_vec()),
            },
            PROGRAM_IDENTITY,
        );
        ctx.accounts
            .invoke_signed_vrf(&ctx.accounts.payer.to_account_info(), &ix)?;
        Ok(())
    }

    pub fn vrf_callback_toy(
        ctx: Context<VrfCallbackToy>,
        randomness: [u8; 32],
        nonce: u64,
    ) -> Result<()> {
        let toy = &mut ctx.accounts.toy;
        require!(toy.vrf_nonce == nonce, SpikeError::NoPendingRequest);
        require!(toy.fulfilled_nonce != nonce, SpikeError::AlreadyFulfilled);
        toy.last_random = randomness;
        toy.fulfilled_nonce = nonce;
        msg!("VRF toy roll fulfilled: nonce={}", nonce);
        Ok(())
    }

    // ------------------------------------------------------------------
    // Spike C/D: private Hand + VRF callback into private state
    // ------------------------------------------------------------------

    pub fn init_hand(ctx: Context<InitHand>) -> Result<()> {
        let hand = &mut ctx.accounts.hand;
        hand.owner = ctx.accounts.owner.key();
        hand.dice = [0u8; 5];
        hand.salt = [0u8; 16];
        hand.round = 0;
        hand.pending_nonce = 0;
        hand.fulfilled_nonce = 0;

        // Pre-fund the Hand PDA with ephemeral permission rent (ER-local permission flow).
        let permission_rent = ephemeral_rollups_sdk::ephemeral_accounts::rent(
            EphemeralPermission::size_of(MAX_PERMISSION_MEMBERS) as u32,
        );
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                SystemTransfer {
                    from: ctx.accounts.owner.to_account_info(),
                    to: ctx.accounts.hand.to_account_info(),
                },
            ),
            permission_rent,
        )?;
        Ok(())
    }

    pub fn init_roll(ctx: Context<InitRoll>) -> Result<()> {
        let roll = &mut ctx.accounts.roll;
        roll.hand = ctx.accounts.hand.key();
        roll.owner = ctx.accounts.owner.key();
        roll.round = 0;
        roll.dice_hash = [0u8; 32];
        roll.fulfilled_nonce = 0;
        Ok(())
    }

    pub fn delegate_hand(ctx: Context<DelegateHand>) -> Result<()> {
        if ctx.accounts.hand.owner != &ephemeral_rollups_sdk::id() {
            ctx.accounts.delegate_hand(
                &ctx.accounts.owner,
                &[HAND_SEED, ctx.accounts.owner.key().as_ref()],
                DelegateConfig {
                    validator: ctx.accounts.validator.as_ref().map(|v| v.key()),
                    ..Default::default()
                },
            )?;
        }
        Ok(())
    }

    pub fn delegate_roll(ctx: Context<DelegateRoll>) -> Result<()> {
        if ctx.accounts.roll.owner != &ephemeral_rollups_sdk::id() {
            let hand_key = ctx.accounts.hand.key();
            ctx.accounts.delegate_roll(
                &ctx.accounts.owner,
                &[ROLL_SEED, hand_key.as_ref()],
                DelegateConfig {
                    validator: ctx.accounts.validator.as_ref().map(|v| v.key()),
                    ..Default::default()
                },
            )?;
        }
        Ok(())
    }

    /// Create the ER-local EphemeralPermission for a delegated Hand (idempotent if already funded).
    pub fn init_hand_permission(ctx: Context<HandPermissionContext>) -> Result<()> {
        if ctx.accounts.permission.lamports() > 0 {
            return Ok(());
        }
        let owner_key = ctx.accounts.owner.key();
        let signers = [HAND_SEED, owner_key.as_ref(), &[ctx.bumps.hand]];
        CreateEphemeralPermissionCpi {
            payer: ctx.accounts.hand.to_account_info(),
            permissioned_account: ctx.accounts.hand.to_account_info(),
            permission: ctx.accounts.permission.to_account_info(),
            vault: ctx.accounts.ephemeral_vault.to_account_info(),
            magic_program: ctx.accounts.magic_program.to_account_info(),
            permission_program: ctx.accounts.permission_program.to_account_info(),
            args: EphemeralMembersArgs {
                is_private: false,
                members: vec![],
            },
        }
        .invoke_signed(&[&signers])?;
        Ok(())
    }

    /// Flip the Hand permission to private; only the owner is a member with read flags.
    pub fn set_hand_privacy(ctx: Context<HandPermissionContext>, is_private: bool) -> Result<()> {
        let owner_key = ctx.accounts.owner.key();
        let signers = [HAND_SEED, owner_key.as_ref(), &[ctx.bumps.hand]];
        let members = if is_private {
            vec![Member {
                flags: TX_LOGS_FLAG | TX_MESSAGE_FLAG | TX_BALANCES_FLAG,
                pubkey: owner_key,
            }]
        } else {
            vec![]
        };
        UpdateEphemeralPermissionCpi {
            payer: ctx.accounts.hand.to_account_info(),
            permissioned_account: ctx.accounts.hand.to_account_info(),
            permission: ctx.accounts.permission.to_account_info(),
            vault: ctx.accounts.ephemeral_vault.to_account_info(),
            magic_program: ctx.accounts.magic_program.to_account_info(),
            permission_program: ctx.accounts.permission_program.to_account_info(),
            authority: ctx.accounts.hand.to_account_info(),
            authority_is_signer: false,
            args: EphemeralMembersArgs { is_private, members },
        }
        .invoke_signed(&[&signers])?;
        Ok(())
    }

    pub fn close_hand_permission(ctx: Context<HandPermissionContext>) -> Result<()> {
        let owner_key = ctx.accounts.owner.key();
        let signers = [HAND_SEED, owner_key.as_ref(), &[ctx.bumps.hand]];
        CloseEphemeralPermissionCpi {
            payer: ctx.accounts.hand.to_account_info(),
            permissioned_account: ctx.accounts.hand.to_account_info(),
            permission: ctx.accounts.permission.to_account_info(),
            vault: ctx.accounts.ephemeral_vault.to_account_info(),
            magic_program: ctx.accounts.magic_program.to_account_info(),
            permission_program: ctx.accounts.permission_program.to_account_info(),
            authority: ctx.accounts.hand.to_account_info(),
            authority_is_signer: false,
        }
        .invoke_signed(&[&signers])?;
        Ok(())
    }

    /// Spike C helper: owner writes dice/round/salt into the private Hand (no logging of dice).
    pub fn write_hand_dice(
        ctx: Context<OwnerHand>,
        dice: [u8; 5],
        round: u64,
        salt: [u8; 16],
    ) -> Result<()> {
        for d in dice.iter() {
            require!(*d >= 1 && *d <= 6, SpikeError::InvalidDice);
        }
        let hand = &mut ctx.accounts.hand;
        hand.dice = dice;
        hand.round = round;
        hand.salt = salt;
        Ok(())
    }

    /// Spike D: request VRF from inside the TEE ER; callback writes private Hand + public PublicRoll.
    pub fn request_hand_roll(ctx: Context<RequestHandRoll>, nonce: u64) -> Result<()> {
        let hand = &mut ctx.accounts.hand;
        require!(nonce > hand.pending_nonce, SpikeError::NonceNotIncreasing);
        hand.pending_nonce = nonce;
        hand.round = hand.round.checked_add(1).ok_or(SpikeError::Unauthorized)?;

        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: ctx.accounts.owner.key(),
                oracle_queue: ctx.accounts.oracle_queue.key(),
                callback_program_id: crate::ID,
                callback_discriminator: crate::instruction::VrfCallbackHand::DISCRIMINATOR.to_vec(),
                caller_seed: caller_seed(b"handroll", nonce, hand.round),
                accounts_metas: Some(vec![
                    SerializableAccountMeta {
                        pubkey: ctx.accounts.hand.key(),
                        is_signer: false,
                        is_writable: true,
                    },
                    SerializableAccountMeta {
                        pubkey: ctx.accounts.roll.key(),
                        is_signer: false,
                        is_writable: true,
                    },
                ]),
                callback_args: Some(nonce.to_le_bytes().to_vec()),
            },
            PROGRAM_IDENTITY,
        );
        ctx.accounts
            .invoke_signed_vrf(&ctx.accounts.owner.to_account_info(), &ix)?;
        Ok(())
    }

    pub fn vrf_callback_hand(
        ctx: Context<VrfCallbackHand>,
        randomness: [u8; 32],
        nonce: u64,
    ) -> Result<()> {
        let hand = &mut ctx.accounts.hand;
        require!(hand.pending_nonce == nonce, SpikeError::NoPendingRequest);
        require!(hand.fulfilled_nonce != nonce, SpikeError::AlreadyFulfilled);

        let owner = hand.owner;
        let round = hand.round;
        let mut dice = [0u8; 5];
        for i in 0..5u8 {
            dice[i as usize] = derive_die(&randomness, i);
        }
        let salt = derive_salt(&randomness, &owner);
        let hash = commitment(&dice, round, &owner, &salt);

        hand.dice = dice;
        hand.salt = salt;
        hand.fulfilled_nonce = nonce;

        let roll = &mut ctx.accounts.roll;
        roll.hand = ctx.accounts.hand.key();
        roll.owner = owner;
        roll.round = round;
        roll.dice_hash = hash;
        roll.fulfilled_nonce = nonce;
        // Deliberately no dice/salt in logs (hidden dice never leak).
        msg!(
            "VRF hand roll fulfilled: nonce={} round={} commitment={:?}",
            nonce,
            round,
            hash
        );
        Ok(())
    }

    pub fn commit_roll(ctx: Context<CommitRoll>) -> Result<()> {
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit(&[ctx.accounts.roll.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // Spike F: SPL Token 0-decimals assets, claim-once, escrow/marketplace
    // ------------------------------------------------------------------

    pub fn init_collection(ctx: Context<InitCollection>) -> Result<()> {
        let collection = &mut ctx.accounts.collection;
        collection.admin = ctx.accounts.admin.key();
        collection.total_minted = 0;
        Ok(())
    }

    pub fn create_pack_draw(
        ctx: Context<CreatePackDraw>,
        draw_id: u64,
        pack_type: u8,
        source: u8,
    ) -> Result<()> {
        let draw = &mut ctx.accounts.draw;
        draw.owner = ctx.accounts.owner.key();
        draw.draw_id = draw_id;
        draw.pack_type = pack_type;
        draw.source = source;
        draw.status = PACK_STATUS_PENDING;
        draw.vrf_nonce = 0;
        draw.fulfilled_nonce = 0;
        draw.randomness = [0u8; 32];
        draw.items = [ItemSpec::default(); 3];
        draw.mints = [Pubkey::default(); 3];
        Ok(())
    }

    /// Base-layer VRF request for a pack draw (DEFAULT_QUEUE, fee-paying base request).
    pub fn request_pack_draw(
        ctx: Context<RequestPackDraw>,
        draw_id: u64,
        nonce: u64,
    ) -> Result<()> {
        require!(
            ctx.accounts.draw.status == PACK_STATUS_PENDING,
            SpikeError::InvalidPackStatus
        );
        require!(
            nonce > ctx.accounts.draw.vrf_nonce,
            SpikeError::NonceNotIncreasing
        );
        ctx.accounts.draw.vrf_nonce = nonce;

        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: ctx.accounts.payer.key(),
                oracle_queue: ctx.accounts.oracle_queue.key(),
                callback_program_id: crate::ID,
                callback_discriminator: crate::instruction::PackVrfCallback::DISCRIMINATOR.to_vec(),
                caller_seed: caller_seed(b"packdraw", draw_id, nonce),
                accounts_metas: Some(vec![SerializableAccountMeta {
                    pubkey: ctx.accounts.draw.key(),
                    is_signer: false,
                    is_writable: true,
                }]),
                callback_args: Some(nonce.to_le_bytes().to_vec()),
            },
            PROGRAM_IDENTITY,
        );
        ctx.accounts
            .invoke_signed_vrf(&ctx.accounts.payer.to_account_info(), &ix)?;
        Ok(())
    }

    pub fn pack_vrf_callback(
        ctx: Context<PackVrfCallback>,
        randomness: [u8; 32],
        nonce: u64,
    ) -> Result<()> {
        let draw = &mut ctx.accounts.draw;
        require!(
            draw.status == PACK_STATUS_PENDING,
            SpikeError::InvalidPackStatus
        );
        require!(draw.vrf_nonce == nonce, SpikeError::NoPendingRequest);
        require!(
            draw.fulfilled_nonce != nonce,
            SpikeError::AlreadyFulfilled
        );
        draw.randomness = randomness;
        draw.items = derive_item_specs(&randomness);
        draw.fulfilled_nonce = nonce;
        draw.status = PACK_STATUS_DRAWN;
        msg!(
            "Pack VRF fulfilled: draw_id={} nonce={} items={:?}",
            draw.draw_id,
            nonce,
            draw.items
        );
        Ok(())
    }

    /// Base-layer mint of 3 SPL token assets (0 decimals, supply 1) to the draw owner.
    /// Guarded by claimed status so a second call mints nothing.
    pub fn claim_pack(ctx: Context<ClaimPack>, draw_id: u64) -> Result<()> {
        let draw = &mut ctx.accounts.draw;
        require!(
            draw.status == PACK_STATUS_DRAWN,
            SpikeError::InvalidPackStatus
        );
        let owner_key = ctx.accounts.owner.key();
        require_keys_eq!(draw.owner, owner_key, SpikeError::Unauthorized);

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

        for i in 0..3usize {
            let index_seed = [i as u8];
            let seeds: [&[u8]; 3] = [ITEM_MINT_SEED, draw_key.as_ref(), &index_seed];
            let (expected_mint, mint_bump) = Pubkey::find_program_address(&seeds, &crate::ID);
            require_keys_eq!(
                *mint_infos[i].key,
                expected_mint,
                SpikeError::InvalidAssetAccount
            );
            let expected_ata = get_associated_token_address(&owner_key, &expected_mint);
            require_keys_eq!(
                *ata_infos[i].key,
                expected_ata,
                SpikeError::InvalidAssetAccount
            );

            // Create mint account (PDA signs).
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

            // Create the owner's ATA (idempotent) and mint exactly 1 token.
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
        }

        draw.mints = [
            *mint_infos[0].key,
            *mint_infos[1].key,
            *mint_infos[2].key,
        ];
        ctx.accounts.collection.total_minted = ctx
            .accounts
            .collection
            .total_minted
            .checked_add(3)
            .ok_or(SpikeError::Unauthorized)?;
        msg!(
            "Pack claimed: draw_id={} mints={:?}",
            draw_id,
            draw.mints
        );
        Ok(())
    }

    /// Marketplace escrow: transfer 1 asset from seller to a listing-owned escrow ATA.
    pub fn list_item(ctx: Context<ListItem>, price: u64) -> Result<()> {
        require!(price > 0, SpikeError::Unauthorized);
        let listing_key = ctx.accounts.listing.key();
        let mint_key = ctx.accounts.mint.key();
        let expected_escrow = get_associated_token_address(&listing_key, &mint_key);
        require_keys_eq!(
            ctx.accounts.escrow_ata.key(),
            expected_escrow,
            SpikeError::InvalidAssetAccount
        );
        require!(
            ctx.accounts.seller_ata.amount >= 1,
            SpikeError::InsufficientTokenBalance
        );

        let listing = &mut ctx.accounts.listing;
        listing.seller = ctx.accounts.seller.key();
        listing.mint = mint_key;
        listing.price = price;
        listing.escrow = expected_escrow;
        listing.active = true;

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
        Ok(())
    }

    /// Marketplace buy: buyer pays seller in lamports; listing PDA signs the escrowed token transfer.
    pub fn buy_item(ctx: Context<BuyItem>) -> Result<()> {
        require!(ctx.accounts.listing.active, SpikeError::ListingInactive);
        require_keys_eq!(ctx.accounts.listing.mint, ctx.accounts.mint.key(), SpikeError::InvalidAssetAccount);
        require_keys_eq!(ctx.accounts.listing.escrow, ctx.accounts.escrow_ata.key(), SpikeError::InvalidAssetAccount);
        require_keys_eq!(ctx.accounts.listing.seller, ctx.accounts.seller.key(), SpikeError::Unauthorized);
        require_keys_neq!(ctx.accounts.listing.seller, ctx.accounts.buyer.key(), SpikeError::SelfBuy);
        require_keys_eq!(
            ctx.accounts.buyer_ata.key(),
            get_associated_token_address(&ctx.accounts.buyer.key(), &ctx.accounts.mint.key()),
            SpikeError::InvalidAssetAccount
        );
        let price = ctx.accounts.listing.price;

        // Pay seller atomically with the asset transfer.
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                SystemTransfer {
                    from: ctx.accounts.buyer.to_account_info(),
                    to: ctx.accounts.seller.to_account_info(),
                },
            ),
            price,
        )?;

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

        let seller_key = ctx.accounts.seller.key();
        let mint_key = ctx.accounts.mint.key();
        let signer_seeds = [
            LISTING_SEED,
            seller_key.as_ref(),
            mint_key.as_ref(),
            &[ctx.bumps.listing],
        ];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TokenTransfer {
                    from: ctx.accounts.escrow_ata.to_account_info(),
                    to: ctx.accounts.buyer_ata.to_account_info(),
                    authority: ctx.accounts.listing.to_account_info(),
                },
                &[&signer_seeds],
            ),
            1,
        )?;
        ctx.accounts.listing.active = false;
        msg!(
            "Listing bought: seller={} buyer={} mint={} price={}",
            seller_key,
            ctx.accounts.buyer.key(),
            mint_key,
            price
        );
        Ok(())
    }
}

fn caller_seed(tag: &[u8], a: u64, b: u64) -> [u8; 32] {
    let mut out = [0u8; 32];
    let n = tag.len().min(8);
    out[..n].copy_from_slice(&tag[..n]);
    out[8..16].copy_from_slice(&a.to_le_bytes());
    out[16..24].copy_from_slice(&b.to_le_bytes());
    out
}

fn sha256v(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    hasher.finalize().into()
}

fn derive_die(randomness: &[u8; 32], index: u8) -> u8 {
    let h = sha256v(&[randomness.as_ref(), b"cupped-die-v1", &[index]]);
    let v = u32::from_le_bytes([h[0], h[1], h[2], h[3]]);
    ((v % 6) + 1) as u8
}

fn derive_salt(randomness: &[u8; 32], owner: &Pubkey) -> [u8; 16] {
    let h = sha256v(&[randomness.as_ref(), b"cupped-salt-v1", owner.as_ref()]);
    let mut salt = [0u8; 16];
    salt.copy_from_slice(&h[..16]);
    salt
}

/// Commitment layout shared with the TS client:
/// sha256(dice[5] || round_le_u64 || owner_pubkey || salt[16]).
fn commitment(dice: &[u8; 5], round: u64, owner: &Pubkey, salt: &[u8; 16]) -> [u8; 32] {
    let round_le = round.to_le_bytes();
    sha256v(&[dice.as_ref(), &round_le, owner.as_ref(), salt.as_ref()])
}

fn derive_item_specs(randomness: &[u8; 32]) -> [ItemSpec; 3] {
    let mut specs = [ItemSpec::default(); 3];
    for i in 0..3u8 {
        let h = sha256v(&[randomness.as_ref(), b"cupped-item-v1", &[i]]);
        let slot = h[0] % 2;
        let roll = u16::from_le_bytes([h[1], h[2]]) % 100;
        let rarity = if roll < 60 {
            0
        } else if roll < 85 {
            1
        } else if roll < 95 {
            2
        } else {
            3
        };
        let mut seed = [0u8; 8];
        seed.copy_from_slice(&h[3..11]);
        specs[i as usize] = ItemSpec { slot, rarity, seed };
    }
    specs
}

// ----------------------------------------------------------------------
// Account contexts
// ----------------------------------------------------------------------

#[derive(Accounts)]
pub struct InitToy<'info> {
    #[account(
        init,
        payer = authority,
        space = 8 + Toy::SIZE,
        seeds = [TOY_SEED, authority.key().as_ref()],
        bump
    )]
    pub toy: Account<'info, Toy>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitLeaderboard<'info> {
    #[account(
        init,
        payer = payer,
        space = 8 + Leaderboard::SIZE,
        seeds = [LEADERBOARD_SEED],
        bump
    )]
    pub leaderboard: Account<'info, Leaderboard>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct IncrementToy<'info> {
    #[account(mut, seeds = [TOY_SEED, toy.authority.as_ref()], bump, constraint = toy.authority == authority.key())]
    pub toy: Account<'info, Toy>,
    pub authority: Signer<'info>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateToy<'info> {
    pub authority: Signer<'info>,
    /// CHECK: Toy PDA to delegate
    #[account(mut, del, seeds = [TOY_SEED, authority.key().as_ref()], bump)]
    pub toy: UncheckedAccount<'info>,
    /// CHECK: optional target validator
    pub validator: Option<UncheckedAccount<'info>>,
}

#[commit]
#[derive(Accounts)]
pub struct CommitToy<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [TOY_SEED, toy.authority.as_ref()], bump)]
    pub toy: Account<'info, Toy>,
}

#[commit]
#[derive(Accounts)]
pub struct CommitToyWithAction<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [TOY_SEED, toy.authority.as_ref()], bump)]
    pub toy: Account<'info, Toy>,
    /// CHECK: leaderboard PDA, writable flag set in the action accounts list
    #[account(seeds = [LEADERBOARD_SEED], bump)]
    pub leaderboard: UncheckedAccount<'info>,
    /// CHECK: destination program for the scheduled base-layer action
    #[account(address = crate::ID)]
    pub program_id: UncheckedAccount<'info>,
}

#[action]
#[derive(Accounts)]
pub struct SettleAction<'info> {
    #[account(mut, seeds = [LEADERBOARD_SEED], bump)]
    pub leaderboard: Account<'info, Leaderboard>,
    /// CHECK: committed Toy account on the base layer; owner and data validated in the handler
    pub toy: UncheckedAccount<'info>,
    /// CHECK: program that scheduled the action
    #[account(address = crate::ID)]
    pub source_program: UncheckedAccount<'info>,
    /// CHECK: escrow authority the action was scheduled with
    pub escrow_auth: UncheckedAccount<'info>,
    /// CHECK: only the delegation program can sign for this PDA
    #[account(
        signer @ SpikeError::Unauthorized,
        address = ephemeral_rollups_sdk::pda::ephemeral_balance_pda_from_payer(
            &escrow_auth.key(),
            ACTION_ESCROW_INDEX,
        ) @ SpikeError::Unauthorized,
    )]
    pub escrow: UncheckedAccount<'info>,
}

#[commit]
#[derive(Accounts)]
pub struct UndelegateToy<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [TOY_SEED, toy.authority.as_ref()], bump)]
    pub toy: Account<'info, Toy>,
}

#[vrf]
#[derive(Accounts)]
pub struct RequestToyRoll<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [TOY_SEED, payer.key().as_ref()], bump, constraint = toy.authority == payer.key())]
    pub toy: Account<'info, Toy>,
    /// CHECK: delegated ephemeral oracle queue
    #[account(mut, address = vrf::consts::DEFAULT_EPHEMERAL_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct VrfCallbackToy<'info> {
    #[account(mut, seeds = [TOY_SEED, toy.authority.as_ref()], bump)]
    pub toy: Account<'info, Toy>,
}

// -------------------------- Hand contexts ----------------------------

#[derive(Accounts)]
pub struct InitHand<'info> {
    #[account(
        init,
        payer = owner,
        space = 8 + Hand::SIZE,
        seeds = [HAND_SEED, owner.key().as_ref()],
        bump
    )]
    pub hand: Account<'info, Hand>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitRoll<'info> {
    #[account(seeds = [HAND_SEED, owner.key().as_ref()], bump, has_one = owner)]
    pub hand: Account<'info, Hand>,
    #[account(
        init,
        payer = owner,
        space = 8 + PublicRoll::SIZE,
        seeds = [ROLL_SEED, hand.key().as_ref()],
        bump
    )]
    pub roll: Account<'info, PublicRoll>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateHand<'info> {
    pub owner: Signer<'info>,
    /// CHECK: Hand PDA to delegate
    #[account(mut, del, seeds = [HAND_SEED, owner.key().as_ref()], bump)]
    pub hand: UncheckedAccount<'info>,
    /// CHECK: optional target validator
    pub validator: Option<UncheckedAccount<'info>>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateRoll<'info> {
    pub owner: Signer<'info>,
    /// CHECK: Hand PDA
    #[account(seeds = [HAND_SEED, owner.key().as_ref()], bump)]
    pub hand: UncheckedAccount<'info>,
    /// CHECK: PublicRoll PDA to delegate
    #[account(mut, del, seeds = [ROLL_SEED, hand.key().as_ref()], bump)]
    pub roll: UncheckedAccount<'info>,
    /// CHECK: optional target validator
    pub validator: Option<UncheckedAccount<'info>>,
}

#[derive(Accounts)]
pub struct HandPermissionContext<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [HAND_SEED, owner.key().as_ref()],
        bump,
        has_one = owner
    )]
    pub hand: Account<'info, Hand>,
    /// CHECK: ephemeral permission PDA, verified by the permission program
    #[account(
        mut,
        seeds = [PERMISSION_SEED, hand.key().as_ref()],
        bump,
        seeds::program = PERMISSION_PROGRAM_ID,
    )]
    pub permission: UncheckedAccount<'info>,
    /// CHECK: Permission Program
    #[account(address = PERMISSION_PROGRAM_ID)]
    pub permission_program: UncheckedAccount<'info>,
    /// CHECK: ephemeral vault
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub ephemeral_vault: UncheckedAccount<'info>,
    /// CHECK: Magic Program
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct OwnerHand<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [HAND_SEED, owner.key().as_ref()],
        bump,
        has_one = owner
    )]
    pub hand: Account<'info, Hand>,
}

#[vrf]
#[derive(Accounts)]
pub struct RequestHandRoll<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [HAND_SEED, owner.key().as_ref()],
        bump,
        has_one = owner
    )]
    pub hand: Account<'info, Hand>,
    #[account(mut, seeds = [ROLL_SEED, hand.key().as_ref()], bump)]
    pub roll: Account<'info, PublicRoll>,
    /// CHECK: delegated ephemeral oracle queue
    #[account(mut, address = vrf::consts::DEFAULT_EPHEMERAL_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct VrfCallbackHand<'info> {
    #[account(mut, seeds = [HAND_SEED, hand.owner.as_ref()], bump)]
    pub hand: Account<'info, Hand>,
    #[account(mut, seeds = [ROLL_SEED, hand.key().as_ref()], bump)]
    pub roll: Account<'info, PublicRoll>,
}

#[commit]
#[derive(Accounts)]
pub struct CommitRoll<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [HAND_SEED, payer.key().as_ref()], bump, constraint = hand.owner == payer.key())]
    pub hand: Account<'info, Hand>,
    #[account(mut, seeds = [ROLL_SEED, hand.key().as_ref()], bump)]
    pub roll: Account<'info, PublicRoll>,
}

// ----------------------- Ownership asset contexts ---------------------

#[derive(Accounts)]
pub struct InitCollection<'info> {
    #[account(
        init,
        payer = admin,
        space = 8 + ItemCollection::SIZE,
        seeds = [COLLECTION_SEED],
        bump
    )]
    pub collection: Account<'info, ItemCollection>,
    #[account(mut)]
    pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(draw_id: u64, pack_type: u8, source: u8)]
pub struct CreatePackDraw<'info> {
    #[account(
        init,
        payer = owner,
        space = 8 + PackDraw::SIZE,
        seeds = [DRAW_SEED, owner.key().as_ref(), &draw_id.to_le_bytes()],
        bump
    )]
    pub draw: Account<'info, PackDraw>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[vrf]
#[derive(Accounts)]
#[instruction(draw_id: u64, nonce: u64)]
pub struct RequestPackDraw<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        mut,
        seeds = [DRAW_SEED, payer.key().as_ref(), &draw_id.to_le_bytes()],
        bump,
        constraint = draw.owner == payer.key()
    )]
    pub draw: Account<'info, PackDraw>,
    /// CHECK: base-layer oracle queue
    #[account(mut, address = vrf::consts::DEFAULT_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct PackVrfCallback<'info> {
    #[account(mut)]
    pub draw: Account<'info, PackDraw>,
}

#[derive(Accounts)]
#[instruction(draw_id: u64)]
pub struct ClaimPack<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [DRAW_SEED, owner.key().as_ref(), &draw_id.to_le_bytes()],
        bump,
        has_one = owner
    )]
    pub draw: Account<'info, PackDraw>,
    #[account(mut, seeds = [COLLECTION_SEED], bump)]
    pub collection: Account<'info, ItemCollection>,
    /// CHECK: PDA that signs item mints
    #[account(seeds = [MINT_AUTHORITY_SEED], bump)]
    pub mint_authority: UncheckedAccount<'info>,
    /// CHECK: item mint PDA, validated in handler
    #[account(mut)]
    pub mint_0: UncheckedAccount<'info>,
    /// CHECK: item mint PDA, validated in handler
    #[account(mut)]
    pub mint_1: UncheckedAccount<'info>,
    /// CHECK: item mint PDA, validated in handler
    #[account(mut)]
    pub mint_2: UncheckedAccount<'info>,
    /// CHECK: owner ATA, validated in handler
    #[account(mut)]
    pub ata_0: UncheckedAccount<'info>,
    /// CHECK: owner ATA, validated in handler
    #[account(mut)]
    pub ata_1: UncheckedAccount<'info>,
    /// CHECK: owner ATA, validated in handler
    #[account(mut)]
    pub ata_2: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ListItem<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        constraint = seller_ata.mint == mint.key() @ SpikeError::InvalidAssetAccount,
        constraint = seller_ata.owner == seller.key() @ SpikeError::Unauthorized
    )]
    pub seller_ata: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = seller,
        space = 8 + Listing::SIZE,
        seeds = [LISTING_SEED, seller.key().as_ref(), mint.key().as_ref()],
        bump
    )]
    pub listing: Account<'info, Listing>,
    /// CHECK: escrow ATA owned by the listing PDA, validated in handler
    #[account(mut)]
    pub escrow_ata: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct BuyItem<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    /// CHECK: receives SOL; validated against listing.seller in handler
    #[account(mut)]
    pub seller: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [LISTING_SEED, seller.key().as_ref(), mint.key().as_ref()],
        bump,
        constraint = listing.seller == seller.key() @ SpikeError::Unauthorized
    )]
    pub listing: Account<'info, Listing>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        constraint = escrow_ata.mint == mint.key() @ SpikeError::InvalidAssetAccount,
        constraint = escrow_ata.owner == listing.key() @ SpikeError::InvalidAssetAccount
    )]
    pub escrow_ata: Account<'info, TokenAccount>,
    /// CHECK: buyer ATA, validated/created in handler
    #[account(mut)]
    pub buyer_ata: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}
