use super::*;
use crate::{MarketError, OperatorGrant};
use soroban_sdk::{Address, MuxedAddress};

fn backed(f: &Fixture, id: u64) {
    let market = f.market().market(&id);
    assert!(market.yes_total >= 0 && market.no_total >= 0);
    assert!(market.yes_reserve >= 0 && market.no_reserve >= 0);
    assert_eq!(market.yes_total + market.yes_reserve, market.collateral);
    assert_eq!(market.no_total + market.no_reserve, market.collateral);
}

fn pooled_backed(f: &Fixture, id: u64) {
    let market = f.market().market(&id);
    assert!(market.yes_total >= 0 && market.no_total >= 0);
    assert_eq!(market.yes_total + market.no_total, market.collateral);
}

#[test]
fn every_state_changing_entry_point_rejects_missing_or_wrong_authorization() {
    let f = Fixture::new();
    f.fund(&f.alice, 100);
    f.fund(&f.bob, 100);
    f.fund(&f.curator, 20);
    let pooled = f.create(MarketKind::Pooled, 0);
    let amm = f.create(MarketKind::Amm, 10);
    f.market()
        .mock_all_auths()
        .stake(&f.alice, &pooled, &Side::Yes, &5);
    let yes = f
        .market()
        .mock_all_auths()
        .buy(&f.alice, &amm, &Side::Yes, &5, &0);

    assert!(f.market().try_register(&Address::generate(&f.env)).is_err());
    assert!(f.market().try_deposit(&f.alice, f.muxed(1), &1).is_err());
    assert!(f
        .market()
        .try_withdraw_stellar(&f.alice, &f.bob, &1)
        .is_err());
    assert!(f
        .market()
        .try_create_market(&f.hash(1), &200, &300, &400, &MarketKind::Pooled, &0)
        .is_err());
    assert!(f
        .market()
        .try_stake(&f.alice, &pooled, &Side::No, &1)
        .is_err());
    assert!(f
        .market()
        .try_buy(&f.alice, &amm, &Side::No, &1, &0)
        .is_err());
    assert!(f
        .market()
        .try_sell(&f.alice, &amm, &Side::Yes, &1, &0)
        .is_err());
    assert!(f
        .market()
        .try_settle_market(&pooled, &f.hash(1), &Outcome::Yes, &f.hash(2), &f.hash(3))
        .is_err());
    assert!(f.market().try_claim(&f.alice, &pooled).is_err());
    assert!(f.market().try_claim_lp(&amm).is_err());
    assert!(f
        .market()
        .try_withdraw_cctp(&f.alice, &f.hash(9), &10, &6, &f.recipient(2), &0)
        .is_err());

    assert!(f
        .authorize(
            &f.bob,
            "withdraw_stellar",
            (&f.alice, &f.bob, 1_i128),
            |market| { market.try_withdraw_stellar(&f.alice, &f.bob, &1) }
        )
        .is_err());
    assert!(f
        .authorize(
            &f.curator,
            "settle_market",
            (pooled, &f.hash(1), Outcome::Yes, &f.hash(2), &f.hash(3)),
            |market| {
                market.try_settle_market(&pooled, &f.hash(1), &Outcome::Yes, &f.hash(2), &f.hash(3))
            }
        )
        .is_err());
    assert!(f
        .authorize(
            &f.relayer,
            "create_market",
            (
                &f.hash(1),
                200_u64,
                300_u64,
                400_u64,
                MarketKind::Pooled,
                0_i128
            ),
            |market| {
                market.try_create_market(&f.hash(1), &200, &300, &400, &MarketKind::Pooled, &0)
            }
        )
        .is_err());
    assert!(f
        .authorize(&f.bob, "claim", (&f.alice, pooled), |market| market
            .try_claim(&f.alice, &pooled))
        .is_err());
    assert!(f
        .authorize(&f.bob, "claim_lp", (amm,), |market| market
            .try_claim_lp(&amm))
        .is_err());
    assert!(f
        .authorize(
            &f.bob,
            "withdraw_cctp",
            (
                &f.alice,
                &f.hash(9),
                10_i128,
                6_u32,
                &f.recipient(2),
                0_i128
            ),
            |market| {
                market.try_withdraw_cctp(&f.alice, &f.hash(9), &10, &6, &f.recipient(2), &0)
            }
        )
        .is_err());

    assert_eq!(f.market().position(&f.alice, &amm).yes, yes);
}

