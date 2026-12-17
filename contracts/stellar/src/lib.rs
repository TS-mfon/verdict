#![no_std]

mod accounts;
mod amm;
mod cctp;
mod markets;
mod state;

pub use state::{
    Market, MarketError, MarketKind, OperatorGrant, Outcome, Position, Side, Withdrawal,
};

use soroban_sdk::{contract, contractimpl, Address, Env, Vec};
use state::{Config, Key};

#[contract]
pub struct PredictionMarket;

#[contractimpl]
impl PredictionMarket {
    pub fn __constructor(
        env: Env,
        curator: Address,
        relayer: Address,
        usdc: Address,
        token_messenger_minter: Address,
        routes: Vec<u32>,
    ) -> Result<(), MarketError> {
        if routes.contains(cctp::STELLAR_DOMAIN) {
            return Err(MarketError::InvalidDestination);
        }
        env.storage().instance().set(
            &Key::Config,
            &Config {
                curator,
                relayer,
                usdc,
                token_messenger_minter,
                routes,
            },
        );
        state::touch_instance(&env);
        Ok(())
    }
}

#[cfg(test)]
mod test;
