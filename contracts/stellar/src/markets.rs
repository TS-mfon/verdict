use crate::{
    accounts::{authorize_operator, credit, debit, with_operator_limit},
    amm,
    state::{self, add, load_market, positive, read, sub, write, zero_hash, Key, MarketState},
    Market, MarketError, MarketKind, Outcome, Position, PredictionMarket, PredictionMarketArgs,
    PredictionMarketClient, Side,
};
use soroban_sdk::{
    contractevent, contractimpl, Address, BytesN, Env, IntoVal, TryFromVal, Val, Vec, I256,
};

const MAX_MARKET_TIMESTAMP: u64 = 253_402_300_799;

#[contractevent(topics = ["mkt_new"], data_format = "single-value")]
pub struct MarketCreated {
    #[topic]
    pub market_id: u64,
    pub market: Market,
}

#[contractevent(topics = ["mkt_set"], data_format = "single-value")]
pub struct MarketSettled {
    #[topic]
    pub market_id: u64,
    pub market: Market,
}

#[contractimpl]
impl PredictionMarket {
    pub fn create_market(
        env: Env,
        terms_hash: BytesN<32>,
        closes_at: u64,
        resolves_at: u64,
        resolve_by: u64,
        kind: MarketKind,
        seed: i128,
    ) -> Result<u64, MarketError> {
        let creator = state::config(&env).curator;
        creator.require_auth();
        if zero_hash(&terms_hash) {
            return Err(MarketError::TermsMismatch);
        }
        if env.ledger().timestamp() >= closes_at
            || closes_at > resolves_at
            || resolves_at >= resolve_by
            || resolve_by > MAX_MARKET_TIMESTAMP
        {
            return Err(MarketError::InvalidTiming);
        }
        match kind {
            MarketKind::Pooled if seed != 0 => return Err(MarketError::InvalidAmount),
            MarketKind::Pooled => (),
            MarketKind::Amm => {
                positive(seed)?;
                debit(&env, &creator, seed)?;
            }
        }
        let market_id = state::next_id(&env, Key::LastMarket)?;
        let market = Market {
            creator,
            kind,
            terms_hash,
            closes_at,
            resolves_at,
            resolve_by,
            yes_total: 0,
            no_total: 0,
            yes_reserve: seed,
            no_reserve: seed,
            collateral: seed,
            lp_claimed: false,
            outcome: None,
            genlayer_tx: None,
            evidence_hash: None,
        };
        save(
            &env,
            market_id,
            &MarketState {
                market: market.clone(),
                payout_remainder: 0,
            },
        );
        MarketCreated { market_id, market }.publish(&env);
        Ok(market_id)
    }

    pub fn market(env: Env, market_id: u64) -> Result<Market, MarketError> {
        Ok(load_market(&env, market_id)?.market)
    }

    pub fn position(env: Env, owner: Address, market_id: u64) -> Position {
        state::touch_instance(&env);
        read(&env, &Key::Position(owner, market_id)).unwrap_or_default()
    }

    pub fn stake(
        env: Env,
        owner: Address,
        market_id: u64,
        side: Side,
        amount: i128,
    ) -> Result<(), MarketError> {
        positive(amount)?;
        owner.require_auth();
        stake_inner(&env, owner, market_id, side, amount)
    }

    pub fn stake_for(
        env: Env,
        operator: Address,
        owner: Address,
        market_id: u64,
        side: Side,
        amount: i128,
    ) -> Result<(), MarketError> {
        positive(amount)?;
        let grant = authorize_operator(&env, &operator, &owner)?;
        let grant = with_operator_limit(&grant, amount)?;
        stake_inner(&env, owner.clone(), market_id, side, amount)?;
        write(&env, &Key::Operator(owner), &grant);
        Ok(())
    }

    pub fn buy(
        env: Env,
        owner: Address,
        market_id: u64,
        side: Side,
        amount: i128,
        min_shares: i128,
    ) -> Result<i128, MarketError> {
        positive(amount)?;
        owner.require_auth();
        buy_inner(&env, owner, market_id, side, amount, min_shares)
    }

    pub fn buy_for(
        env: Env,
        operator: Address,
        owner: Address,
        market_id: u64,
        side: Side,
        amount: i128,
        min_shares: i128,
    ) -> Result<i128, MarketError> {
        positive(amount)?;
        let grant = authorize_operator(&env, &operator, &owner)?;
        let grant = with_operator_limit(&grant, amount)?;
        let shares = buy_inner(&env, owner.clone(), market_id, side, amount, min_shares)?;
        write(&env, &Key::Operator(owner), &grant);
        Ok(shares)
    }

    pub fn sell(
        env: Env,
        owner: Address,
        market_id: u64,
        side: Side,
        shares: i128,
        min_amount: i128,
    ) -> Result<i128, MarketError> {
        positive(shares)?;
        owner.require_auth();
        sell_inner(&env, owner, market_id, side, shares, min_amount)
    }

