use crate::{
    MarketError, MarketKind, Outcome, Position, PredictionMarket, PredictionMarketArgs,
    PredictionMarketClient, Side,
};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, EnvTestConfig, Events as _, Ledger, MockAuth, MockAuthInvoke},
    token, vec,
    xdr::{ContractEventBody, MuxedContract, ScAddress, ScSymbol, ScVal},
    Address, BytesN, Env, IntoVal, MuxedAddress, TryFromVal, Val, Vec,
};

mod adversarial;

struct Fixture {
    env: Env,
    curator: Address,
    relayer: Address,
    alice: Address,
    bob: Address,
    usdc: Address,
    market: Address,
    messenger: Address,
}

impl Fixture {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_timestamp(100);
        let curator = Address::generate(&env);
        let relayer = Address::generate(&env);
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);
        let usdc = env
            .register_stellar_asset_contract_v2(curator.clone())
            .address();
        let messenger = env.register(FakeMessenger, ());
        let market = env.register(
            PredictionMarket,
            PredictionMarketArgs::__constructor(
                &curator,
                &relayer,
                &usdc,
                &messenger,
                &vec![&env, 6],
            ),
        );
        Self {
            env,
            curator,
            relayer,
            alice,
            bob,
            usdc,
            market,
            messenger,
        }
    }

    fn market(&self) -> PredictionMarketClient<'_> {
        PredictionMarketClient::new(&self.env, &self.market)
    }

    fn muxed(&self, id: u64) -> MuxedAddress {
        let ScAddress::Contract(contract_id) = self.market.clone().into() else {
            panic!("Expected market contract address");
        };
        MuxedAddress::try_from_val(
            &self.env,
            &ScVal::Address(ScAddress::MuxedContract(MuxedContract { id, contract_id })),
        )
        .unwrap()
    }

    fn mint(&self, owner: &Address, amount: i128) {
        token::StellarAssetClient::new(&self.env, &self.usdc)
            .mock_all_auths()
            .mint(owner, &amount);
    }

    fn authorize<T>(
        &self,
        signer: &Address,
        function: &str,
        args: impl IntoVal<Env, Vec<Val>>,
        invoke: impl FnOnce(PredictionMarketClient<'_>) -> T,
    ) -> T {
        invoke(self.market().mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &self.market,
                fn_name: function,
                args: args.into_val(&self.env),
                sub_invokes: &[],
            },
        }]))
    }

    fn hash(&self, byte: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[byte; 32])
    }

    fn fund(&self, owner: &Address, amount: i128) {
        let id = self.authorize(owner, "register", (owner,), |market| market.register(owner));
        self.mint(owner, amount);
        self.market()
            .mock_all_auths()
            .deposit(owner, self.muxed(id), &amount);
    }

    fn create(&self, kind: MarketKind, seed: i128) -> u64 {
        let terms = self.hash(1);
        self.authorize(
            &self.curator,
            "create_market",
            (&terms, 200_u64, 300_u64, 400_u64, kind, seed),
            |market| market.create_market(&terms, &200, &300, &400, &kind, &seed),
        )
    }

    fn settle(&self, id: u64, outcome: Outcome) {
        let terms = self.hash(1);
        let receipt = self.hash(2);
        let evidence = self.hash(3);
        self.authorize(
            &self.relayer,
            "settle_market",
            (id, &terms, outcome, &receipt, &evidence),
            |market| market.settle_market(&id, &terms, &outcome, &receipt, &evidence),
        );
    }

    fn time(&self, timestamp: u64) {
        self.env.ledger().set_timestamp(timestamp);
    }

    fn recipient(&self, last: u8) -> BytesN<32> {
        let mut bytes = [0; 32];
        bytes[31] = last;
        BytesN::from_array(&self.env, &bytes)
    }
}

#[contract]
struct FakeMessenger;

#[contractimpl]
impl FakeMessenger {
    #[allow(clippy::too_many_arguments)]
    pub fn deposit_for_burn(
        env: Env,
        caller: Address,
        amount: i128,
        destination_domain: u32,
        mint_recipient: BytesN<32>,
        burn_token: Address,
        destination_caller: BytesN<32>,
        max_fee: i128,
        min_finality_threshold: u32,
    ) {
        caller.require_auth();
        assert_eq!(destination_domain, 6);
        assert_eq!(destination_caller.to_array(), [0; 32]);
        assert_eq!(max_fee, 10);
        assert_eq!(min_finality_threshold, 2_000);
        if mint_recipient.to_array()[31] == 3 {
            return;
        }
        let messenger = env.current_contract_address();
        let usdc = token::Client::new(&env, &burn_token);
        usdc.transfer_from(&messenger, &caller, &messenger, &amount);
        usdc.burn(&messenger, &amount);
        assert_ne!(mint_recipient.to_array()[31], 4);
    }
}