#[test]
fn wrong_market_kinds_and_unknown_ids_fail_without_mutating_state() {
    let f = Fixture::new();
    f.fund(&f.alice, 100);
    f.fund(&f.curator, 20);
    let pooled = f.create(MarketKind::Pooled, 0);
    let amm = f.create(MarketKind::Amm, 10);
    assert!(f
        .market()
        .mock_all_auths()
        .try_stake(&f.alice, &amm, &Side::Yes, &1)
        .is_err());
    assert!(f
        .market()
        .mock_all_auths()
        .try_buy(&f.alice, &pooled, &Side::Yes, &1, &0)
        .is_err());
    assert!(f
        .market()
        .mock_all_auths()
        .try_sell(&f.alice, &pooled, &Side::Yes, &1, &0)
        .is_err());
    assert!(f
        .market()
        .mock_all_auths()
        .try_stake(&f.alice, &999, &Side::Yes, &1)
        .is_err());
    assert!(f
        .market()
        .mock_all_auths()
        .try_buy(&f.alice, &999, &Side::Yes, &1, &0)
        .is_err());
    assert!(f
        .market()
        .mock_all_auths()
        .try_sell(&f.alice, &999, &Side::Yes, &1, &0)
        .is_err());
    assert!(f
        .market()
        .mock_all_auths()
        .try_claim(&f.alice, &999)
        .is_err());
    assert!(f.market().mock_all_auths().try_claim_lp(&999).is_err());
    assert!(f.market().try_void_expired(&999).is_err());
    assert_eq!(
        f.market()
            .mock_all_auths()
            .try_stake(&f.alice, &amm, &Side::Yes, &1),
        Err(Ok(MarketError::WrongMarketKind))
    );
    assert_eq!(
        f.market()
            .mock_all_auths()
            .try_buy(&f.alice, &pooled, &Side::Yes, &1, &0),
        Err(Ok(MarketError::WrongMarketKind))
    );
    assert_eq!(
        f.market().mock_all_auths().try_claim_lp(&pooled),
        Err(Ok(MarketError::WrongMarketKind))
    );
    assert_eq!(
        f.market()
            .mock_all_auths()
            .try_stake(&f.alice, &999, &Side::Yes, &1),
        Err(Ok(MarketError::UnknownMarket))
    );
    assert_eq!(
        f.market()
            .mock_all_auths()
            .try_buy(&f.alice, &999, &Side::Yes, &1, &0),
        Err(Ok(MarketError::UnknownMarket))
    );
    assert_eq!(
        f.market().mock_all_auths().try_claim(&f.alice, &999),
        Err(Ok(MarketError::UnknownMarket))
    );
    assert_eq!(f.market().position(&f.alice, &999), Position::default());
    assert_eq!(f.market().balance(&Address::generate(&f.env)), 0);
    pooled_backed(&f, pooled);
    backed(&f, amm);
}

