import { Account, Contract, Keypair, Networks, TransactionBuilder, rpc, scValToNative, xdr, BASE_FEE } from "@stellar/stellar-sdk";
import { stellarAddress, i128, muxedDepositAddress, toHex, bytes32, variant, u64 } from "../src/lib/stellar.ts";

const RPC = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const VAULT = process.env.NEXT_PUBLIC_STELLAR_VAULT!;
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function read(contract: string, method: string, ...args: Array<() => xdr.ScVal>) {
  let last: unknown;
  for (let i = 0; i < 10; i++) {
    try {
      const server = new rpc.Server(RPC, { timeout: 30000 });
      const reader = new Account(process.env.NEXT_PUBLIC_CURATOR_ADDRESS!, "0");
      const tx = new TransactionBuilder(reader, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
        .addOperation(new Contract(contract).call(method, ...args.map(make => make()))).setTimeout(60).build();
      const sim = await server.simulateTransaction(tx);
      if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`read ${method} failed: ${JSON.stringify(sim)}`);
      return scValToNative(sim.result.retval);
    } catch (e) { last = e; await sleep(2500); }
  }
  throw last;
}

async function send(signer: Keypair, make: () => xdr.Operation) {
  let last: unknown;
  for (let i = 0; i < 10; i++) {
    try {
      const server = new rpc.Server(RPC, { timeout: 30000 });
      const account = await server.getAccount(signer.publicKey());
      const draft = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
        .addOperation(make()).setTimeout(60).build();
      const sim = await server.simulateTransaction(draft);
      if (rpc.Api.isSimulationRestore(sim)) throw new Error("archived state requires restore");
      if (!rpc.Api.isSimulationSuccess(sim)) throw new Error("simulation failed: " + JSON.stringify(sim));
      const assembled = rpc.assembleTransaction(draft, sim).build();
      assembled.sign(signer);
      const hash = toHex(assembled.hash())!;
      const submitted = await server.sendTransaction(assembled);
      if (submitted.status === "ERROR") throw new Error("submit rejected: " + JSON.stringify(submitted));
      for (let n = 0; n < 30; n++) {
        const receipt = await server.getTransaction(hash);
        if (receipt.status === "SUCCESS") return { hash, status: receipt.status };
        if (receipt.status === "FAILED") throw new Error("transaction failed: " + hash);
        await sleep(1500);
      }
      throw new Error("confirmation timed out: " + hash);
    } catch (e) { last = e; await sleep(2500); }
  }
  throw last;
}

async function main() {
  const [command, arg1, arg2] = process.argv.slice(2);
  const user = Keypair.fromSecret(process.env.STELLAR_TEST_USER_SECRET!);
  const addr = () => stellarAddress(user.publicKey());
  if (command === "read") {
    const [id, balance, usdc] = await Promise.all([
      read(VAULT, "account_id", addr), read(VAULT, "balance", addr), read(USDC, "balance", addr),
    ]);
    console.log(JSON.stringify({ user: user.publicKey(), vault: VAULT, accountId: id === null || id === undefined ? null : String(id), vaultBalance: String(balance), usdc: String(usdc) }, null, 2));
    return;
  }
  if (command === "register") {
    console.log(JSON.stringify(await send(user, () => new Contract(VAULT).call("register", addr())), null, 2));
    return;
  }
  if (command === "deposit") {
    if (!arg1) throw new Error("deposit requires account id");
    const receipt = await send(user, () => new Contract(VAULT).call("deposit", addr(), stellarAddress(muxedDepositAddress(VAULT, BigInt(arg1))), i128(BigInt(arg2 || "1000000"))));
    console.log(JSON.stringify(receipt, null, 2));
    return;
  }
  if (command === "withdraw") {
    const receipt = await send(user, () => new Contract(VAULT).call("withdraw_stellar", addr(), addr(), i128(BigInt(arg1 || "1000000"))));
    console.log(JSON.stringify(receipt, null, 2));
    return;
  }
  if (command === "unauthorized") {
    const server = new rpc.Server(RPC, { timeout: 30000 });
    const account = await server.getAccount(user.publicKey());
    const future = BigInt(Math.floor(Date.now() / 1000) + 3600);
    const draft = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET }).addOperation(
      new Contract(VAULT).call("create_market", bytes32("11".repeat(32)), u64(future), u64(future + 600n), u64(future + 1200n), variant("Pooled"), i128(0n)),
    ).setTimeout(60).build();
    const sim = await server.simulateTransaction(draft);
    if (!rpc.Api.isSimulationSuccess(sim)) return console.log(JSON.stringify({ result: "rejected by simulation" }));
    const foreign = sim.result?.auth.some(entry => entry.credentials.type !== "sorobanCredentialsSourceAccount");
    console.log(JSON.stringify({ result: foreign ? "rejected: curator authorization required" : "UNEXPECTEDLY ACCEPTED" }));
    return;
  }
  throw new Error("usage: register | read | deposit <id> [amount] | withdraw [amount] | unauthorized");
}
main().catch(e => { console.error(e); process.exit(1); });
