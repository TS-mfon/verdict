use soroban_sdk::{
    contracterror, contracttype, Address, BytesN, Env, IntoVal, Symbol, TryFromVal, Val, Vec,
};

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum MarketError {
    InvalidAmount = 1,
    InvalidDestination = 2,
    UnknownAccount = 3,
    UnknownMarket = 4,
    InsufficientBalance = 5,
    InvalidTiming = 6,
    MarketClosed = 7,
    WrongMarketKind = 8,
    TermsMismatch = 9,
    InvalidReceipt = 10,
    AlreadySettled = 11,
    Unsettled = 12,
    NoPosition = 13,
    AlreadyClaimed = 14,
    Slippage = 15,
    InsufficientShares = 16,
    DuplicateWithdrawal = 17,
    Overflow = 18,
    BurnMismatch = 19,
    InvalidOperator = 20,
    OperatorNotSet = 21,
    WrongOperator = 22,
    OperatorExpired = 23,
    OperatorLimit = 24,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MarketKind {
    Pooled,
    Amm,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Side {
    Yes,
    No,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    Yes,
    No,
    Void,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Market {
    pub creator: Address,
    pub kind: MarketKind,
    pub terms_hash: BytesN<32>,
    pub closes_at: u64,
    pub resolves_at: u64,
    pub resolve_by: u64,
    pub yes_total: i128,
    pub no_total: i128,
    pub yes_reserve: i128,
    pub no_reserve: i128,
    pub collateral: i128,
    pub lp_claimed: bool,
    /// A settled outcome is the single-symbol Soroban union representation of `Outcome`.
    pub outcome: Option<Vec<Symbol>>,
    pub genlayer_tx: Option<BytesN<32>>,
    pub evidence_hash: Option<BytesN<32>>,
}

impl Market {
    pub(crate) fn outcome(&self, env: &Env) -> Option<Outcome> {
        self.outcome.as_ref().map(|stored| {
            let value: Val = stored.into_val(env);
            Outcome::try_from_val(env, &value).unwrap()
        })
    }
}

#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Position {
    pub yes: i128,
    pub no: i128,
    pub claimed: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OperatorGrant {
    pub operator: Address,
    pub per_trade_limit: i128,
    pub daily_limit: i128,
    pub expires_at: u64,
    pub window_start: u64,
    pub spent: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdrawal {
    pub amount: i128,
    pub destination_domain: u32,
    pub recipient: BytesN<32>,
    pub max_fee: i128,
}

#[contracttype]
pub(crate) struct Config {
    pub curator: Address,
    pub relayer: Address,
    pub usdc: Address,
    pub token_messenger_minter: Address,
    pub routes: Vec<u32>,
}

#[contracttype]
pub(crate) struct MarketState {
    pub market: Market,
    pub payout_remainder: i128,
}

#[contracttype]
pub(crate) enum Key {
    Config,
    LastAccount,
    LastMarket,
    AccountId(Address),
    AccountOwner(u64),
    Balance(Address),
    Market(u64),
    Position(Address, u64),
    Operator(Address),
    Withdrawal(Address, BytesN<32>),
    Receipt(BytesN<32>),
}

pub(crate) fn config(env: &Env) -> Config {
    touch_instance(env);
    env.storage().instance().get(&Key::Config).unwrap()
}

pub(crate) fn next_id(env: &Env, key: Key) -> Result<u64, MarketError> {
    let instance = env.storage().instance();
    let last: u64 = instance.get(&key).unwrap_or(0);
    let id = last.checked_add(1).ok_or(MarketError::Overflow)?;
    instance.set(&key, &id);
    Ok(id)
}

pub(crate) fn touch_instance(env: &Env) {
    let ttl = env.storage().max_ttl();
    env.storage().instance().extend_ttl(ttl / 2, ttl);
}

pub(crate) fn read<T: TryFromVal<Env, Val>>(env: &Env, key: &Key) -> Option<T> {
    let store = env.storage().persistent();
    let item = store.get(key);
    if item.is_some() {
        let ttl = env.storage().max_ttl();
        store.extend_ttl(key, ttl / 2, ttl);
    }
    item
}

pub(crate) fn write<T: soroban_sdk::IntoVal<Env, Val>>(env: &Env, key: &Key, value: &T) {
    let store = env.storage().persistent();
    store.set(key, value);
    let ttl = env.storage().max_ttl();
    store.extend_ttl(key, ttl / 2, ttl);
}

pub(crate) fn load_market(env: &Env, id: u64) -> Result<MarketState, MarketError> {
    touch_instance(env);
    read(env, &Key::Market(id)).ok_or(MarketError::UnknownMarket)
}

pub(crate) fn zero_hash(value: &BytesN<32>) -> bool {
    value == &BytesN::from_array(value.env(), &[0; 32])
}

pub(crate) fn add(left: i128, right: i128) -> Result<i128, MarketError> {
    left.checked_add(right).ok_or(MarketError::Overflow)
}

pub(crate) fn sub(left: i128, right: i128) -> Result<i128, MarketError> {
    left.checked_sub(right)
        .filter(|remaining| *remaining >= 0)
        .ok_or(MarketError::Overflow)
}

pub(crate) fn positive(amount: i128) -> Result<(), MarketError> {
    if amount <= 0 {
        return Err(MarketError::InvalidAmount);
    }
    Ok(())
}
