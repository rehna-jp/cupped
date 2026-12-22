// Rust mirror of the shared rules contract (packages/rules, TypeScript source of truth).
// Errors use the exact stable RulesErrorCode strings from packages/rules/src/errors.ts.
// The host test module below replays every golden vector in packages/rules/vectors/*.json.

use sha2::{Digest, Sha256};

pub const MAX_PLAYERS: usize = 6;
pub const MIN_PLAYERS: usize = 2;
pub const START_DICE: u8 = 5;
pub const DICE_SIDES: u8 = 6;
pub const MIN_FACE: u8 = 1;
pub const MAX_FACE: u8 = 6;
pub const MAX_CONSECUTIVE_TIMEOUTS: u8 = 2;
pub const MAX_TOTAL_DICE: u8 = (MAX_PLAYERS as u8) * START_DICE;
pub const BPS_DENOMINATOR: u64 = 10_000;
pub const SALT_BYTES: usize = 16;
pub const SEED_BYTES: usize = 8;

pub const DOMAIN_HAND_DICE: &[u8] = b"cupped-die-v2";
pub const DOMAIN_HAND_SALT: &[u8] = b"cupped-salt-v2";
pub const DOMAIN_ITEM: &[u8] = b"cupped-item-v2";
pub const DOMAIN_ITEM_ART: &[u8] = b"cupped-item-art-v1";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RulesError {
    pub code: &'static str,
}

impl RulesError {
    pub const fn new(code: &'static str) -> Self {
        Self { code }
    }
}

pub type RulesResult<T> = Result<T, RulesError>;