#[test]
fn vault_disallows_the_local_stellar_domain_as_a_cctp_destination() {
    let f = Fixture::new();
    let result = f.env.as_contract(&f.market, || {
        PredictionMarket::__constructor(
            f.env.clone(),
            f.curator.clone(),
            f.relayer.clone(),
            f.usdc.clone(),
            f.messenger.clone(),
            vec![&f.env, crate::cctp::STELLAR_DOMAIN],
        )
    });
    assert_eq!(result, Err(MarketError::InvalidDestination));
}

#[test]
fn payer_can_fund_another_wallet_through_its_registered_muxed_contract_address() {
    let f = Fixture::new();
    assert_eq!(f.market().account_id(&f.alice), None);
    assert_eq!(f.market().account_owner(&1), None);
    assert!(f.market().try_register(&f.alice).is_err());
    let alice_id = f.authorize(&f.alice, "register", (&f.alice,), |market| {
        market.register(&f.alice)
    });
    let bob_id = f.authorize(&f.bob, "register", (&f.bob,), |market| {
        market.register(&f.bob)
    });
    assert_ne!(alice_id, bob_id);
    assert_eq!(f.market().account_id(&f.alice), Some(alice_id));
    assert_eq!(f.market().account_owner(&alice_id), Some(f.alice.clone()));
    assert_eq!(
        f.authorize(&f.alice, "register", (&f.alice,), |market| market
            .register(&f.alice)),
        alice_id
    );

    f.mint(&f.bob, 80);
    for destination in [MuxedAddress::from(&f.market), MuxedAddress::from(&f.alice)] {
        assert_eq!(
            f.market().try_deposit(&f.bob, destination, &30),
            Err(Ok(MarketError::InvalidDestination))
        );
    }
    assert!(f
        .market()
        .try_deposit(&f.bob, f.muxed(alice_id), &30)
        .is_err());
    assert_eq!(
        f.market()
            .mock_all_auths()
            .try_deposit(&f.bob, f.muxed(999), &30),
        Err(Ok(MarketError::UnknownAccount)),
    );
    f.market()
        .mock_all_auths()
        .deposit(&f.bob, f.muxed(alice_id), &30);
    assert_eq!(f.market().balance(&f.alice), 30);
    assert_eq!(f.market().balance(&f.bob), 0);
    let token = token::Client::new(&f.env, &f.usdc);
    assert_eq!(token.balance(&f.bob), 50);
    assert_eq!(token.balance(&f.market), 30);
}

#[test]
fn market_creation_requires_curator_auth_future_ordered_dates_and_the_correct_seed() {
    let f = Fixture::new();
    let terms = f.hash(1);
    let kind = MarketKind::Pooled;
    assert!(f
        .market()
        .try_create_market(&terms, &200, &300, &400, &kind, &0)
        .is_err());
    for (hash, close, resolve, deadline, kind, seed, error) in [
        (
            f.hash(0),
            200,
            300,
            400,
            kind,
            0,
            MarketError::TermsMismatch,
        ),
        (
            terms.clone(),
            100,
            300,
            400,
            kind,
            0,
            MarketError::InvalidTiming,
        ),
        (
            terms.clone(),
            200,
            199,
            400,
            kind,
            0,
            MarketError::InvalidTiming,
        ),
        (
            terms.clone(),
            200,
            300,
            300,
            kind,
            0,
            MarketError::InvalidTiming,
        ),
        (
            terms.clone(),
            200,
            300,
            400,
            kind,
            1,
            MarketError::InvalidAmount,
        ),
        (
            terms.clone(),
            200,
            300,
            400,
            MarketKind::Amm,
            0,
            MarketError::InvalidAmount,
        ),
        (
            terms,
            200,
            300,
            400,
            MarketKind::Amm,
            1,
            MarketError::InsufficientBalance,
        ),
    ] {
        assert_eq!(
            f.market()
                .mock_all_auths()
                .try_create_market(&hash, &close, &resolve, &deadline, &kind, &seed),
            Err(Ok(error))
        );
    }
    assert_eq!(
        f.market().try_market(&1),
        Err(Ok(MarketError::UnknownMarket))
    );
    assert_eq!(f.create(kind, 0), 1);
}

