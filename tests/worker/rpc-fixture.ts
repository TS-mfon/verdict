import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { TestContext } from "node:test";

type RpcRequest<Params> = { id: number; method: string; params?: Params };

export async function rpcServer<Params = unknown[]>(t: TestContext, handler: (call: RpcRequest<Params>) => unknown) {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const call = JSON.parse(body) as RpcRequest<Params>;
    let reply: object;
    try {
      reply = { result: handler(call) };
    } catch (error) {
      reply = { error: { code: -32000, message: (error as Error).message } };
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, ...reply }));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}
