use crate::{
    state::{add, sub},
    Market, MarketError, Side,
};
use soroban_sdk::{Env, I256};

pub(crate) fn buy(
    env: &Env,
    market: Market,
    side: Side,
    amount: i128,
    min_shares: i128,
) -> Result<(Market, i128), MarketError> {
    let (selected, other) = reserves(&market, side);
    let collateral = add(market.collateral, amount)?;
    let new_other = add(other, amount)?;
    let invariant = product(env, selected, other);
    let divisor = I256::from_i128(env, new_other);
    let rounded = invariant.add(&I256::from_i128(env, new_other - 1));
    let new_selected = rounded
        .div(&divisor)
        .to_i128()
        .ok_or(MarketError::Overflow)?;
    let shares = sub(add(selected, amount)?, new_selected)?;
    check_slippage(shares, min_shares)?;
    Ok((
        update(market, side, new_selected, new_other, collateral, shares)?,
        shares,
    ))
}

pub(crate) fn sell(
    env: &Env,
    market: Market,
    side: Side,
    shares: i128,
    min_amount: i128,
) -> Result<(Market, i128), MarketError> {
    let (selected, other) = reserves(&market, side);
    let inventory = add(selected, shares)?;
    let invariant = product(env, selected, other);
    // Every complete set removed returns one unit of collateral. Its removal
    // decreases both reserves, so the largest allowed withdrawal is monotonic.
    let (mut low, mut high) = (0, other);
    while high - low > 1 {
        let amount = low + (high - low) / 2;
        if product(env, inventory - amount, other - amount) >= invariant {
            low = amount;
        } else {
            high = amount;
        }
    }
    check_slippage(low, min_amount)?;
    Ok((
        update(
            market.clone(),
            side,
            sub(inventory, low)?,
            sub(other, low)?,
            sub(market.collateral, low)?,
            -shares,
        )?,
        low,
    ))
}

pub(crate) fn product(env: &Env, left: i128, right: i128) -> I256 {
    I256::from_i128(env, left).mul(&I256::from_i128(env, right))
}

fn reserves(market: &Market, side: Side) -> (i128, i128) {
    match side {
        Side::Yes => (market.yes_reserve, market.no_reserve),
        Side::No => (market.no_reserve, market.yes_reserve),
    }
}

fn update(
    market: Market,
    side: Side,
    selected: i128,
    other: i128,
    collateral: i128,
    shares: i128,
) -> Result<Market, MarketError> {
    Ok(match side {
        Side::Yes => Market {
            yes_total: add(market.yes_total, shares)?,
            yes_reserve: selected,
            no_reserve: other,
            collateral,
            ..market
        },
        Side::No => Market {
            no_total: add(market.no_total, shares)?,
            yes_reserve: other,
            no_reserve: selected,
            collateral,
            ..market
        },
    })
}

fn check_slippage(received: i128, minimum: i128) -> Result<(), MarketError> {
    if minimum < 0 {
        return Err(MarketError::InvalidAmount);
    }
    if received == 0 || received < minimum {
        return Err(MarketError::Slippage);
    }
    Ok(())
}