#[test]
fn market_deadline_must_fit_a_utc_date_through_year_9999() {
    let f = Fixture::new();
    let latest = 253_402_300_799;
    let terms = f.hash(1);
    let kind = MarketKind::Pooled;
    assert_eq!(
        f.market()
            .mock_all_auths()
            .try_create_market(&terms, &200, &300, &(latest + 1), &kind, &0),
        Err(Ok(MarketError::InvalidTiming))
    );
    let id = f
        .market()
        .mock_all_auths()
        .create_market(&terms, &200, &300, &latest, &kind, &0);
    assert_eq!(f.market().market(&id).resolve_by, latest);
}

#[test]
fn pooled_market_binds_rules_and_pays_the_winners_the_entire_pot() {
    let f = Fixture::new();
    f.fund(&f.alice, 70);
    f.fund(&f.bob, 70);
    let id = f.create(MarketKind::Pooled, 0);
    assert!(f.market().try_stake(&f.alice, &id, &Side::Yes, &5).is_err());
    f.market()
        .mock_all_auths()
        .stake(&f.alice, &id, &Side::Yes, &5);
    f.market()
        .mock_all_auths()
        .stake(&f.bob, &id, &Side::Yes, &2);
    f.market()
        .mock_all_auths()
        .stake(&f.bob, &id, &Side::No, &6);
    f.time(200);
    assert_eq!(
        f.market()
            .mock_all_auths()
            .try_stake(&f.bob, &id, &Side::No, &1),
        Err(Ok(MarketError::MarketClosed))
    );
    assert_eq!(
        f.market().mock_all_auths().try_settle_market(
            &id,
            &f.hash(1),
            &Outcome::Yes,
            &f.hash(2),
            &f.hash(3)
        ),
        Err(Ok(MarketError::InvalidTiming))
    );
    f.time(300);
    assert!(f
        .market()
        .try_settle_market(&id, &f.hash(1), &Outcome::Yes, &f.hash(2), &f.hash(3))
        .is_err());
    assert_eq!(
        f.market().mock_all_auths().try_settle_market(
            &id,
            &f.hash(9),
            &Outcome::Yes,
            &f.hash(2),
            &f.hash(3)
        ),
        Err(Ok(MarketError::TermsMismatch))
    );
    assert_eq!(
        f.market().mock_all_auths().try_settle_market(
            &id,
            &f.hash(1),
            &Outcome::Yes,
            &f.hash(0),
            &f.hash(3)
        ),
        Err(Ok(MarketError::InvalidReceipt))
    );
    f.settle(id, Outcome::Yes);
    let market = f.market().market(&id);
    assert_eq!(
        (
            market.outcome(&f.env),
            market.genlayer_tx,
            market.evidence_hash
        ),
        (Some(Outcome::Yes), Some(f.hash(2)), Some(f.hash(3)))
    );
    assert_eq!(f.market().mock_all_auths().claim(&f.alice, &id), 9);
    assert_eq!(f.market().mock_all_auths().claim(&f.bob, &id), 4);
    assert_eq!(
        f.market().mock_all_auths().try_claim(&f.bob, &id),
        Err(Ok(MarketError::AlreadyClaimed))
    );
    assert_eq!(f.market().market(&id).collateral, 0);
    assert_eq!(
        (f.market().balance(&f.alice), f.market().balance(&f.bob)),
        (74, 66)
    );
}