#[test]
fn settlement_and_refund_windows_enforce_exact_boundaries_and_one_receipt_per_market() {
    let f = Fixture::new();
    let first = f.create(MarketKind::Pooled, 0);
    let second = f.create(MarketKind::Pooled, 0);
    let third = f.create(MarketKind::Pooled, 0);

    f.time(299);
    assert_eq!(
        f.market().mock_all_auths().try_settle_market(
            &first,
            &f.hash(1),
            &Outcome::Yes,
            &f.hash(2),
            &f.hash(3)
        ),
        Err(Ok(MarketError::InvalidTiming))
    );
    f.time(300);
    f.settle(first, Outcome::Yes);
    assert_eq!(
        f.market().mock_all_auths().try_settle_market(
            &second,
            &f.hash(1),
            &Outcome::No,
            &f.hash(2),
            &f.hash(4)
        ),
        Err(Ok(MarketError::InvalidReceipt))
    );
    assert_eq!(
        f.market().mock_all_auths().try_void_expired(&second),
        Err(Ok(MarketError::InvalidTiming))
    );
    f.time(399);
    assert_eq!(
        f.market().try_void_expired(&second),
        Err(Ok(MarketError::InvalidTiming))
    );
    f.time(400);
    assert_eq!(
        f.market().mock_all_auths().try_settle_market(
            &third,
            &f.hash(1),
            &Outcome::No,
            &f.hash(5),
            &f.hash(6)
        ),
        Err(Ok(MarketError::InvalidTiming))
    );
    f.market().void_expired(&second);
    assert_eq!(
        f.market().try_void_expired(&second),
        Err(Ok(MarketError::AlreadySettled))
    );
    assert_eq!(
        f.market().mock_all_auths().try_settle_market(
            &second,
            &f.hash(1),
            &Outcome::Yes,
            &f.hash(7),
            &f.hash(8)
        ),
        Err(Ok(MarketError::AlreadySettled))
    );
    assert_eq!(
        f.market().market(&second).outcome(&f.env),
        Some(Outcome::Void)
    );
}

#[test]
fn lp_claims_require_the_creator_settlement_and_a_single_claim() {
    let f = Fixture::new();
    f.fund(&f.curator, 20);
    f.fund(&f.alice, 30);
    let id = f.create(MarketKind::Amm, 20);
    assert_eq!(
        f.market().mock_all_auths().try_claim_lp(&id),
        Err(Ok(MarketError::Unsettled))
    );
    assert!(f
        .authorize(&f.alice, "claim_lp", (id,), |market| market
            .try_claim_lp(&id))
        .is_err());
    let shares = f
        .market()
        .mock_all_auths()
        .buy(&f.alice, &id, &Side::No, &10, &0);
    backed(&f, id);
    f.time(300);
    f.settle(id, Outcome::Yes);
    assert_eq!(f.market().mock_all_auths().claim(&f.alice, &id), 0);
    let collateral = f.market().market(&id).collateral;
    let payout = f.authorize(&f.curator, "claim_lp", (id,), |market| market.claim_lp(&id));
    assert_eq!(payout, collateral);
    assert_eq!(
        f.market().mock_all_auths().try_claim_lp(&id),
        Err(Ok(MarketError::AlreadyClaimed))
    );
    assert_eq!(f.market().market(&id).collateral, 0);
    assert_eq!(f.market().position(&f.alice, &id).no, shares);
}

#[test]
fn losing_amm_positions_claim_zero_and_never_take_lp_collateral() {
    let f = Fixture::new();
    f.fund(&f.curator, 20);
    f.fund(&f.alice, 30);
    let id = f.create(MarketKind::Amm, 20);
    let shares = f
        .market()
        .mock_all_auths()
        .buy(&f.alice, &id, &Side::Yes, &10, &0);
    let after_buy = f.market().market(&id);
    f.time(300);
    f.settle(id, Outcome::No);
    assert_eq!(f.market().mock_all_auths().claim(&f.alice, &id), 0);
    assert_eq!(
        f.market().mock_all_auths().try_claim(&f.alice, &id),
        Err(Ok(MarketError::AlreadyClaimed))
    );
    assert_eq!(f.market().position(&f.alice, &id).yes, shares);
    assert_eq!(f.market().market(&id).collateral, after_buy.collateral);
    let lp = f.authorize(&f.curator, "claim_lp", (id,), |market| market.claim_lp(&id));
    assert_eq!(lp, after_buy.no_reserve);
    assert_eq!(f.market().market(&id).collateral, 0);
}

