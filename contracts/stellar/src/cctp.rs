use crate::{
    accounts::debit,
    state::{self, read, sub, write, zero_hash, Key},
    MarketError, PredictionMarket, PredictionMarketArgs, PredictionMarketClient, Withdrawal,
};
use soroban_sdk::{contractclient, contractevent, contractimpl, token, Address, BytesN, Env};

pub(crate) const STELLAR_DOMAIN: u32 = 27;
const STANDARD_FINALITY: u32 = 2_000;
const STELLAR_UNITS_PER_CCTP_UNIT: i128 = 10;
const MIN_CCTP_WITHDRAWAL_AMOUNT: i128 = 10_000_000;

#[contractclient(name = "TokenMessengerClient")]
#[allow(dead_code)]
trait TokenMessenger {
    #[allow(clippy::too_many_arguments)]
    fn deposit_for_burn(
        env: Env,
        caller: Address,
        amount: i128,
        destination_domain: u32,
        mint_recipient: BytesN<32>,
        burn_token: Address,
        destination_caller: BytesN<32>,
        max_fee: i128,
        min_finality_threshold: u32,
    );
}

#[contractevent(topics = ["cctp_burn"], data_format = "single-value")]
pub struct CctpBurned {
    #[topic]
    pub owner: Address,
    #[topic]
    pub withdrawal_id: BytesN<32>,
    pub withdrawal: Withdrawal,
}

#[contractimpl]
impl PredictionMarket {
    pub fn withdraw_cctp(
        env: Env,
        owner: Address,
        withdrawal_id: BytesN<32>,
        amount: i128,
        destination_domain: u32,
        recipient: BytesN<32>,
        max_fee: i128,
    ) -> Result<(), MarketError> {
        owner.require_auth();
        let config = state::config(&env);
        let key = Key::Withdrawal(owner.clone(), withdrawal_id.clone());
        if read::<Withdrawal>(&env, &key).is_some() {
            return Err(MarketError::DuplicateWithdrawal);
        }
        if zero_hash(&withdrawal_id) {
            return Err(MarketError::InvalidReceipt);
        }
        if !config.routes.contains(destination_domain)
            || zero_hash(&recipient)
            || recipient.to_array()[..12] != [0; 12]
        {
            return Err(MarketError::InvalidDestination);
        }
        if amount < MIN_CCTP_WITHDRAWAL_AMOUNT
            || max_fee < 0
            || max_fee >= amount
            || amount % STELLAR_UNITS_PER_CCTP_UNIT != 0
            || max_fee % STELLAR_UNITS_PER_CCTP_UNIT != 0
        {
            return Err(MarketError::InvalidAmount);
        }
        debit(&env, &owner, amount)?;
        let withdrawal = Withdrawal {
            amount,
            destination_domain,
            recipient,
            max_fee,
        };
        burn(
            &env,
            &config.usdc,
            &config.token_messenger_minter,
            &withdrawal,
        )?;
        write(&env, &key, &withdrawal);
        CctpBurned {
            owner,
            withdrawal_id,
            withdrawal,
        }
        .publish(&env);
        Ok(())
    }

    pub fn withdrawal(env: Env, owner: Address, withdrawal_id: BytesN<32>) -> Option<Withdrawal> {
        state::touch_instance(&env);
        read(&env, &Key::Withdrawal(owner, withdrawal_id))
    }
}

fn burn(
    env: &Env,
    token: &Address,
    messenger: &Address,
    withdrawal: &Withdrawal,
) -> Result<(), MarketError> {
    let contract = env.current_contract_address();
    let usdc = token::Client::new(env, token);
    let expected_balance = sub(usdc.balance(&contract), withdrawal.amount)?;
    usdc.approve(
        &contract,
        messenger,
        &withdrawal.amount,
        &env.ledger().sequence(),
    );
    TokenMessengerClient::new(env, messenger).deposit_for_burn(
        &contract,
        &withdrawal.amount,
        &withdrawal.destination_domain,
        &withdrawal.recipient,
        token,
        &BytesN::from_array(env, &[0; 32]),
        &withdrawal.max_fee,
        &STANDARD_FINALITY,
    );
    if usdc.balance(&contract) != expected_balance || usdc.allowance(&contract, messenger) != 0 {
        return Err(MarketError::BurnMismatch);
    }
    Ok(())
}