#[test]
fn market_events_preserve_the_state_and_a_final_receipt_can_only_settle_one_market() {
    let f = Fixture::new();
    let first = f.create(MarketKind::Pooled, 0);
    let created = f.env.events().all().filter_by_contract(&f.market);
    let second = f.create(MarketKind::Pooled, 0);
    let initial = f.market().market(&first);
    assert_eq!(f.market().position(&f.alice, &first), Position::default());
    assert_eq!(
        f.market().mock_all_auths().try_claim(&f.alice, &first),
        Err(Ok(MarketError::Unsettled))
    );

    f.time(300);
    f.settle(first, Outcome::No);
    let completed = f.env.events().all().filter_by_contract(&f.market);
    for (id, error) in [
        (first, MarketError::AlreadySettled),
        (second, MarketError::InvalidReceipt),
    ] {
        assert_eq!(
            f.market().mock_all_auths().try_settle_market(
                &id,
                &f.hash(1),
                &Outcome::Yes,
                &f.hash(2),
                &f.hash(3)
            ),
            Err(Ok(error))
        );
    }
    assert_eq!(
        f.market().mock_all_auths().try_claim(&f.alice, &first),
        Err(Ok(MarketError::NoPosition))
    );
    assert_eq!(
        f.market().try_claim_lp(&first),
        Err(Ok(MarketError::WrongMarketKind))
    );
    assert_eq!(f.market().market(&second).outcome, None);

    let settled = f.market().market(&first);
    let ContractEventBody::V0(created) = &created.events()[0].body;
    let ContractEventBody::V0(completed) = &completed.events()[0].body;
    for (event, name, market) in [
        (created, "mkt_new", initial),
        (completed, "mkt_set", settled),
    ] {
        let topic = ScVal::Symbol(ScSymbol(name.try_into().unwrap()));
        let data: Val = market.into_val(&f.env);
        assert_eq!(event.topics.as_slice(), [topic, ScVal::U64(first)]);
        assert_eq!(event.data, ScVal::try_from_val(&f.env, &data).unwrap());
    }
}

#[test]
fn expiry_returns_original_pooled_stakes_and_requires_no_relayer() {
    let f = Fixture::new();
    f.fund(&f.alice, 70);
    let id = f.create(MarketKind::Pooled, 0);
    f.market()
        .mock_all_auths()
        .stake(&f.alice, &id, &Side::Yes, &16);
    f.market()
        .mock_all_auths()
        .stake(&f.alice, &id, &Side::No, &4);
    f.time(399);
    assert_eq!(
        f.market().try_void_expired(&id),
        Err(Ok(MarketError::InvalidTiming))
    );
    f.time(400);
    assert_eq!(
        f.market().mock_all_auths().try_settle_market(
            &id,
            &f.hash(1),
            &Outcome::Yes,
            &f.hash(2),
            &f.hash(3)
        ),
        Err(Ok(MarketError::InvalidTiming))
    );
    f.market().void_expired(&id);
    assert_eq!(f.market().market(&id).outcome(&f.env), Some(Outcome::Void));
    assert_eq!(f.market().mock_all_auths().claim(&f.alice, &id), 20);
    assert_eq!(f.market().balance(&f.alice), 70);
}

#[test]
fn amm_trades_respect_slippage_and_redeem_collateral_without_subsidizing_traders() {
    let f = Fixture::new();
    f.fund(&f.curator, 50);
    f.fund(&f.alice, 40);
    let id = f.create(MarketKind::Amm, 50);
    assert_eq!(f.market().balance(&f.curator), 0);
    assert_eq!(
        f.market()
            .mock_all_auths()
            .try_buy(&f.alice, &id, &Side::Yes, &10, &19),
        Err(Ok(MarketError::Slippage))
    );
    assert_eq!(f.market().balance(&f.alice), 40);
    assert_eq!(
        f.market()
            .mock_all_auths()
            .buy(&f.alice, &id, &Side::Yes, &10, &18),
        18
    );
    let market = f.market().market(&id);
    assert_eq!(
        (market.yes_reserve, market.no_reserve, market.collateral),
        (42, 60, 60)
    );
    assert_eq!(
        f.market()
            .mock_all_auths()
            .try_sell(&f.alice, &id, &Side::Yes, &9, &6),
        Err(Ok(MarketError::Slippage))
    );
    assert_eq!(
        f.market()
            .mock_all_auths()
            .sell(&f.alice, &id, &Side::Yes, &9, &5),
        5
    );
    let market = f.market().market(&id);
    assert_eq!(
        (market.yes_reserve, market.no_reserve, market.collateral),
        (46, 55, 55)
    );
    assert_eq!(f.market().position(&f.alice, &id).yes, 9);
    f.time(300);
    f.settle(id, Outcome::Yes);
    assert!(!f.market().market(&id).lp_claimed);
    assert_eq!(f.market().mock_all_auths().claim(&f.alice, &id), 9);
    assert!(f.market().try_claim_lp(&id).is_err());
    assert_eq!(
        f.authorize(&f.curator, "claim_lp", (id,), |market| market.claim_lp(&id)),
        46
    );
    let market = f.market().market(&id);
    assert!(market.lp_claimed);
    assert_eq!(market.collateral, 0);
    assert_eq!(
        (f.market().balance(&f.curator), f.market().balance(&f.alice)),
        (46, 44)
    );
}