#[test]
fn cctp_receipts_are_owner_scoped_and_checked_before_the_owner_is_debited() {
    let f = Fixture::new();
    f.fund(&f.alice, 20_000_200);
    f.fund(&f.bob, 20_000_200);
    let id = f.hash(5);
    for (amount, fee, destination, recipient) in [
        (0, 0, 6, f.recipient(2)),
        (-10, 0, 6, f.recipient(2)),
        (9_999_990, 0, 6, f.recipient(2)),
        (20_000_000, -10, 6, f.recipient(2)),
        (20_000_000, 20_000_000, 6, f.recipient(2)),
        (20_000_001, 0, 6, f.recipient(2)),
        (20_000_000, 5, 6, f.recipient(2)),
        (20_000_000, 10, 27, f.recipient(2)),
        (20_000_000, 10, 6, f.recipient(0)),
        (20_000_000, 10, 6, f.hash(2)),
    ] {
        let result = f.authorize(
            &f.alice,
            "withdraw_cctp",
            (&f.alice, &id, amount, destination, &recipient, fee),
            |market| {
                market.try_withdraw_cctp(&f.alice, &id, &amount, &destination, &recipient, &fee)
            },
        );
        assert!(
            result.is_err(),
            "amount={amount} fee={fee} domain={destination}"
        );
    }
    assert_eq!(f.market().balance(&f.alice), 20_000_200);
    f.authorize(
        &f.alice,
        "withdraw_cctp",
        (
            &f.alice,
            &id,
            20_000_000_i128,
            6_u32,
            &f.recipient(2),
            10_i128,
        ),
        |market| market.withdraw_cctp(&f.alice, &id, &20_000_000, &6, &f.recipient(2), &10),
    );
    assert_eq!(f.market().balance(&f.alice), 200);
    assert!(f.market().withdrawal(&f.alice, &id).is_some());
    assert_eq!(f.market().withdrawal(&f.bob, &id), None);
}

#[test]
fn deposit_and_withdrawal_views_do_not_share_accounts_or_balances() {
    let f = Fixture::new();
    let carol = Address::generate(&f.env);
    let alice_id = f.authorize(&f.alice, "register", (&f.alice,), |market| {
        market.register(&f.alice)
    });
    let bob_id = f.authorize(&f.bob, "register", (&f.bob,), |market| {
        market.register(&f.bob)
    });
    assert_ne!(alice_id, bob_id);
    f.mint(&carol, 100);
    assert_eq!(
        f.market().try_deposit(&carol, f.muxed(alice_id), &0),
        Err(Ok(MarketError::InvalidAmount))
    );
    assert_eq!(
        f.market().try_deposit(&carol, f.muxed(alice_id), &-1),
        Err(Ok(MarketError::InvalidAmount))
    );
    assert_eq!(
        f.market()
            .try_deposit(&carol, MuxedAddress::from(&f.usdc), &10),
        Err(Ok(MarketError::InvalidDestination))
    );
    f.market()
        .mock_all_auths()
        .deposit(&carol, f.muxed(alice_id), &10);
    assert_eq!(f.market().balance(&f.alice), 10);
    assert_eq!(f.market().balance(&f.bob), 0);
    assert_eq!(f.market().account_owner(&alice_id), Some(f.alice.clone()));
    assert_eq!(f.market().account_owner(&bob_id), Some(f.bob.clone()));
    assert_eq!(f.market().account_id(&carol), None);
    assert_eq!(f.market().balance(&carol), 0);
}

#[test]
fn randomized_amm_trades_preserve_full_backing_and_drain_every_claim() {
    let f = Fixture::new();
    f.fund(&f.curator, 100_000);
    f.fund(&f.alice, 100_000);
    f.fund(&f.bob, 100_000);
    let id = f.create(MarketKind::Amm, 1_000);
    let mut state = 0x9e37_79b9_7f4a_7c15_u64;
    let mut next = |limit: i128| {
        state = state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        ((state >> 33) as i128 % limit) + 1
    };
    for index in 0..60 {
        let owner = if index % 2 == 0 {
            f.alice.clone()
        } else {
            f.bob.clone()
        };
        let side = if index % 3 == 0 { Side::No } else { Side::Yes };
        let amount = next(40);
        let _ = f
            .market()
            .mock_all_auths()
            .try_buy(&owner, &id, &side, &amount, &0);
        backed(&f, id);
        let position = f.market().position(&owner, &id);
        let held = match side {
            Side::Yes => position.yes,
            Side::No => position.no,
        };
        if held > 0 {
            let shares = next(held.min(8));
            let _ = f
                .market()
                .mock_all_auths()
                .try_sell(&owner, &id, &side, &shares, &0);
            backed(&f, id);
        }
    }
    f.time(300);
    let collateral = f.market().market(&id).collateral;
    f.settle(id, Outcome::Yes);
    let alice = f.market().mock_all_auths().claim(&f.alice, &id);
    let bob = f.market().mock_all_auths().claim(&f.bob, &id);
    let lp = f.authorize(&f.curator, "claim_lp", (id,), |market| market.claim_lp(&id));
    assert!(alice >= 0 && bob >= 0 && lp >= 0);
    assert_eq!(alice + bob + lp, collateral);
    assert_eq!(f.market().market(&id).collateral, 0);
    assert_eq!(
        f.market().mock_all_auths().try_claim_lp(&id),
        Err(Ok(MarketError::AlreadyClaimed))
    );
}