fn err<T>(code: &'static str) -> RulesResult<T> {
    Err(RulesError::new(code))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bid {
    pub quantity: u8,
    pub face: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PayoutMode {
    WinnerTakesAll,
    Split603010,
}

impl PayoutMode {
    pub fn as_u8(self) -> u8 {
        match self {
            PayoutMode::WinnerTakesAll => 0,
            PayoutMode::Split603010 => 1,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GameConfig {
    pub starting_dice: u8,
    pub turn_seconds: i64,
    pub fee_bps: u16,
    pub payout_mode: PayoutMode,
    pub wilds_enabled: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GameSetup {
    pub player_count: i64,
    pub starting_dice: Option<i64>,
    pub turn_seconds: Option<i64>,
    pub fee_bps: Option<i64>,
    pub payout_mode: Option<PayoutMode>,
    pub wilds_enabled: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    AwaitingRoll,
    InRound,
    Finished,
}

impl Phase {
    pub fn as_str(self) -> &'static str {
        match self {
            Phase::AwaitingRoll => "awaiting_roll",
            Phase::InRound => "in_round",
            Phase::Finished => "finished",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GameState {
    pub config: GameConfig,
    pub seat_count: u8,
    pub active: [bool; MAX_PLAYERS],
    pub dice_count: [u8; MAX_PLAYERS],
    pub timeout_streaks: [u8; MAX_PLAYERS],
    pub round: u64,
    pub starter_seat: u8,
    pub turn_seat: u8,
    pub turn_deadline: i64,
    pub phase: Phase,
    pub standing_bid: Option<Bid>,
    pub bid_seat: Option<u8>,
    pub bids_in_round: u32,
    pub elimination_order: Vec<u8>,
    pub winner_seat: Option<u8>,
    pub final_ranking: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChallengeResolution {
    pub standing_bid: Bid,
    pub actual_count: u8,
    pub bidder_wins: bool,
    pub challenge_winner_seat: u8,
    pub loser_seat: u8,
    pub loser_dice_remaining: u8,
    pub eliminated: bool,
    pub match_finished: bool,
    pub match_winner_seat: Option<u8>,
    pub next_starter_seat: Option<u8>,
    pub next_round: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TimeoutEvent {
    pub stalled_seat: u8,
    pub timeout_streak: u8,
    pub forfeited: bool,
    pub dice_remaining: u8,
    pub eliminated: bool,
    pub match_finished: bool,
    pub match_winner_seat: Option<u8>,
    pub next_starter_seat: Option<u8>,
    pub next_round: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LeaveEvent {
    pub left_seat: u8,
    pub match_finished: bool,
    pub match_winner_seat: Option<u8>,
    pub next_starter_seat: Option<u8>,
    pub next_round: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PayoutResult {
    pub total_lamports: u64,
    pub fee_lamports: u64,
    pub net_lamports: u64,
    pub payouts_lamports: [u64; MAX_PLAYERS],
}

pub fn is_strictly_higher_bid(candidate: Bid, standing: Bid) -> bool {
    if candidate.quantity > standing.quantity {
        return true;
    }
    if candidate.quantity < standing.quantity {
        return false;
    }
    candidate.face > standing.face
}

pub fn active_seats(state: &GameState) -> Vec<u8> {
    let mut out = Vec::new();
    for seat in 0..state.seat_count as usize {
        if state.active[seat] {
            out.push(seat as u8);
        }
    }
    out
}

pub fn active_count(state: &GameState) -> usize {
    active_seats(state).len()
}

pub fn total_dice_in_play(state: &GameState) -> u32 {
    let mut total = 0u32;
    for seat in 0..state.seat_count as usize {
        if state.active[seat] {
            total += state.dice_count[seat] as u32;
        }
    }
    total
}

pub fn next_active_seat(state: &GameState, from_seat: u8) -> RulesResult<u8> {
    let n = state.seat_count as usize;
    for step in 1..=n {
        let seat = ((from_seat as usize) + step) % n;
        if state.active[seat] {
            return Ok(seat as u8);
        }
    }
    err("INVALID_SEAT")
}

pub fn validate_now(now_sec: i64) -> RulesResult<i64> {
    if now_sec < 0 {
        return err("INVALID_CONFIG");
    }
    Ok(now_sec)
}

pub fn create_game_state(setup: GameSetup) -> RulesResult<GameState> {
    let player_count = setup.player_count;
    if player_count < MIN_PLAYERS as i64 || player_count > MAX_PLAYERS as i64 {
        return err("INVALID_CONFIG");
    }
    let starting_dice = setup.starting_dice.unwrap_or(START_DICE as i64);
    if starting_dice < 1 || starting_dice > START_DICE as i64 {
        return err("INVALID_CONFIG");
    }
    let turn_seconds = setup.turn_seconds.unwrap_or(20);
    if turn_seconds < 1 || turn_seconds > 3600 {
        return err("INVALID_CONFIG");
    }
    let fee_bps = setup.fee_bps.unwrap_or(250);
    if fee_bps < 0 || fee_bps > BPS_DENOMINATOR as i64 {
        return err("INVALID_CONFIG");
    }
    let payout_mode = setup.payout_mode.unwrap_or(PayoutMode::WinnerTakesAll);
    if payout_mode == PayoutMode::Split603010 && player_count < 4 {
        return err("INVALID_CONFIG");
    }
    if setup.wilds_enabled.unwrap_or(false) {
        return err("UNSUPPORTED_WILDS");
    }

    let config = GameConfig {
        starting_dice: starting_dice as u8,
        turn_seconds,
        fee_bps: fee_bps as u16,
        payout_mode,
        wilds_enabled: false,
    };
    let mut active = [false; MAX_PLAYERS];
    let mut dice_count = [0u8; MAX_PLAYERS];
    for seat in 0..player_count as usize {
        active[seat] = true;
        dice_count[seat] = starting_dice as u8;
    }
    Ok(GameState {
        config,
        seat_count: player_count as u8,
        active,
        dice_count,
        timeout_streaks: [0; MAX_PLAYERS],
        round: 0,
        starter_seat: 0,
        turn_seat: 0,
        turn_deadline: 0,
        phase: Phase::AwaitingRoll,
        standing_bid: None,
        bid_seat: None,
        bids_in_round: 0,
        elimination_order: Vec::new(),
        winner_seat: None,
        final_ranking: Vec::new(),
    })
}

fn finalize_match(state: &mut GameState, winner_seat: u8) {
    state.phase = Phase::Finished;
    state.winner_seat = Some(winner_seat);
    let mut ranking = vec![winner_seat];
    ranking.extend(state.elimination_order.iter().rev().copied());
    state.final_ranking = ranking;
    state.turn_seat = winner_seat;
    state.starter_seat = winner_seat;
    state.turn_deadline = 0;
    state.standing_bid = None;
    state.bid_seat = None;
}

fn enter_awaiting_roll(state: &mut GameState, next_starter: u8) {
    state.phase = Phase::AwaitingRoll;
    state.starter_seat = next_starter;
    state.turn_seat = next_starter;
    state.turn_deadline = 0;
    state.standing_bid = None;
    state.bid_seat = None;
    state.bids_in_round = 0;
}

fn require_seat_in_match(state: &GameState, seat: i64) -> RulesResult<u8> {
    if seat < 0 || seat >= state.seat_count as i64 {
        return err("INVALID_SEAT");
    }
    Ok(seat as u8)
}

pub fn start_round(state: &GameState, now_sec: i64) -> RulesResult<GameState> {
    if state.phase == Phase::Finished {
        return err("MATCH_FINISHED");
    }
    if state.phase == Phase::InRound {
        return err("ROUND_ALREADY_STARTED");
    }
    let now = validate_now(now_sec)?;
    let mut next = state.clone();
    if !next.active[next.starter_seat as usize] {
        next.starter_seat = next_active_seat(&next, next.starter_seat)?;
    }
    next.round += 1;
    next.phase = Phase::InRound;
    next.turn_seat = next.starter_seat;
    next.turn_deadline = now
        .checked_add(next.config.turn_seconds)
        .ok_or(RulesError::new("INVALID_CONFIG"))?;
    next.standing_bid = None;
    next.bid_seat = None;
    next.bids_in_round = 0;
    Ok(next)
}

pub fn validate_bid(
    bid: Bid,
    total_dice: u32,
    standing: Option<Bid>,
) -> RulesResult<Bid> {
    if bid.quantity < 1 || bid.quantity as u32 > total_dice || bid.face < MIN_FACE || bid.face > MAX_FACE {
        return err("BID_OUT_OF_BOUNDS");
    }
    if let Some(s) = standing {
        if !is_strictly_higher_bid(bid, s) {
            return err("BID_NOT_HIGHER");
        }
    }
    Ok(bid)
}

pub fn apply_bid(
    state: &GameState,
    seat: i64,
    bid: Bid,
    now_sec: i64,
) -> RulesResult<GameState> {
    if state.phase == Phase::Finished {
        return err("MATCH_FINISHED");
    }
    if state.phase != Phase::InRound {
        return err("ROUND_NOT_STARTED");
    }
    let now = validate_now(now_sec)?;
    let seat = require_seat_in_match(state, seat)?;
    if !state.active[seat as usize] {
        return err("SEAT_INACTIVE");
    }
    if seat != state.turn_seat {
        return err("NOT_YOUR_TURN");
    }
    if now >= state.turn_deadline {
        return err("TURN_EXPIRED");
    }
    let validated = validate_bid(bid, total_dice_in_play(state), state.standing_bid)?;
    let mut next = state.clone();
    next.standing_bid = Some(validated);
    next.bid_seat = Some(seat);
    next.bids_in_round += 1;
    next.timeout_streaks[seat as usize] = 0;
    next.turn_seat = next_active_seat(&next, seat)?;
    next.turn_deadline = now
        .checked_add(next.config.turn_seconds)
        .ok_or(RulesError::new("INVALID_CONFIG"))?;
    Ok(next)
}

pub fn validate_revealed_hands(
    state: &GameState,
    revealed_hands: &[Vec<u8>; MAX_PLAYERS],
) -> RulesResult<[Vec<u8>; MAX_PLAYERS]> {
    for seat in 0..MAX_PLAYERS {
        let hand = &revealed_hands[seat];
        if state.active[seat] {
            if hand.len() != state.dice_count[seat] as usize {
                return err("INVALID_REVEAL");
            }
        } else if !hand.is_empty() {
            return err("INVALID_REVEAL");
        }
        for die in hand {
            if *die < MIN_FACE || *die > MAX_FACE {
                return err("INVALID_REVEAL");
            }
        }
    }
    Ok(revealed_hands.clone())
}

pub fn apply_challenge(
    state: &GameState,
    challenger_seat: i64,
    revealed_hands: &[Vec<u8>; MAX_PLAYERS],
    now_sec: i64,
) -> RulesResult<(GameState, ChallengeResolution)> {
    if state.phase == Phase::Finished {
        return err("MATCH_FINISHED");
    }
    if state.phase != Phase::InRound {
        return err("ROUND_NOT_STARTED");
    }
    let now = validate_now(now_sec)?;
    let challenger = require_seat_in_match(state, challenger_seat)?;
    if !state.active[challenger as usize] {
        return err("SEAT_INACTIVE");
    }
    if challenger != state.turn_seat {
        return err("NOT_YOUR_TURN");
    }
    if now >= state.turn_deadline {
        return err("TURN_EXPIRED");
    }
    let standing_bid = match state.standing_bid {
        Some(b) => b,
        None => return err("CHALLENGE_NOT_ALLOWED"),
    };
    let bid_seat = match state.bid_seat {
        Some(s) => s,
        None => return err("CHALLENGE_NOT_ALLOWED"),
    };
    if challenger == bid_seat {
        return err("CANNOT_CHALLENGE_OWN_BID");
    }
    let hands = validate_revealed_hands(state, revealed_hands)?;
    let mut actual_count: u8 = 0;
    for seat in active_seats(state) {
        for die in &hands[seat as usize] {
            if *die == standing_bid.face {
                actual_count += 1;
            }
        }
    }
    let bidder_wins = actual_count >= standing_bid.quantity;
    let challenge_winner_seat = if bidder_wins { bid_seat } else { challenger };
    let loser_seat = if bidder_wins { challenger } else { bid_seat };

    let mut next = state.clone();
    next.timeout_streaks[challenger as usize] = 0;
    next.dice_count[loser_seat as usize] = next.dice_count[loser_seat as usize].saturating_sub(1);
    let eliminated = next.dice_count[loser_seat as usize] == 0;
    if eliminated {
        next.active[loser_seat as usize] = false;
        next.timeout_streaks[loser_seat as usize] = 0;
        next.elimination_order.push(loser_seat);
    }

    let remaining = active_seats(&next);
    let mut match_finished = false;
    let mut match_winner_seat = None;
    let mut next_starter_seat = None;
    let mut next_round = None;
    if remaining.len() <= 1 {
        match_finished = true;
        let winner = remaining.first().copied().unwrap_or(challenge_winner_seat);
        match_winner_seat = Some(winner);
        finalize_match(&mut next, winner);
    } else {
        let starter = if next.active[loser_seat as usize] {
            loser_seat
        } else {
            next_active_seat(&next, loser_seat)?
        };
        next_starter_seat = Some(starter);
        next_round = Some(next.round + 1);
        enter_awaiting_roll(&mut next, starter);
    }
    let resolution = ChallengeResolution {
        standing_bid,
        actual_count,
        bidder_wins,
        challenge_winner_seat,
        loser_seat,
        loser_dice_remaining: next.dice_count[loser_seat as usize],
        eliminated,
        match_finished,
        match_winner_seat,
        next_starter_seat,
        next_round,
    };
    Ok((next, resolution))
}

pub fn apply_timeout(
    state: &GameState,
    now_sec: i64,
) -> RulesResult<(GameState, TimeoutEvent)> {
    if state.phase == Phase::Finished {
        return err("MATCH_FINISHED");
    }
    if state.phase != Phase::InRound {
        return err("NOT_IN_ROUND");
    }
    let now = validate_now(now_sec)?;
    if now < state.turn_deadline {
        return err("TIMEOUT_NOT_DUE");
    }
    let mut next = state.clone();
    let stalled_seat = next.turn_seat;
    let timeout_streak = next.timeout_streaks[stalled_seat as usize] + 1;
    let forfeited = timeout_streak >= MAX_CONSECUTIVE_TIMEOUTS;
    if forfeited {
        next.dice_count[stalled_seat as usize] = 0;
    } else {
        next.dice_count[stalled_seat as usize] =
            next.dice_count[stalled_seat as usize].saturating_sub(1);
    }
    let dice_remaining = next.dice_count[stalled_seat as usize];
    let eliminated = forfeited || dice_remaining == 0;
    if eliminated {
        next.active[stalled_seat as usize] = false;
        next.timeout_streaks[stalled_seat as usize] = 0;
        next.elimination_order.push(stalled_seat);
    } else {
        next.timeout_streaks[stalled_seat as usize] = timeout_streak;
    }
    let remaining = active_seats(&next);
    let mut match_finished = false;
    let mut match_winner_seat = None;
    let mut next_starter_seat = None;
    let mut next_round = None;
    if remaining.len() <= 1 {
        match_finished = true;
        let winner = remaining.first().copied().unwrap_or(stalled_seat);
        match_winner_seat = Some(winner);
        finalize_match(&mut next, winner);
    } else {
        let starter = if next.active[stalled_seat as usize] {
            stalled_seat
        } else {
            next_active_seat(&next, stalled_seat)?
        };
        next_starter_seat = Some(starter);
        next_round = Some(next.round + 1);
        enter_awaiting_roll(&mut next, starter);
    }
    let event = TimeoutEvent {
        stalled_seat,
        timeout_streak,
        forfeited,
        dice_remaining,
        eliminated,
        match_finished,
        match_winner_seat,
        next_starter_seat,
        next_round,
    };
    Ok((next, event))
}

pub fn apply_leave(state: &GameState, seat: i64) -> RulesResult<(GameState, LeaveEvent)> {
    if state.phase == Phase::Finished {
        return err("MATCH_FINISHED");
    }
    let seat = require_seat_in_match(state, seat)?;
    if !state.active[seat as usize] {
        return err("SEAT_INACTIVE");
    }
    let mut next = state.clone();
    next.active[seat as usize] = false;
    next.dice_count[seat as usize] = 0;
    next.timeout_streaks[seat as usize] = 0;
    next.elimination_order.push(seat);
    let remaining = active_seats(&next);
    let mut match_finished = false;
    let mut match_winner_seat = None;
    let mut next_starter_seat = None;
    let mut next_round = None;
    if remaining.len() <= 1 {
        match_finished = true;
        if let Some(winner) = remaining.first().copied() {
            match_winner_seat = Some(winner);
            finalize_match(&mut next, winner);
        }
    } else {
        let starter = next_active_seat(&next, seat)?;
        next_starter_seat = Some(starter);
        next_round = Some(next.round + 1);
        enter_awaiting_roll(&mut next, starter);
    }
    let event = LeaveEvent {
        left_seat: seat,
        match_finished,
        match_winner_seat,
        next_starter_seat,
        next_round,
    };
    Ok((next, event))
}

pub fn compute_payout(state: &GameState, pot_lamports: u64) -> RulesResult<PayoutResult> {
    if state.phase != Phase::Finished {
        return err("MATCH_NOT_FINISHED");
    }
    let winner_seat = match state.winner_seat {
        Some(s) => s,
        None => return err("MATCH_NOT_FINISHED"),
    };
    let pot = pot_lamports as u128;
    let fee = (pot * state.config.fee_bps as u128) / BPS_DENOMINATOR as u128;
    let net = pot - fee;
    let mut payouts = [0u64; MAX_PLAYERS];
    match state.config.payout_mode {
        PayoutMode::WinnerTakesAll => {
            payouts[winner_seat as usize] = net as u64;
        }
        PayoutMode::Split603010 => {
            if state.final_ranking.len() < 3 {
                return err("INVALID_PAYOUT");
            }
            let first = (net * 6000u128) / 10_000u128;
            let second = (net * 3000u128) / 10_000u128;
            let third = net - first - second;
            payouts[state.final_ranking[0] as usize] = first as u64;
            payouts[state.final_ranking[1] as usize] = second as u64;
            payouts[state.final_ranking[2] as usize] = third as u64;
        }
    }
    Ok(PayoutResult {
        total_lamports: pot as u64,
        fee_lamports: fee as u64,
        net_lamports: net as u64,
        payouts_lamports: payouts,
    })
}

// ---------------------------------------------------------------------------
// Commitment and VRF derivation (must match packages/rules/src/commitment.ts)
// ---------------------------------------------------------------------------

pub fn sha256v(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    hasher.finalize().into()
}

pub fn compute_hand_commitment(
    dice: &[u8],
    round: u64,
    seat: u8,
    salt: &[u8; SALT_BYTES],
) -> RulesResult<[u8; 32]> {
    if seat as usize >= MAX_PLAYERS {
        return err("INVALID_SEAT");
    }
    if dice.len() > START_DICE as usize {
        return err("INVALID_REVEAL");
    }
    let mut padded = [0u8; 5];
    for (i, d) in dice.iter().enumerate() {
        if *d < MIN_FACE || *d > MAX_FACE {
            return err("INVALID_REVEAL");
        }
        padded[i] = *d;
    }
    let round_le = round.to_le_bytes();
    Ok(sha256v(&[&padded, &round_le, &[seat], salt]))
}

pub fn derive_hand_dice(
    randomness: &[u8; 32],
    round: u64,
    seat: u8,
    dice_count: u8,
) -> RulesResult<Vec<u8>> {
    if seat as usize >= MAX_PLAYERS {
        return err("INVALID_SEAT");
    }
    if dice_count > START_DICE {
        return err("INVALID_CONFIG");
    }
    let round_le = round.to_le_bytes();
    let mut dice = Vec::with_capacity(dice_count as usize);
    for die_index in 0..dice_count {
        let h = sha256v(&[DOMAIN_HAND_DICE, randomness, &round_le, &[seat, die_index]]);
        let v = u32::from_le_bytes([h[0], h[1], h[2], h[3]]);
        dice.push(((v % DICE_SIDES as u32) + 1) as u8);
    }
    Ok(dice)
}

pub fn derive_hand_salt(randomness: &[u8; 32], round: u64, seat: u8) -> RulesResult<[u8; SALT_BYTES]> {
    if seat as usize >= MAX_PLAYERS {
        return err("INVALID_SEAT");
    }
    let round_le = round.to_le_bytes();
    let h = sha256v(&[DOMAIN_HAND_SALT, randomness, &round_le, &[seat]]);
    let mut salt = [0u8; SALT_BYTES];
    salt.copy_from_slice(&h[..SALT_BYTES]);
    Ok(salt)
}

pub struct DerivedHand {
    pub dice: Vec<u8>,
    pub salt: [u8; SALT_BYTES],
    pub commitment: [u8; 32],
}

pub fn hand_from_randomness(
    randomness: &[u8; 32],
    round: u64,
    seat: u8,
    dice_count: u8,
) -> RulesResult<DerivedHand> {
    let dice = derive_hand_dice(randomness, round, seat, dice_count)?;
    let salt = derive_hand_salt(randomness, round, seat)?;
    let commitment = compute_hand_commitment(&dice, round, seat, &salt)?;
    Ok(DerivedHand {
        dice,
        salt,
        commitment,
    })
}

// ---------------------------------------------------------------------------
// Bot probability helpers (must match packages/rules/src/bot.ts)
// ---------------------------------------------------------------------------

pub fn binomial_coefficient(n: u32, k: i64) -> f64 {
    if k < 0 || k > n as i64 {
        return 0.0;
    }
    let kk = std::cmp::min(k, n as i64 - k);
    let mut result = 1.0f64;
    for i in 1..=kk {
        result = (result * (n as i64 - kk + i) as f64) / i as f64;
    }
    result
}

pub fn chance_at_least(n: u32, p: f64, k: i64) -> f64 {
    if k <= 0 {
        return 1.0;
    }
    if k > n as i64 {
        return 0.0;
    }
    if p == 0.0 {
        return 0.0;
    }
    if p == 1.0 {
        return 1.0;
    }
    let mut sum = 0.0f64;
    for i in k..=n as i64 {
        sum += binomial_coefficient(n, i) * p.powi(i as i32) * (1.0 - p).powi((n as i64 - i) as i32);
    }
    sum.clamp(0.0, 1.0)
}

pub fn probability_bid_true(
    bid: Bid,
    own_dice: &[u8],
    total_dice_in_play: u32,
) -> RulesResult<f64> {
    if bid.quantity < 1 || bid.face < MIN_FACE || bid.face > MAX_FACE {
        return err("BID_OUT_OF_BOUNDS");
    }
    if own_dice.len() > START_DICE as usize {
        return err("INVALID_CONFIG");
    }
    if total_dice_in_play < own_dice.len() as u32 || total_dice_in_play > MAX_TOTAL_DICE as u32 {
        return err("INVALID_CONFIG");
    }
    let mut own_count: i64 = 0;
    for d in own_dice {
        if *d < MIN_FACE || *d > MAX_FACE {
            return err("INVALID_CONFIG");
        }
        if *d == bid.face {
            own_count += 1;
        }
    }
    let unknown = total_dice_in_play - own_dice.len() as u32;
    let needed = bid.quantity as i64 - own_count;
    Ok(chance_at_least(unknown, 1.0 / DICE_SIDES as f64, needed))
}

pub fn probability_bid_false(
    bid: Bid,
    own_dice: &[u8],
    total_dice_in_play: u32,
) -> RulesResult<f64> {
    Ok(1.0 - probability_bid_true(bid, own_dice, total_dice_in_play)?)
}

// ---------------------------------------------------------------------------
// Pack draws and item visuals (must match packOdds.ts / itemGenerator.ts)
// ---------------------------------------------------------------------------

pub const PACK_TYPE_STANDARD: u8 = 0;
pub const PACK_TYPE_PREMIUM: u8 = 1;
pub const PACK_TYPE_BOT_BOUNTY: u8 = 2;
pub const PACK_SIZE: usize = 3;
pub const ITEM_SLOT_CUP: u8 = 0;
pub const ITEM_SLOT_DICE_SET: u8 = 1;

pub const PACK_ODDS_BPS: [[[u16; 4]; PACK_SIZE]; 3] = [
    // Standard: Common 70%, Rare 22%, Epic 7%, Legendary 1%; slot 2 guaranteed Rare+
    [
        [7000, 2200, 700, 100],
        [7000, 2200, 700, 100],
        [0, 7333, 2333, 334],
    ],
    // Premium
    [
        [5000, 3000, 1500, 500],
        [5000, 3000, 1500, 500],
        [0, 6000, 3000, 1000],
    ],
    // Bot Bounty
    [
        [4000, 3600, 1800, 600],
        [4000, 3600, 1800, 600],
        [0, 6000, 3000, 1000],
    ],
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ItemSpec {
    pub slot: u8,
    pub rarity: u8,
    pub seed: [u8; SEED_BYTES],
}

pub fn pack_odds_sum_to_denominator(odds: &[[u16; 4]]) -> bool {
    for slot_odds in odds {
        let sum: u32 = slot_odds.iter().map(|w| *w as u32).sum();
        if sum != BPS_DENOMINATOR as u32 {
            return false;
        }
    }
    true
}

pub fn draw_pack(pack_type: u8, randomness: &[u8; 32]) -> RulesResult<[ItemSpec; PACK_SIZE]> {
    if pack_type as usize >= PACK_ODDS_BPS.len() {
        return err("INVALID_CONFIG");
    }
    draw_pack_with_odds(pack_type, randomness, &PACK_ODDS_BPS[pack_type as usize])
}

/// Same draw contract as `draw_pack`, but with odds supplied by the on-chain PackConfig so
/// the UI, program draw and verification all read one config source. Odds must sum to 10000
/// bps per slot and `pack_type` must be a known pack type (it is part of the hash domain).
pub fn draw_pack_with_odds(
    pack_type: u8,
    randomness: &[u8; 32],
    odds: &[[u16; 4]; PACK_SIZE],
) -> RulesResult<[ItemSpec; PACK_SIZE]> {
    if pack_type as usize >= PACK_ODDS_BPS.len() {
        return err("INVALID_CONFIG");
    }
    if !pack_odds_sum_to_denominator(odds) {
        return err("INVALID_CONFIG");
    }
    let mut items = [ItemSpec {
        slot: 0,
        rarity: 0,
        seed: [0u8; SEED_BYTES],
    }; PACK_SIZE];
    for pack_slot in 0..PACK_SIZE {
        let h = sha256v(&[randomness, DOMAIN_ITEM, &[pack_type, pack_slot as u8]]);
        let roll = u32::from_le_bytes([h[0], h[1], h[2], h[3]]) % (BPS_DENOMINATOR as u32);
        let weights = &odds[pack_slot];
        let mut cumulative: u32 = 0;
        let mut rarity: u8 = 0;
        for (r, weight) in weights.iter().enumerate() {
            cumulative += *weight as u32;
            if roll < cumulative {
                rarity = r as u8;
                break;
            }
        }
        let slot = if h[12] % 2 == 0 {
            ITEM_SLOT_CUP
        } else {
            ITEM_SLOT_DICE_SET
        };
        let mut seed = [0u8; SEED_BYTES];
        seed.copy_from_slice(&h[4..4 + SEED_BYTES]);
        items[pack_slot] = ItemSpec { slot, rarity, seed };
    }
    Ok(items)
}

pub const ADJECTIVES: [&str; 16] = [
    "Gilded",
    "Obsidian",
    "Velvet",
    "Neon",
    "Frosted",
    "Molten",
    "Cobalt",
    "Crimson",
    "Jade",
    "Ivory",
    "Amber",
    "Midnight",
    "Astral",
    "Solar",
    "Phantom",
    "Prismatic",
];

pub const NOUNS: [&str; 16] = [
    "Chalice",
    "Goblet",
    "Tumbler",
    "Cup",
    "Die",
    "Dice Set",
    "Shaker",
    "Tower",
    "Reliquary",
    "Flagon",
    "Horn",
    "Vessel",
    "Orb",
    "Censer",
    "Crucible",
    "Totem",
];

pub struct Palette {
    pub background: &'static str,
    pub primary: &'static str,
    pub secondary: &'static str,
    pub accent: &'static str,
    pub glow: &'static str,
}

pub const PALETTES: [Palette; 12] = [
    Palette { background: "#12081f", primary: "#7c3aed", secondary: "#c4b5fd", accent: "#fbbf24", glow: "#a855f7" },
    Palette { background: "#08131f", primary: "#0ea5e9", secondary: "#7dd3fc", accent: "#f472b6", glow: "#38bdf8" },
    Palette { background: "#1a0a0a", primary: "#dc2626", secondary: "#fca5a5", accent: "#fde047", glow: "#ef4444" },
    Palette { background: "#06140e", primary: "#10b981", secondary: "#6ee7b7", accent: "#f59e0b", glow: "#34d399" },
    Palette { background: "#14100a", primary: "#d97706", secondary: "#fcd34d", accent: "#f43f5e", glow: "#fbbf24" },
    Palette { background: "#0b0b12", primary: "#64748b", secondary: "#cbd5e1", accent: "#22d3ee", glow: "#94a3b8" },
    Palette { background: "#1b0f17", primary: "#db2777", secondary: "#f9a8d4", accent: "#facc15", glow: "#ec4899" },
    Palette { background: "#0a1420", primary: "#2563eb", secondary: "#93c5fd", accent: "#4ade80", glow: "#60a5fa" },
    Palette { background: "#15120b", primary: "#eab308", secondary: "#fef08a", accent: "#fb7185", glow: "#facc15" },
    Palette { background: "#0f1a14", primary: "#059669", secondary: "#a7f3d0", accent: "#f97316", glow: "#10b981" },
    Palette { background: "#160b1f", primary: "#9333ea", secondary: "#e9d5ff", accent: "#22d3ee", glow: "#c084fc" },
    Palette { background: "#1f0b0f", primary: "#e11d48", secondary: "#fecdd3", accent: "#fbbf24", glow: "#fb7185" },
];

pub const PATTERNS: [&str; 12] = [
    "stripes",
    "checker",
    "dots",
    "waves",
    "diamonds",
    "stars",
    "rings",
    "zigzag",
    "mosaic",
    "scales",
    "crescent",
    "grid",
];

pub struct ItemVisual {
    pub seed: [u8; SEED_BYTES],
    pub adjective_index: u8,
    pub noun_index: u8,
    pub palette_index: u8,
    pub pattern_index: u8,
    pub name: String,
}

pub fn generate_item_visual(seed: &[u8; SEED_BYTES]) -> ItemVisual {
    let h = sha256v(&[DOMAIN_ITEM_ART, seed]);
    let adjective_index = (u32_le_at(&h, 0) % ADJECTIVES.len() as u32) as u8;
    let noun_index = (u32_le_at(&h, 4) % NOUNS.len() as u32) as u8;
    let palette_index = (u32_le_at(&h, 8) % PALETTES.len() as u32) as u8;
    let pattern_index = (u32_le_at(&h, 12) % PATTERNS.len() as u32) as u8;
    let name = format!(
        "{} {}",
        ADJECTIVES[adjective_index as usize], NOUNS[noun_index as usize]
    );
    ItemVisual {
        seed: *seed,
        adjective_index,
        noun_index,
        palette_index,
        pattern_index,
        name,
    }
}

fn u32_le_at(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

// ---------------------------------------------------------------------------
// Host tests: replay all shared JSON vectors
// ---------------------------------------------------------------------------

#[cfg(test)]
mod vector_tests {
    use super::*;
    use serde_json::{json, Value};

    fn decode_hex(s: &str) -> Vec<u8> {
        assert!(s.len() % 2 == 0);
        (0..s.len() / 2)
            .map(|i| u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).unwrap())
            .collect()
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{:02x}", b)).collect()
    }

    fn fixed_bytes<const N: usize>(s: &str) -> [u8; N] {
        let v = decode_hex(s);
        assert_eq!(v.len(), N, "hex length for {}", s);
        let mut out = [0u8; N];
        out.copy_from_slice(&v);
        out
    }

    fn parse_payout_mode(s: &str) -> Option<PayoutMode> {
        match s {
            "winner_takes_all" => Some(PayoutMode::WinnerTakesAll),
            "split_60_30_10" => Some(PayoutMode::Split603010),
            _ => None,
        }
    }

    fn parse_setup(v: &Value) -> GameSetup {
        let setup = &v["setup"];
        GameSetup {
            player_count: setup["playerCount"].as_i64().unwrap_or(-1),
            starting_dice: setup.get("startingDice").and_then(|x| x.as_i64()),
            turn_seconds: setup.get("turnSeconds").and_then(|x| x.as_i64()),
            fee_bps: setup.get("feeBps").and_then(|x| x.as_i64()),
            payout_mode: setup
                .get("payoutMode")
                .and_then(|x| x.as_str())
                .and_then(parse_payout_mode),
            wilds_enabled: setup.get("wildsEnabled").and_then(|x| x.as_bool()),
        }
    }

    fn parse_bid(v: &Value) -> Bid {
        Bid {
            quantity: v["quantity"].as_u64().unwrap_or(0) as u8,
            face: v["face"].as_u64().unwrap_or(0) as u8,
        }
    }

    fn parse_reveal(v: &Value) -> [Vec<u8>; MAX_PLAYERS] {
        let arr = v.as_array().expect("revealedHands array");
        let mut out: [Vec<u8>; MAX_PLAYERS] = Default::default();
        for (seat, hand) in arr.iter().take(MAX_PLAYERS).enumerate() {
            out[seat] = hand
                .as_array()
                .expect("hand array")
                .iter()
                .map(|d| d.as_u64().unwrap_or(99) as u8)
                .collect();
        }
        out
    }

    fn state_to_json(s: &GameState) -> Value {
        json!({
            "config": {
                "startingDice": s.config.starting_dice,
                "turnSeconds": s.config.turn_seconds,
                "feeBps": s.config.fee_bps,
                "payoutMode": match s.config.payout_mode {
                    PayoutMode::WinnerTakesAll => "winner_takes_all",
                    PayoutMode::Split603010 => "split_60_30_10",
                },
                "wildsEnabled": s.config.wilds_enabled,
            },
            "seatCount": s.seat_count,
            "active": s.active,
            "diceCount": s.dice_count,
            "timeoutStreaks": s.timeout_streaks,
            "round": s.round,
            "starterSeat": s.starter_seat,
            "turnSeat": s.turn_seat,
            "turnDeadline": s.turn_deadline,
            "phase": s.phase.as_str(),
            "standingBid": s.standing_bid.map(|b| json!({"quantity": b.quantity, "face": b.face})),
            "bidSeat": s.bid_seat,
            "bidsInRound": s.bids_in_round,
            "eliminationOrder": s.elimination_order,
            "winnerSeat": s.winner_seat,
            "finalRanking": s.final_ranking,
        })
    }

    fn opt_u8(v: Option<u8>) -> Value {
        match v {
            Some(x) => json!(x),
            None => Value::Null,
        }
    }

    fn opt_u64(v: Option<u64>) -> Value {
        match v {
            Some(x) => json!(x),
            None => Value::Null,
        }
    }

    fn resolution_to_json(r: &ChallengeResolution) -> Value {
        json!({
            "standingBid": {"quantity": r.standing_bid.quantity, "face": r.standing_bid.face},
            "actualCount": r.actual_count,
            "bidderWins": r.bidder_wins,
            "challengeWinnerSeat": r.challenge_winner_seat,
            "loserSeat": r.loser_seat,
            "loserDiceRemaining": r.loser_dice_remaining,
            "eliminated": r.eliminated,
            "matchFinished": r.match_finished,
            "matchWinnerSeat": opt_u8(r.match_winner_seat),
            "nextStarterSeat": opt_u8(r.next_starter_seat),
            "nextRound": opt_u64(r.next_round),
        })
    }

    fn timeout_to_json(e: &TimeoutEvent) -> Value {
        json!({
            "stalledSeat": e.stalled_seat,
            "timeoutStreak": e.timeout_streak,
            "forfeited": e.forfeited,
            "diceRemaining": e.dice_remaining,
            "eliminated": e.eliminated,
            "matchFinished": e.match_finished,
            "matchWinnerSeat": opt_u8(e.match_winner_seat),
            "nextStarterSeat": opt_u8(e.next_starter_seat),
            "nextRound": opt_u64(e.next_round),
        })
    }

    fn leave_to_json(e: &LeaveEvent) -> Value {
        json!({
            "leftSeat": e.left_seat,
            "matchFinished": e.match_finished,
            "matchWinnerSeat": opt_u8(e.match_winner_seat),
            "nextStarterSeat": opt_u8(e.next_starter_seat),
            "nextRound": opt_u64(e.next_round),
        })
    }

    fn payout_to_json(p: &PayoutResult) -> Value {
        json!({
            "totalLamports": p.total_lamports,
            "feeLamports": p.fee_lamports,
            "netLamports": p.net_lamports,
            "payoutsLamports": p.payouts_lamports,
        })
    }

    enum OpOut {
        State(GameState),
        Challenge(GameState, ChallengeResolution),
        Timeout(GameState, TimeoutEvent),
        Leave(GameState, LeaveEvent),
        Payout(GameState, PayoutResult),
    }

    fn run_op(state: &GameState, op: &Value) -> RulesResult<OpOut> {
        let kind = op["op"].as_str().expect("op kind");
        match kind {
            "startRound" => {
                let now = op["now"].as_i64().unwrap_or(-1);
                Ok(OpOut::State(start_round(state, now)?))
            }
            "applyBid" => {
                let seat = op["seat"].as_i64().unwrap_or(-1);
                let bid = parse_bid(&op["bid"]);
                let now = op["now"].as_i64().unwrap_or(-1);
                Ok(OpOut::State(apply_bid(state, seat, bid, now)?))
            }
            "applyChallenge" => {
                let seat = op["seat"].as_i64().unwrap_or(-1);
                let reveal = parse_reveal(&op["revealedHands"]);
                let now = op["now"].as_i64().unwrap_or(-1);
                let (s, r) = apply_challenge(state, seat, &reveal, now)?;
                Ok(OpOut::Challenge(s, r))
            }
            "applyTimeout" => {
                let now = op["now"].as_i64().unwrap_or(-1);
                let (s, e) = apply_timeout(state, now)?;
                Ok(OpOut::Timeout(s, e))
            }
            "applyLeave" => {
                let seat = op["seat"].as_i64().unwrap_or(-1);
                let (s, e) = apply_leave(state, seat)?;
                Ok(OpOut::Leave(s, e))
            }
            "computePayout" => {
                let pot_value = &op["potLamports"];
                let pot = match pot_value.as_u64() {
                    Some(v) if pot_value.as_i64().is_some() => v,
                    _ => return err("INVALID_PAYOUT"),
                };
                let r = compute_payout(state, pot)?;
                Ok(OpOut::Payout(state.clone(), r))
            }
            _ => panic!("unknown op {}", kind),
        }
    }

    fn run_op_for_state(state: &GameState, op: &Value) -> RulesResult<GameState> {
        match run_op(state, op)? {
            OpOut::State(s) => Ok(s),
            OpOut::Challenge(s, _) => Ok(s),
            OpOut::Timeout(s, _) => Ok(s),
            OpOut::Leave(s, _) => Ok(s),
            OpOut::Payout(s, _) => Ok(s),
        }
    }

    fn op_output_to_json(out: &OpOut) -> Value {
        match out {
            OpOut::State(s) => json!({ "state": state_to_json(s) }),
            OpOut::Challenge(s, r) => {
                json!({ "state": state_to_json(s), "resolution": resolution_to_json(r) })
            }
            OpOut::Timeout(s, e) => json!({ "state": state_to_json(s), "event": timeout_to_json(e) }),
            OpOut::Leave(s, e) => json!({ "state": state_to_json(s), "event": leave_to_json(e) }),
            OpOut::Payout(s, p) => json!({ "state": state_to_json(s), "result": payout_to_json(p) }),
        }
    }

    #[test]
    fn replays_game_vectors() {
        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/rules/vectors/game-vectors.json"
        ));
        let v: Value = serde_json::from_str(raw).unwrap();

        let mut steps_count = 0;
        for scenario in v["scenarios"].as_array().unwrap() {
            let setup = parse_setup(&json!({ "setup": scenario["setup"] }));
            let mut state = create_game_state(setup)
                .unwrap_or_else(|e| panic!("{}: create failed {}", scenario["name"], e.code));
            let initial = state_to_json(&state);
            assert_eq!(
                initial, scenario["initialState"],
                "{}: initial state mismatch",
                scenario["name"]
            );
            for (i, step) in scenario["steps"].as_array().unwrap().iter().enumerate() {
                let out = run_op(&state, step).unwrap_or_else(|e| {
                    panic!("{} step {} ({}): {}", scenario["name"], i, step["op"], e.code)
                });
                let produced = op_output_to_json(&out);
                let expected_state = &step["state"];
                assert_eq!(
                    &produced["state"], expected_state,
                    "{} step {} ({}): state mismatch",
                    scenario["name"], i, step["op"]
                );
                for field in ["resolution", "event", "result"] {
                    if step.get(field).is_some() {
                        assert_eq!(
                            &produced[field], &step[field],
                            "{} step {} ({}): {} mismatch",
                            scenario["name"], i, step["op"], field
                        );
                    }
                }
                state = match out {
                    OpOut::State(s) => s,
                    OpOut::Challenge(s, _) => s,
                    OpOut::Timeout(s, _) => s,
                    OpOut::Leave(s, _) => s,
                    OpOut::Payout(s, _) => s,
                };
                steps_count += 1;
            }
        }
        assert_eq!(steps_count, 42, "game vector step count");

        for case in v["createErrors"].as_array().unwrap() {
            let setup = parse_setup(&json!({ "setup": case["setup"] }));
            let res = create_game_state(setup);
            match res {
                Ok(_) => panic!("createError {} unexpectedly succeeded", case["name"]),
                Err(e) => assert_eq!(
                    e.code, case["expectedError"].as_str().unwrap(),
                    "createError {}",
                    case["name"]
                ),
            }
        }

        for case in v["opErrors"].as_array().unwrap() {
            let setup = parse_setup(&json!({ "setup": case["setup"] }));
            let mut state = create_game_state(setup).unwrap();
            for op in case["prelude"].as_array().unwrap() {
                state = run_op_for_state(&state, op).unwrap_or_else(|e| {
                    panic!("opError {} prelude failed: {}", case["name"], e.code)
                });
            }
            match execute_failing_op(&state, &case["failingOp"]) {
                Ok(_) => panic!("opError {} unexpectedly succeeded", case["name"]),
                Err(e) => assert_eq!(
                    e.code, case["expectedError"].as_str().unwrap(),
                    "opError {}",
                    case["name"]
                ),
            }
        }
    }

    fn execute_failing_op(state: &GameState, op: &Value) -> RulesResult<GameState> {
        run_op_for_state(state, op)
    }

    #[test]
    fn replays_commitment_vectors() {
        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/rules/vectors/commitment-vectors.json"
        ));
        let v: Value = serde_json::from_str(raw).unwrap();

        for case in v["fixed"].as_array().unwrap() {
            let dice: Vec<u8> = case["dice"]
                .as_array()
                .unwrap()
                .iter()
                .map(|d| d.as_u64().unwrap() as u8)
                .collect();
            let salt = fixed_bytes::<16>(case["saltHex"].as_str().unwrap());
            let commitment = compute_hand_commitment(
                &dice,
                case["round"].as_u64().unwrap(),
                case["seat"].as_u64().unwrap() as u8,
                &salt,
            )
            .unwrap();
            assert_eq!(
                hex(&commitment),
                case["commitmentHex"].as_str().unwrap(),
                "fixed commitment {}",
                case["name"]
            );
        }

        for case in v["derived"].as_array().unwrap() {
            let randomness = fixed_bytes::<32>(case["randomness"].as_str().unwrap());
            let round = case["round"].as_u64().unwrap();
            let seat = case["seat"].as_u64().unwrap() as u8;
            let dice_count = case["diceCount"].as_u64().unwrap() as u8;
            let hand = hand_from_randomness(&randomness, round, seat, dice_count).unwrap();
            let expected_dice: Vec<u8> = case["dice"]
                .as_array()
                .unwrap()
                .iter()
                .map(|d| d.as_u64().unwrap() as u8)
                .collect();
            assert_eq!(hand.dice, expected_dice, "derived dice {}", case["name"]);
            assert_eq!(
                hex(&hand.salt),
                case["saltHex"].as_str().unwrap(),
                "derived salt {}",
                case["name"]
            );
            assert_eq!(
                hex(&hand.commitment),
                case["commitmentHex"].as_str().unwrap(),
                "derived commitment {}",
                case["name"]
            );
        }
    }

    #[test]
    fn replays_bot_vectors() {
        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/rules/vectors/bot-vectors.json"
        ));
        let v: Value = serde_json::from_str(raw).unwrap();
        let tol = 1e-12;
        for ex in v["chanceAtLeastExamples"].as_array().unwrap() {
            let n = ex["n"].as_u64().unwrap() as u32;
            let p = ex["pNumerator"].as_f64().unwrap() / ex["pDenominator"].as_f64().unwrap();
            let k = ex["k"].as_i64().unwrap();
            let expected = ex["value"].as_f64().unwrap();
            let got = chance_at_least(n, p, k);
            assert!(
                (got - expected).abs() <= tol,
                "chanceAtLeast({},{},{}) got {} expected {}",
                n,
                p,
                k,
                got,
                expected
            );
        }
        for case in v["cases"].as_array().unwrap() {
            let bid = parse_bid(&case["bid"]);
            let own: Vec<u8> = case["ownDice"]
                .as_array()
                .unwrap()
                .iter()
                .map(|d| d.as_u64().unwrap() as u8)
                .collect();
            let total = case["totalDiceInPlay"].as_u64().unwrap() as u32;
            let pt = probability_bid_true(bid, &own, total).unwrap();
            let pf = probability_bid_false(bid, &own, total).unwrap();
            assert!(
                (pt - case["probabilityTrue"].as_f64().unwrap()).abs() <= tol,
                "{} true got {}",
                case["name"],
                pt
            );
            assert!(
                (pf - case["probabilityFalse"].as_f64().unwrap()).abs() <= tol,
                "{} false got {}",
                case["name"],
                pf
            );
        }
    }

    #[test]
    fn replays_pack_vectors() {
        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/rules/vectors/pack-vectors.json"
        ));
        let v: Value = serde_json::from_str(raw).unwrap();

        for (t, pt) in v["packTypes"].as_array().unwrap().iter().enumerate() {
            assert_eq!(pt["packType"].as_u64().unwrap() as usize, t);
            let rows = pt["oddsBps"].as_array().unwrap();
            assert_eq!(rows.len(), PACK_SIZE);
            for (slot, weights) in rows.iter().enumerate() {
                for r in 0..4 {
                    assert_eq!(
                        weights[r].as_u64().unwrap() as u16,
                        PACK_ODDS_BPS[t][slot][r],
                        "odds for pack type {} slot {} rarity {}",
                        t,
                        slot,
                        r
                    );
                }
                assert_eq!(
                    weights.as_array().unwrap().len(),
                    4,
                    "pack type {} slot {} rarity count",
                    t,
                    slot
                );
            }
        }

        for draw in v["draws"].as_array().unwrap() {
            let pack_type = draw["packType"].as_u64().unwrap() as u8;
            let randomness = fixed_bytes::<32>(draw["randomness"].as_str().unwrap());
            let items = draw_pack(pack_type, &randomness).unwrap();
            let expected = draw["items"].as_array().unwrap();
            assert_eq!(expected.len(), PACK_SIZE, "{}", draw["name"]);
            for (i, want) in expected.iter().enumerate() {
                assert_eq!(want["slot"].as_u64().unwrap() as u8, items[i].slot, "{} slot {}", draw["name"], i);
                assert_eq!(
                    want["rarity"].as_u64().unwrap() as u8,
                    items[i].rarity,
                    "{} rarity {}",
                    draw["name"],
                    i
                );
                assert_eq!(
                    want["seed"].as_str().unwrap(),
                    hex(&items[i].seed),
                    "{} seed {}",
                    draw["name"],
                    i
                );
            }
        }
    }

    #[test]
    fn replays_item_vectors() {
        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/rules/vectors/item-vectors.json"
        ));
        let v: Value = serde_json::from_str(raw).unwrap();

        let vocab = &v["vocabulary"];
        let adjectives: Vec<&str> = vocab["adjectives"].as_array().unwrap().iter().map(|x| x.as_str().unwrap()).collect();
        assert_eq!(adjectives, ADJECTIVES.to_vec());
        let nouns: Vec<&str> = vocab["nouns"].as_array().unwrap().iter().map(|x| x.as_str().unwrap()).collect();
        assert_eq!(nouns, NOUNS.to_vec());
        let patterns: Vec<&str> = vocab["patterns"].as_array().unwrap().iter().map(|x| x.as_str().unwrap()).collect();
        assert_eq!(patterns, PATTERNS.to_vec());
        let palettes = vocab["palettes"].as_array().unwrap();
        assert_eq!(palettes.len(), PALETTES.len());
        for (i, p) in palettes.iter().enumerate() {
            assert_eq!(p["background"].as_str().unwrap(), PALETTES[i].background);
            assert_eq!(p["primary"].as_str().unwrap(), PALETTES[i].primary);
            assert_eq!(p["secondary"].as_str().unwrap(), PALETTES[i].secondary);
            assert_eq!(p["accent"].as_str().unwrap(), PALETTES[i].accent);
            assert_eq!(p["glow"].as_str().unwrap(), PALETTES[i].glow);
        }

        for want in v["visuals"].as_array().unwrap() {
            let seed = fixed_bytes::<8>(want["seed"].as_str().unwrap());
            let got = generate_item_visual(&seed);
            assert_eq!(want["seed"].as_str().unwrap(), hex(&got.seed));
            assert_eq!(want["adjective"].as_str().unwrap(), ADJECTIVES[got.adjective_index as usize]);
            assert_eq!(want["noun"].as_str().unwrap(), NOUNS[got.noun_index as usize]);
            assert_eq!(want["name"].as_str().unwrap(), got.name);
            assert_eq!(want["paletteIndex"].as_u64().unwrap() as u8, got.palette_index);
            assert_eq!(want["patternIndex"].as_u64().unwrap() as u8, got.pattern_index);
            assert_eq!(want["pattern"].as_str().unwrap(), PATTERNS[got.pattern_index as usize]);
            let p = &want["palette"];
            let gp = &PALETTES[got.palette_index as usize];
            assert_eq!(p["background"].as_str().unwrap(), gp.background);
            assert_eq!(p["primary"].as_str().unwrap(), gp.primary);
            assert_eq!(p["secondary"].as_str().unwrap(), gp.secondary);
            assert_eq!(p["accent"].as_str().unwrap(), gp.accent);
            assert_eq!(p["glow"].as_str().unwrap(), gp.glow);
        }
    }
}