#[test]
fn amm_round_trip_conserves_backing_when_the_invariant_exceeds_i128() {
    let f = Fixture::new();
    let seed = 1_i128 << 70;
    f.fund(&f.curator, seed);
    f.fund(&f.alice, seed);
    let id = f.create(MarketKind::Amm, seed);
    let shares = f
        .market()
        .mock_all_auths()
        .buy(&f.alice, &id, &Side::No, &seed, &0);
    assert_eq!(shares, seed + seed / 2);
    assert_eq!(
        f.market()
            .mock_all_auths()
            .try_sell(&f.alice, &id, &Side::Yes, &shares, &0),
        Err(Ok(MarketError::InsufficientShares))
    );
    assert_eq!(
        f.market()
            .mock_all_auths()
            .try_sell(&f.alice, &id, &Side::No, &shares, &-1),
        Err(Ok(MarketError::InvalidAmount))
    );
    assert_eq!(
        f.market()
            .mock_all_auths()
            .sell(&f.alice, &id, &Side::No, &shares, &seed),
        seed
    );
    assert_eq!(f.market().position(&f.alice, &id), Position::default());
    assert_eq!(f.market().balance(&f.alice), seed);
    let market = f.market().market(&id);
    assert_eq!(
        (market.yes_reserve, market.no_reserve, market.collateral),
        (seed, seed, seed)
    );
}

#[test]
fn void_amm_splits_backing_evenly_across_sides_down_to_stroop_precision() {
    let f = Fixture::new();
    f.fund(&f.curator, 5);
    f.fund(&f.alice, 3);
    let id = f.create(MarketKind::Amm, 5);
    assert_eq!(
        f.market()
            .mock_all_auths()
            .buy(&f.alice, &id, &Side::No, &2, &3),
        3
    );
    f.time(400);
    f.market().void_expired(&id);
    assert_eq!(f.market().mock_all_auths().claim(&f.alice, &id), 1);
    assert_eq!(f.market().mock_all_auths().claim_lp(&id), 6);
    assert_eq!(f.market().market(&id).collateral, 0);
}

#[test]
fn failed_cctp_burn_rolls_back_wallet_debit_and_receipt_and_can_retry() {
    let f = Fixture::new();
    f.fund(&f.alice, 10_000_100);
    let id = f.hash(5);
    let domain = 6_u32;
    let owner = &f.alice;
    assert!(f
        .market()
        .try_withdraw_cctp(owner, &id, &10_000_000, &domain, &f.recipient(2), &10)
        .is_err());
    let withdraw = |recipient: &BytesN<32>| {
        f.authorize(
            owner,
            "withdraw_cctp",
            (owner, &id, 10_000_000_i128, domain, recipient, 10_i128),
            |market| market.try_withdraw_cctp(owner, &id, &10_000_000, &domain, recipient, &10),
        )
    };
    assert!(withdraw(&f.recipient(4)).is_err());
    assert_eq!(
        withdraw(&f.recipient(3)),
        Err(Ok(MarketError::BurnMismatch))
    );
    assert_eq!(f.market().balance(owner), 10_000_100);
    assert_eq!(f.market().withdrawal(owner, &id), None);
    let usdc = token::Client::new(&f.env, &f.usdc);
    assert_eq!(usdc.balance(&f.market), 10_000_100);
    assert_eq!(usdc.allowance(&f.market, &f.messenger), 0);
    assert_eq!(withdraw(&f.recipient(2)), Ok(Ok(())));
    let events = f.env.events().all().filter_by_contract(&f.market);
    assert_eq!(
        withdraw(&f.recipient(2)),
        Err(Ok(MarketError::DuplicateWithdrawal))
    );
    let receipt = f.market().withdrawal(owner, &id).unwrap();
    assert_eq!(
        (
            receipt.amount,
            receipt.max_fee,
            receipt.destination_domain,
            receipt.recipient.clone()
        ),
        (10_000_000, 10, domain, f.recipient(2))
    );
    assert_eq!(f.market().balance(owner), 100);
    assert_eq!(usdc.balance(&f.market), 100);
    assert_eq!(usdc.allowance(&f.market, &f.messenger), 0);

    let ContractEventBody::V0(event) = &events.events().last().unwrap().body;
    let topic = ScVal::Symbol(ScSymbol("cctp_burn".try_into().unwrap()));
    let id = ScVal::Bytes([5; 32].to_vec().try_into().unwrap());
    assert_eq!(event.topics.as_slice(), [topic, owner.clone().into(), id]);
    let data: Val = receipt.into_val(&f.env);
    assert_eq!(event.data, ScVal::try_from_val(&f.env, &data).unwrap());
}