#[test]
fn pooled_void_and_empty_side_paths_release_all_collateral() {
    let f = Fixture::new();
    f.fund(&f.alice, 100);
    f.fund(&f.bob, 100);
    let voided = f.create(MarketKind::Pooled, 0);
    let empty = f.create(MarketKind::Pooled, 0);
    let one_sided = f.create(MarketKind::Pooled, 0);
    f.market()
        .mock_all_auths()
        .stake(&f.alice, &voided, &Side::Yes, &11);
    f.market()
        .mock_all_auths()
        .stake(&f.alice, &voided, &Side::No, &13);
    f.market()
        .mock_all_auths()
        .stake(&f.bob, &one_sided, &Side::No, &17);
    f.time(400);
    f.market().void_expired(&voided);
    f.market().void_expired(&empty);
    f.market().void_expired(&one_sided);
    assert_eq!(f.market().mock_all_auths().claim(&f.alice, &voided), 24);
    assert_eq!(f.market().mock_all_auths().claim(&f.bob, &one_sided), 17);
    assert_eq!(
        f.market().mock_all_auths().try_claim(&f.alice, &empty),
        Err(Ok(MarketError::NoPosition))
    );
    assert_eq!(f.market().market(&voided).collateral, 0);
    assert_eq!(f.market().market(&empty).collateral, 0);
    assert_eq!(f.market().market(&one_sided).collateral, 0);
}

#[test]
fn operator_grants_require_owner_auth_and_validate_limits() {
    let f = Fixture::new();
    let operator = Address::generate(&f.env);
    let set = |owner: &Address, target: &Address, per_trade: i128, daily: i128, expires: u64| {
        f.authorize(
            owner,
            "set_operator",
            (owner, target, per_trade, daily, expires),
            |market| market.try_set_operator(owner, target, &per_trade, &daily, &expires),
        )
    };

    assert!(f
        .market()
        .try_set_operator(&f.alice, &operator, &25, &100, &200)
        .is_err());
    assert_eq!(
        set(&f.alice, &f.alice, 25, 100, 200),
        Err(Ok(MarketError::InvalidOperator))
    );
    assert_eq!(
        set(&f.alice, &operator, 0, 100, 200),
        Err(Ok(MarketError::InvalidOperator))
    );
    assert_eq!(
        set(&f.alice, &operator, 25, 20, 200),
        Err(Ok(MarketError::InvalidOperator))
    );
    assert_eq!(
        set(&f.alice, &operator, 25, 100, 100),
        Err(Ok(MarketError::InvalidOperator))
    );
    assert_eq!(set(&f.alice, &operator, 25, 100, 200), Ok(Ok(())));
    assert_eq!(
        f.market().operator_grant(&f.alice),
        Some(OperatorGrant {
            operator: operator.clone(),
            per_trade_limit: 25,
            daily_limit: 100,
            expires_at: 200,
            window_start: 100,
            spent: 0,
        })
    );

    assert!(f.market().try_revoke_operator(&f.alice).is_err());
    assert_eq!(
        f.authorize(&f.alice, "revoke_operator", (&f.alice,), |market| {
            market.try_revoke_operator(&f.alice)
        }),
        Ok(Ok(()))
    );
    assert_eq!(f.market().operator_grant(&f.alice), None);
    assert_eq!(
        f.authorize(&f.alice, "revoke_operator", (&f.alice,), |market| {
            market.try_revoke_operator(&f.alice)
        }),
        Ok(Ok(()))
    );
}