    pub fn sell_for(
        env: Env,
        operator: Address,
        owner: Address,
        market_id: u64,
        side: Side,
        shares: i128,
        min_amount: i128,
    ) -> Result<i128, MarketError> {
        positive(shares)?;
        authorize_operator(&env, &operator, &owner)?;
        sell_inner(&env, owner, market_id, side, shares, min_amount)
    }

    pub fn settle_market(
        env: Env,
        market_id: u64,
        terms_hash: BytesN<32>,
        outcome: Outcome,
        genlayer_tx: BytesN<32>,
        evidence_hash: BytesN<32>,
    ) -> Result<(), MarketError> {
        state::config(&env).relayer.require_auth();
        let state = load_market(&env, market_id)?;
        unresolved(&state.market)?;
        let now = env.ledger().timestamp();
        if now < state.market.resolves_at || now >= state.market.resolve_by {
            return Err(MarketError::InvalidTiming);
        }
        if terms_hash != state.market.terms_hash {
            return Err(MarketError::TermsMismatch);
        }
        let receipt_key = Key::Receipt(genlayer_tx.clone());
        if zero_hash(&genlayer_tx)
            || zero_hash(&evidence_hash)
            || read::<u64>(&env, &receipt_key).is_some()
        {
            return Err(MarketError::InvalidReceipt);
        }
        let market = Market {
            genlayer_tx: Some(genlayer_tx),
            evidence_hash: Some(evidence_hash),
            ..state.market
        };
        finish(&env, market_id, MarketState { market, ..state }, outcome);
        write(&env, &receipt_key, &market_id);
        Ok(())
    }

    pub fn void_expired(env: Env, market_id: u64) -> Result<(), MarketError> {
        let state = load_market(&env, market_id)?;
        unresolved(&state.market)?;
        if env.ledger().timestamp() < state.market.resolve_by {
            return Err(MarketError::InvalidTiming);
        }
        finish(&env, market_id, state, Outcome::Void);
        Ok(())
    }

    pub fn claim(env: Env, owner: Address, market_id: u64) -> Result<i128, MarketError> {
        owner.require_auth();
        claim_inner(&env, owner, market_id)
    }

    pub fn claim_for(
        env: Env,
        operator: Address,
        owner: Address,
        market_id: u64,
    ) -> Result<i128, MarketError> {
        authorize_operator(&env, &operator, &owner)?;
        claim_inner(&env, owner, market_id)
    }

    pub fn claim_lp(env: Env, market_id: u64) -> Result<i128, MarketError> {
        let state = load_market(&env, market_id)?;
        if state.market.kind != MarketKind::Amm {
            return Err(MarketError::WrongMarketKind);
        }
        state.market.creator.require_auth();
        let outcome = state.market.outcome(&env).ok_or(MarketError::Unsettled)?;
        if state.market.lp_claimed {
            return Err(MarketError::AlreadyClaimed);
        }
        let (amount, payout_remainder) = amm_payout(
            state.market.yes_reserve,
            state.market.no_reserve,
            outcome,
            state.payout_remainder,
        )?;
        credit(&env, &state.market.creator, amount)?;
        let market = Market {
            collateral: sub(state.market.collateral, amount)?,
            lp_claimed: true,
            ..state.market
        };
        save(
            &env,
            market_id,
            &MarketState {
                market,
                payout_remainder,
            },
        );
        Ok(amount)
    }
}

fn stake_inner(
    env: &Env,
    owner: Address,
    market_id: u64,
    side: Side,
    amount: i128,
) -> Result<(), MarketError> {
    let state = trading_market(env, market_id, MarketKind::Pooled)?;
    debit(env, &owner, amount)?;
    change_position(env, owner, market_id, side, amount)?;
    let market = Market {
        collateral: add(state.market.collateral, amount)?,
        ..state.market
    };
    let market = match side {
        Side::Yes => Market {
            yes_total: add(market.yes_total, amount)?,
            ..market
        },
        Side::No => Market {
            no_total: add(market.no_total, amount)?,
            ..market
        },
    };
    save(env, market_id, &MarketState { market, ..state });
    Ok(())
}

fn buy_inner(
    env: &Env,
    owner: Address,
    market_id: u64,
    side: Side,
    amount: i128,
    min_shares: i128,
) -> Result<i128, MarketError> {
    let state = trading_market(env, market_id, MarketKind::Amm)?;
    let (market, shares) = amm::buy(env, state.market, side, amount, min_shares)?;
    debit(env, &owner, amount)?;
    change_position(env, owner, market_id, side, shares)?;
    save(env, market_id, &MarketState { market, ..state });
    Ok(shares)
}