#[test]
fn stellar_withdrawal_requires_owner_auth_and_only_spends_free_balance() {
    let f = Fixture::new();
    f.fund(&f.alice, 40);
    f.fund(&f.bob, 20);
    let market_id = f.create(MarketKind::Pooled, 0);
    f.market()
        .mock_all_auths()
        .stake(&f.alice, &market_id, &Side::Yes, &13);
    let owner = &f.alice;
    let recipient = &f.bob;
    assert!(f
        .market()
        .try_withdraw_stellar(owner, recipient, &27)
        .is_err());
    let withdraw = |recipient: &Address, amount: i128| {
        f.authorize(
            owner,
            "withdraw_stellar",
            (owner, recipient, amount),
            |market| market.try_withdraw_stellar(owner, recipient, &amount),
        )
    };
    assert_eq!(
        withdraw(recipient, 28),
        Err(Ok(MarketError::InsufficientBalance))
    );
    assert_eq!(
        withdraw(&f.market, 27),
        Err(Ok(MarketError::InvalidDestination))
    );
    assert_eq!(withdraw(recipient, 27), Ok(Ok(())));
    let usdc = token::Client::new(&f.env, &f.usdc);
    assert_eq!(usdc.balance(recipient), 27);
    assert_eq!(usdc.balance(&f.market), 33);
    assert_eq!(f.market().balance(owner), 0);
    assert_eq!(f.market().balance(recipient), 20);
    assert_eq!(f.market().market(&market_id).collateral, 13);
}

#[test]
fn pooled_rounding_keeps_each_winner_within_one_stroop_of_their_share() {
    let f = Fixture::new();
    let winners = [
        f.alice.clone(),
        f.bob.clone(),
        Address::generate(&f.env),
        Address::generate(&f.env),
    ];
    let id = f.create(MarketKind::Pooled, 0);
    for winner in &winners {
        f.fund(winner, 1);
        f.market()
            .mock_all_auths()
            .stake(winner, &id, &Side::Yes, &1);
    }
    f.fund(&f.curator, 2);
    f.market()
        .mock_all_auths()
        .stake(&f.curator, &id, &Side::No, &2);
    f.time(300);
    f.settle(id, Outcome::Yes);
    let payouts = winners.map(|winner| f.market().mock_all_auths().claim(&winner, &id));
    assert_eq!(payouts, [1, 2, 1, 2]);
    assert_eq!(f.market().mock_all_auths().claim(&f.curator, &id), 0);
    assert_eq!(f.market().market(&id).collateral, 0);
}

#[test]
fn cctp_rejects_off_route_destinations_and_amounts_that_lose_precision() {
    let f = Fixture::new();
    f.fund(&f.alice, 200);
    for (amount, domain, recipient, fee, error) in [
        (100, 3, f.recipient(2), 10, MarketError::InvalidDestination),
        (100, 6, f.recipient(0), 10, MarketError::InvalidDestination),
        (100, 6, f.hash(2), 10, MarketError::InvalidDestination),
        (101, 6, f.recipient(2), 10, MarketError::InvalidAmount),
        (100, 6, f.recipient(2), 11, MarketError::InvalidAmount),
        (100, 6, f.recipient(2), 100, MarketError::InvalidAmount),
    ] {
        assert_eq!(
            f.market().mock_all_auths().try_withdraw_cctp(
                &f.alice,
                &f.hash(2),
                &amount,
                &domain,
                &recipient,
                &fee,
            ),
            Err(Ok(error))
        );
    }
    assert_eq!(f.market().balance(&f.alice), 200);
}