#[test]
fn operator_trading_enforces_limits_rollover_expiry_wrong_operator_and_revocation() {
    let f = Fixture::new();
    let operator = Address::generate(&f.env);
    let wrong_operator = Address::generate(&f.env);
    f.fund(&f.alice, 200);
    f.fund(&f.curator, 20);

    let long_terms = f.hash(4);
    let long_pooled = f.authorize(
        &f.curator,
        "create_market",
        (
            &long_terms,
            200_000_u64,
            200_100_u64,
            200_200_u64,
            MarketKind::Pooled,
            0_i128,
        ),
        |market| {
            market.create_market(
                &long_terms,
                &200_000,
                &200_100,
                &200_200,
                &MarketKind::Pooled,
                &0,
            )
        },
    );
    let amm = f.create(MarketKind::Amm, 10);
    f.authorize(
        &f.alice,
        "set_operator",
        (&f.alice, &operator, 25_i128, 40_i128, 300_000_u64),
        |market| market.set_operator(&f.alice, &operator, &25, &40, &300_000),
    );

    assert_eq!(
        f.authorize(
            &wrong_operator,
            "stake_for",
            (&wrong_operator, &f.alice, long_pooled, Side::Yes, 10_i128),
            |market| market.try_stake_for(&wrong_operator, &f.alice, &long_pooled, &Side::Yes, &10)
        ),
        Err(Ok(MarketError::WrongOperator))
    );
    assert_eq!(
        f.authorize(
            &operator,
            "stake_for",
            (&operator, &f.bob, long_pooled, Side::Yes, 10_i128),
            |market| market.try_stake_for(&operator, &f.bob, &long_pooled, &Side::Yes, &10)
        ),
        Err(Ok(MarketError::OperatorNotSet))
    );
    assert_eq!(
        f.authorize(
            &operator,
            "stake_for",
            (&operator, &f.alice, long_pooled, Side::Yes, 20_i128),
            |market| market.try_stake_for(&operator, &f.alice, &long_pooled, &Side::Yes, &20)
        ),
        Ok(Ok(()))
    );
    assert_eq!(f.market().position(&f.alice, &long_pooled).yes, 20);
    assert_eq!(f.market().operator_grant(&f.alice).unwrap().spent, 20);

    assert_eq!(
        f.authorize(
            &operator,
            "buy_for",
            (&operator, &f.alice, amm, Side::Yes, 21_i128, 0_i128),
            |market| market.try_buy_for(&operator, &f.alice, &amm, &Side::Yes, &21, &0)
        ),
        Err(Ok(MarketError::OperatorLimit))
    );
    assert_eq!(
        f.authorize(
            &operator,
            "stake_for",
            (&operator, &f.alice, long_pooled, Side::Yes, 26_i128),
            |market| market.try_stake_for(&operator, &f.alice, &long_pooled, &Side::Yes, &26)
        ),
        Err(Ok(MarketError::OperatorLimit))
    );
    assert_eq!(f.market().operator_grant(&f.alice).unwrap().spent, 20);

    let shares = f.authorize(
        &operator,
        "buy_for",
        (&operator, &f.alice, amm, Side::No, 20_i128, 0_i128),
        |market| market.buy_for(&operator, &f.alice, &amm, &Side::No, &20, &0),
    );
    assert!(shares > 0);
    assert_eq!(f.market().operator_grant(&f.alice).unwrap().spent, 40);
    assert_eq!(
        f.authorize(
            &operator,
            "stake_for",
            (&operator, &f.alice, long_pooled, Side::Yes, 1_i128),
            |market| market.try_stake_for(&operator, &f.alice, &long_pooled, &Side::Yes, &1)
        ),
        Err(Ok(MarketError::OperatorLimit))
    );

    f.time(86_500);
    assert_eq!(
        f.authorize(
            &operator,
            "stake_for",
            (&operator, &f.alice, long_pooled, Side::Yes, 20_i128),
            |market| market.try_stake_for(&operator, &f.alice, &long_pooled, &Side::Yes, &20)
        ),
        Ok(Ok(()))
    );
    let grant = f.market().operator_grant(&f.alice).unwrap();
    assert_eq!((grant.window_start, grant.spent), (86_500, 20));

    f.time(300_000);
    assert_eq!(
        f.authorize(
            &operator,
            "stake_for",
            (&operator, &f.alice, long_pooled, Side::Yes, 1_i128),
            |market| market.try_stake_for(&operator, &f.alice, &long_pooled, &Side::Yes, &1)
        ),
        Err(Ok(MarketError::OperatorExpired))
    );

    f.time(100);
    f.authorize(
        &f.alice,
        "set_operator",
        (&f.alice, &operator, 25_i128, 100_i128, 200_000_u64),
        |market| market.set_operator(&f.alice, &operator, &25, &100, &200_000),
    );
    f.authorize(&f.alice, "revoke_operator", (&f.alice,), |market| {
        market.revoke_operator(&f.alice)
    });
    assert_eq!(
        f.authorize(
            &operator,
            "stake_for",
            (&operator, &f.alice, long_pooled, Side::Yes, 1_i128),
            |market| market.try_stake_for(&operator, &f.alice, &long_pooled, &Side::Yes, &1)
        ),
        Err(Ok(MarketError::OperatorNotSet))
    );
}