fn sell_inner(
    env: &Env,
    owner: Address,
    market_id: u64,
    side: Side,
    shares: i128,
    min_amount: i128,
) -> Result<i128, MarketError> {
    let state = trading_market(env, market_id, MarketKind::Amm)?;
    change_position(env, owner.clone(), market_id, side, -shares)?;
    let (market, amount) = amm::sell(env, state.market, side, shares, min_amount)?;
    credit(env, &owner, amount)?;
    save(env, market_id, &MarketState { market, ..state });
    Ok(amount)
}

fn claim_inner(env: &Env, owner: Address, market_id: u64) -> Result<i128, MarketError> {
    let state = load_market(env, market_id)?;
    let outcome = state.market.outcome(env).ok_or(MarketError::Unsettled)?;
    let key = Key::Position(owner.clone(), market_id);
    let position: Position = read(env, &key).ok_or(MarketError::NoPosition)?;
    if position.claimed {
        return Err(MarketError::AlreadyClaimed);
    }
    let (amount, payout_remainder) = match state.market.kind {
        MarketKind::Pooled => pooled_payout(env, &state, position.yes, position.no, outcome)?,
        MarketKind::Amm => amm_payout(position.yes, position.no, outcome, state.payout_remainder)?,
    };
    let market = Market {
        collateral: sub(state.market.collateral, amount)?,
        ..state.market
    };
    save(
        env,
        market_id,
        &MarketState {
            market,
            payout_remainder,
        },
    );
    write(
        env,
        &key,
        &Position {
            claimed: true,
            ..position
        },
    );
    credit(env, &owner, amount)?;
    Ok(amount)
}

fn trading_market(env: &Env, market_id: u64, kind: MarketKind) -> Result<MarketState, MarketError> {
    let state = load_market(env, market_id)?;
    if state.market.kind != kind {
        return Err(MarketError::WrongMarketKind);
    }
    if state.market.outcome.is_some() || env.ledger().timestamp() >= state.market.closes_at {
        return Err(MarketError::MarketClosed);
    }
    Ok(state)
}

fn change_position(
    env: &Env,
    owner: Address,
    market_id: u64,
    side: Side,
    delta: i128,
) -> Result<(), MarketError> {
    let key = Key::Position(owner, market_id);
    let current: Position = read(env, &key).unwrap_or_default();
    let position = match side {
        Side::Yes => Position {
            yes: add(current.yes, delta)?,
            ..current
        },
        Side::No => Position {
            no: add(current.no, delta)?,
            ..current
        },
    };
    if position.yes < 0 || position.no < 0 {
        return Err(MarketError::InsufficientShares);
    }
    write(env, &key, &position);
    Ok(())
}

fn save(env: &Env, market_id: u64, state: &MarketState) {
    write(env, &Key::Market(market_id), state);
}

fn unresolved(market: &Market) -> Result<(), MarketError> {
    if market.outcome.is_some() {
        return Err(MarketError::AlreadySettled);
    }
    Ok(())
}

fn finish(env: &Env, market_id: u64, state: MarketState, outcome: Outcome) {
    let encoded: Val = outcome.into_val(env);
    let market = Market {
        outcome: Some(Vec::try_from_val(env, &encoded).unwrap()),
        ..state.market
    };
    save(
        env,
        market_id,
        &MarketState {
            market: market.clone(),
            ..state
        },
    );
    MarketSettled { market_id, market }.publish(env);
}

fn winning(outcome: Outcome, yes: i128, no: i128) -> i128 {
    match outcome {
        Outcome::Yes => yes,
        Outcome::No => no,
        Outcome::Void => 0,
    }
}

fn pooled_payout(
    env: &Env,
    state: &MarketState,
    yes: i128,
    no: i128,
    outcome: Outcome,
) -> Result<(i128, i128), MarketError> {
    let market = &state.market;
    let winning_total = winning(outcome, market.yes_total, market.no_total);
    if winning_total == 0 {
        return Ok((add(yes, no)?, 0));
    }
    let stake = winning(outcome, yes, no);
    let pot = add(market.yes_total, market.no_total)?;
    let shares = I256::from_i128(env, winning_total);
    // Carry the fractional payout forward so each winner rounds to an adjacent stroop.
    let numerator =
        amm::product(env, stake, pot).add(&I256::from_i128(env, state.payout_remainder));
    let payout = numerator
        .div(&shares)
        .to_i128()
        .ok_or(MarketError::Overflow)?;
    let remainder = numerator
        .rem_euclid(&shares)
        .to_i128()
        .ok_or(MarketError::Overflow)?;
    Ok((payout, remainder))
}

fn amm_payout(
    yes: i128,
    no: i128,
    outcome: Outcome,
    half_stroop: i128,
) -> Result<(i128, i128), MarketError> {
    if outcome != Outcome::Void {
        return Ok((winning(outcome, yes, no), 0));
    }
    // Carry fractional stroops between claims so every complete set redeems fully.
    let halves = yes % 2 + no % 2 + half_stroop;
    Ok((add(add(yes / 2, no / 2)?, halves / 2)?, halves % 2))
}
