use crate::{
    state::{self, add, positive, read, touch_instance, write, Key},
    MarketError, OperatorGrant, PredictionMarket, PredictionMarketArgs, PredictionMarketClient,
};
use soroban_sdk::{contractimpl, token, Address, Env, MuxedAddress};

const OPERATOR_WINDOW_SECONDS: u64 = 86_400;

#[contractimpl]
impl PredictionMarket {
    pub fn register(env: Env, owner: Address) -> Result<u64, MarketError> {
        owner.require_auth();
        touch_instance(&env);
        let key = Key::AccountId(owner.clone());
        if let Some(id) = read(&env, &key) {
            read::<Address>(&env, &Key::AccountOwner(id));
            return Ok(id);
        }
        let id = state::next_id(&env, Key::LastAccount)?;
        write(&env, &key, &id);
        write(&env, &Key::AccountOwner(id), &owner);
        Ok(id)
    }

    pub fn account_id(env: Env, owner: Address) -> Option<u64> {
        touch_instance(&env);
        read(&env, &Key::AccountId(owner))
    }

    pub fn account_owner(env: Env, id: u64) -> Option<Address> {
        touch_instance(&env);
        read(&env, &Key::AccountOwner(id))
    }

    pub fn balance(env: Env, owner: Address) -> i128 {
        touch_instance(&env);
        balance(&env, &owner)
    }

    pub fn deposit(
        env: Env,
        payer: Address,
        to: MuxedAddress,
        amount: i128,
    ) -> Result<(), MarketError> {
        positive(amount)?;
        if to.address() != env.current_contract_address() || payer == to.address() {
            return Err(MarketError::InvalidDestination);
        }
        let id = to.id().ok_or(MarketError::InvalidDestination)?;
        let owner: Address =
            read(&env, &Key::AccountOwner(id)).ok_or(MarketError::UnknownAccount)?;
        payer.require_auth();
        let config = state::config(&env);
        token::Client::new(&env, &config.usdc).transfer(&payer, &to, &amount);
        credit(&env, &owner, amount)
    }

    pub fn withdraw_stellar(
        env: Env,
        owner: Address,
        recipient: Address,
        amount: i128,
    ) -> Result<(), MarketError> {
        positive(amount)?;
        let contract = env.current_contract_address();
        if recipient == contract {
            return Err(MarketError::InvalidDestination);
        }
        owner.require_auth();
        let config = state::config(&env);
        debit(&env, &owner, amount)?;
        token::Client::new(&env, &config.usdc).transfer(&contract, &recipient, &amount);
        Ok(())
    }

    pub fn set_operator(
        env: Env,
        owner: Address,
        operator: Address,
        per_trade_limit: i128,
        daily_limit: i128,
        expires_at: u64,
    ) -> Result<(), MarketError> {
        owner.require_auth();
        touch_instance(&env);
        let now = env.ledger().timestamp();
        if operator == owner
            || per_trade_limit <= 0
            || daily_limit <= 0
            || per_trade_limit > daily_limit
            || expires_at <= now
        {
            return Err(MarketError::InvalidOperator);
        }
        write(
            &env,
            &Key::Operator(owner),
            &OperatorGrant {
                operator,
                per_trade_limit,
                daily_limit,
                expires_at,
                window_start: now,
                spent: 0,
            },
        );
        Ok(())
    }

    pub fn revoke_operator(env: Env, owner: Address) -> Result<(), MarketError> {
        owner.require_auth();
        touch_instance(&env);
        env.storage().persistent().remove(&Key::Operator(owner));
        Ok(())
    }

    pub fn operator_grant(env: Env, owner: Address) -> Option<OperatorGrant> {
        touch_instance(&env);
        read(&env, &Key::Operator(owner))
    }
}

fn balance(env: &Env, owner: &Address) -> i128 {
    read(env, &Key::Balance(owner.clone())).unwrap_or(0)
}

pub(crate) fn debit(env: &Env, owner: &Address, amount: i128) -> Result<(), MarketError> {
    let funds = balance(env, owner);
    if funds < amount {
        return Err(MarketError::InsufficientBalance);
    }
    write(env, &Key::Balance(owner.clone()), &(funds - amount));
    Ok(())
}

pub(crate) fn credit(env: &Env, owner: &Address, amount: i128) -> Result<(), MarketError> {
    if amount > 0 {
        let funds = add(balance(env, owner), amount)?;
        write(env, &Key::Balance(owner.clone()), &funds);
    }
    Ok(())
}

pub(crate) fn authorize_operator(
    env: &Env,
    operator: &Address,
    owner: &Address,
) -> Result<OperatorGrant, MarketError> {
    operator.require_auth();
    touch_instance(env);
    let mut grant: OperatorGrant =
        read(env, &Key::Operator(owner.clone())).ok_or(MarketError::OperatorNotSet)?;
    if grant.operator != *operator {
        return Err(MarketError::WrongOperator);
    }
    let now = env.ledger().timestamp();
    if now >= grant.expires_at {
        return Err(MarketError::OperatorExpired);
    }
    let window_end = grant.window_start.saturating_add(OPERATOR_WINDOW_SECONDS);
    if now >= window_end {
        grant.window_start = now;
        grant.spent = 0;
    }
    Ok(grant)
}

pub(crate) fn with_operator_limit(
    grant: &OperatorGrant,
    amount: i128,
) -> Result<OperatorGrant, MarketError> {
    if amount > grant.per_trade_limit {
        return Err(MarketError::OperatorLimit);
    }
    let spent = add(grant.spent, amount)?;
    if spent > grant.daily_limit {
        return Err(MarketError::OperatorLimit);
    }
    Ok(OperatorGrant {
        spent,
        ..grant.clone()
    })
}