#[test]
fn operator_can_sell_and_claim_but_never_withdraws_or_receives_owner_funds() {
    let f = Fixture::new();
    let operator = Address::generate(&f.env);
    f.fund(&f.alice, 100);
    f.fund(&f.curator, 100);
    let amm = f.create(MarketKind::Amm, 10);
    f.authorize(
        &f.alice,
        "set_operator",
        (&f.alice, &operator, 25_i128, 100_i128, 1_000_u64),
        |market| market.set_operator(&f.alice, &operator, &25, &100, &1_000),
    );
    let shares = f.authorize(
        &operator,
        "buy_for",
        (&operator, &f.alice, amm, Side::Yes, 20_i128, 0_i128),
        |market| market.buy_for(&operator, &f.alice, &amm, &Side::Yes, &20, &0),
    );
    assert!(shares > 0);
    let before_sell = f.market().balance(&f.alice);
    let proceeds = f.authorize(
        &operator,
        "sell_for",
        (&operator, &f.alice, amm, Side::Yes, shares, 0_i128),
        |market| market.sell_for(&operator, &f.alice, &amm, &Side::Yes, &shares, &0),
    );
    assert!(proceeds > 0);
    assert_eq!(f.market().balance(&f.alice), before_sell + proceeds);
    assert_eq!(f.market().balance(&operator), 0);

    f.authorize(
        &operator,
        "buy_for",
        (&operator, &f.alice, amm, Side::No, 10_i128, 0_i128),
        |market| market.buy_for(&operator, &f.alice, &amm, &Side::No, &10, &0),
    );
    f.time(300);
    f.settle(amm, Outcome::No);
    let before_claim = f.market().balance(&f.alice);
    let payout = f.authorize(
        &operator,
        "claim_for",
        (&operator, &f.alice, amm),
        |market| market.claim_for(&operator, &f.alice, &amm),
    );
    assert!(payout > 0);
    assert_eq!(f.market().balance(&f.alice), before_claim + payout);
    assert_eq!(f.market().balance(&operator), 0);

    assert!(f
        .authorize(
            &operator,
            "withdraw_stellar",
            (&f.alice, &operator, 1_i128),
            |market| market.try_withdraw_stellar(&f.alice, &operator, &1)
        )
        .is_err());
    assert!(f
        .authorize(
            &operator,
            "withdraw_cctp",
            (
                &f.alice,
                &f.hash(9),
                10_i128,
                6_u32,
                &f.recipient(2),
                0_i128
            ),
            |market| market.try_withdraw_cctp(&f.alice, &f.hash(9), &10, &6, &f.recipient(2), &0)
        )
        .is_err());
    assert!(f
        .authorize(&operator, "claim_lp", (amm,), |market| market
            .try_claim_lp(&amm))
        .is_err());
}