#[test]
fn repeated_amm_trades_keep_both_outcome_liabilities_fully_backed() {
    let f = Fixture::new();
    f.fund(&f.curator, 100);
    f.fund(&f.alice, 200);
    let id = f.create(MarketKind::Amm, 100);

    let yes = f
        .market()
        .mock_all_auths()
        .buy(&f.alice, &id, &Side::Yes, &30, &0);
    assert_eq!(yes, 53);
    let no = f
        .market()
        .mock_all_auths()
        .buy(&f.alice, &id, &Side::No, &20, &0);
    assert_eq!(no, 46);

    let market = f.market().market(&id);
    assert_eq!(
        (market.yes_reserve, market.no_reserve, market.collateral),
        (97, 104, 150)
    );
    assert_eq!(market.yes_total + market.yes_reserve, market.collateral);
    assert_eq!(market.no_total + market.no_reserve, market.collateral);

    assert_eq!(
        f.market()
            .mock_all_auths()
            .sell(&f.alice, &id, &Side::Yes, &20, &9),
        9
    );
    assert_eq!(
        f.market()
            .mock_all_auths()
            .sell(&f.alice, &id, &Side::No, &20, &10),
        10
    );
    let market = f.market().market(&id);
    assert_eq!(
        (
            market.yes_total,
            market.no_total,
            market.yes_reserve,
            market.no_reserve,
            market.collateral
        ),
        (33, 26, 98, 105, 131)
    );
    assert_eq!(market.yes_total + market.yes_reserve, market.collateral);
    assert_eq!(market.no_total + market.no_reserve, market.collateral);

    f.time(300);
    f.settle(id, Outcome::Yes);
    assert_eq!(f.market().mock_all_auths().claim(&f.alice, &id), 33);
    assert_eq!(
        f.authorize(&f.curator, "claim_lp", (id,), |market| market.claim_lp(&id)),
        98
    );
    assert_eq!(f.market().market(&id).collateral, 0);
    assert_eq!(f.market().balance(&f.alice), 202);
    assert_eq!(f.market().balance(&f.curator), 98);
}

#[test]
fn losing_pooled_positions_claim_zero_without_reopening_the_market() {
    let f = Fixture::new();
    f.fund(&f.alice, 10);
    f.fund(&f.bob, 6);
    let id = f.create(MarketKind::Pooled, 0);
    f.market()
        .mock_all_auths()
        .stake(&f.alice, &id, &Side::Yes, &10);
    f.market()
        .mock_all_auths()
        .stake(&f.bob, &id, &Side::No, &6);
    f.time(300);
    f.settle(id, Outcome::Yes);

    assert_eq!(f.market().mock_all_auths().claim(&f.bob, &id), 0);
    assert_eq!(
        f.market().mock_all_auths().try_claim(&f.bob, &id),
        Err(Ok(MarketError::AlreadyClaimed))
    );
    assert_eq!(f.market().market(&id).collateral, 16);
    assert_eq!(f.market().mock_all_auths().claim(&f.alice, &id), 16);
    assert_eq!(f.market().market(&id).collateral, 0);
    assert_eq!(f.market().balance(&f.alice), 16);
    assert_eq!(f.market().balance(&f.bob), 0);
}

#[test]
fn zero_and_one_sided_pools_refund_or_award_the_pool_without_locking_funds() {
    let f = Fixture::new();
    f.fund(&f.alice, 20);
    let empty = f.create(MarketKind::Pooled, 0);
    f.fund(&f.bob, 7);
    let one_sided = f.create(MarketKind::Pooled, 0);
    f.market()
        .mock_all_auths()
        .stake(&f.bob, &one_sided, &Side::No, &7);

    f.time(300);
    f.settle(empty, Outcome::Yes);
    assert_eq!(
        f.market().mock_all_auths().try_claim(&f.alice, &empty),
        Err(Ok(MarketError::NoPosition))
    );
    assert_eq!(f.market().market(&empty).collateral, 0);

    f.time(399);
    let terms = f.hash(1);
    let receipt = f.hash(4);
    let evidence = f.hash(5);
    f.authorize(
        &f.relayer,
        "settle_market",
        (one_sided, &terms, Outcome::Yes, &receipt, &evidence),
        |market| market.settle_market(&one_sided, &terms, &Outcome::Yes, &receipt, &evidence),
    );
    assert_eq!(f.market().mock_all_auths().claim(&f.bob, &one_sided), 7);
    assert_eq!(f.market().market(&one_sided).collateral, 0);
    assert_eq!(f.market().balance(&f.bob), 7);
}
