use crate::{
    state::{self, add, positive, read, touch_instance, write, Key},
    MarketError, PredictionMarket, PredictionMarketArgs, PredictionMarketClient,
};
use soroban_sdk::{contractimpl, token, Address, Env, MuxedAddress};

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
