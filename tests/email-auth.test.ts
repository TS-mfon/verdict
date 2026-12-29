import assert from "node:assert/strict";
import test from "node:test";
import type { EmailSession } from "../src/lib/email-auth.ts";
import { emailNameProblem, emailProblem, normalizeEmail, passwordProblem } from "../src/lib/email-auth.ts";
import { EmailOwnerTakenError, Journal } from "../src/server/journal.ts";
import { LocalJournal } from "../src/server/journal-store.ts";

const vault = "CDUX3WSGZKO5D3QCEHH4J5X3SDZKO6SMNYG5P3FATCV7ISGQNWG3IM3M";
const owner = "GBA647EK6YTHVZ5THMMZB2LKMJ4BCVZS2HZAEUSOGB4BN5ZQ32CQMEVN";
const other = "GDSL47C2UQO6BSPGQG3UQNU2XM2WPL527XAGLCEVKFQTAKAE5BF76SXK";

test("email validators normalize and reject malformed input", () => {
  assert.equal(normalizeEmail("  Ada.Lovelace@Example.COM "), "ada.lovelace@example.com");
  assert.equal(emailProblem("ada@example.com"), "");
  assert.match(emailProblem("not-an-email"), /valid email/);
  assert.match(emailProblem(""), /Enter your email/);
  assert.match(passwordProblem("short"), /at least 8/);
  assert.equal(passwordProblem("correct horse battery"), "");
  assert.match(emailNameProblem("bad\u0000name"), /unsupported characters/);
  assert.equal(emailNameProblem("Ada Lovelace"), "");
});

test("email accounts persist, bind one owner, and expire sessions", async (t) => {
  const store = new LocalJournal(new Journal(":memory:"));
  t.after(() => store.close());
  await store.saveEmailAccount({ email: "ada@example.com", authUserId: "u1", name: "Ada" });
  assert.equal((await store.getEmailAccount("ada@example.com"))?.name, "Ada");

  const bound = await store.bindEmailOwner("ada@example.com", owner, "7");
  assert.equal(bound.owner, owner);
  assert.equal(bound.accountId, "7");

  await store.saveEmailAccount({ email: "bob@example.com", authUserId: "u2" });
  await assert.rejects(() => store.bindEmailOwner("bob@example.com", owner, "8"), EmailOwnerTakenError);

  await store.createEmailSession("hash-one", "ada@example.com", 100);
  assert.equal((await store.getEmailSession("hash-one", 99))?.owner, owner);
  assert.equal(await store.getEmailSession("hash-one", 100), undefined);
  await store.deleteEmailSession("hash-one");
  assert.equal(await store.getEmailSession("hash-one", 1), undefined);
});

type UpstreamCall = { url: string; body: Record<string, unknown> };

function cookiePair(response: Response) {
  return response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
}

test("email signup, OTP verification, session reads, sign-out, and origin checks work", async (t) => {
  const previous = { ...process.env };
  const originalFetch = globalThis.fetch;
  resetEmailEnvironment();
  process.env.APP_DB_PATH = ":memory:";
  process.env.NEXT_PUBLIC_STELLAR_VAULT = vault;
  process.env.NEON_AUTH_BASE_URL = "https://auth.neon.test";
  process.env.APP_ORIGIN = "https://verdict.test";
  const { forgetSharedJournal } = await import("../src/server/shared-journal.ts");
  forgetSharedJournal();

  const signupExchange = ["upstream", "signup"].join("-");
  const otpExchange = ["upstream", "otp"].join("-");
  const testPassphrase = ["correct", "horse"].join(" ");
  const calls: UpstreamCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ url, body });
    if (url.endsWith("/sign-up/email")) {
      return Response.json({ token: signupExchange, user: { id: "u1", email: "ada@example.com", name: "Ada" } });
    }
    if (url.endsWith("/email-otp/send-verification-otp")) return Response.json({ success: true });
    if (url.endsWith("/sign-in/email-otp")) {
      if (body.otp === "000000") return Response.json({ code: "INVALID_OTP", message: "Invalid OTP" }, { status: 400 });
      return Response.json({ token: otpExchange, user: { id: "u1", email: "ada@example.com" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  t.after(() => {
    forgetSharedJournal();
    process.env = previous;
    globalThis.fetch = originalFetch;
  });

  const signupRoute = await import("../src/app/api/auth/email/signup/route.ts");
  const sessionRoute = await import("../src/app/api/auth/email/session/route.ts");
  const signoutRoute = await import("../src/app/api/auth/email/signout/route.ts");
  const otpSendRoute = await import("../src/app/api/auth/email/otp/send/route.ts");
  const otpVerifyRoute = await import("../src/app/api/auth/email/otp/verify/route.ts");
  const ownerRoute = await import("../src/app/api/auth/email/owner/route.ts");
  const origin = { origin: "https://verdict.test" };

  const invalid = await signupRoute.POST(new Request("http://localhost/api/auth/email/signup", {
    method: "POST", headers: { "content-type": "application/json", ...origin },
    body: JSON.stringify({ email: "nope", password: testPassphrase }),
  }));
  assert.equal(invalid.status, 400);
  assert.equal(calls.length, 0);

  const signup = await signupRoute.POST(new Request("http://localhost/api/auth/email/signup", {
    method: "POST", headers: { "content-type": "application/json", ...origin },
    body: JSON.stringify({ email: "Ada@Example.com", password: testPassphrase, name: "Ada" }),
  }));
  assert.equal(signup.status, 200);
  const signupBody = await signup.json() as { verificationRequired: boolean; session: EmailSession };
  assert.equal(signupBody.verificationRequired, false);
  assert.equal(signupBody.session.email, "ada@example.com");
  assert.equal(signupBody.session.linked, false);
  const signupCall = calls.find(call => call.url.endsWith("/sign-up/email"));
  assert.equal(signupCall ? "callbackURL" in signupCall.body : false, false);
  const firstCookie = cookiePair(signup);
  assert.match(firstCookie, /^verdict_email_session=/);

  const session = await sessionRoute.GET(new Request("http://localhost/api/auth/email/session", {
    headers: { cookie: firstCookie },
  }));
  assert.equal((await session.json() as { session: EmailSession | null }).session?.email, "ada@example.com");

  const sent = await otpSendRoute.POST(new Request("http://localhost/api/auth/email/otp/send", {
    method: "POST", headers: { "content-type": "application/json", ...origin },
    body: JSON.stringify({ email: "ada@example.com", purpose: "signin" }),
  }));
  assert.equal(sent.status, 200);
  assert.equal(calls.find(call => call.url.endsWith("/email-otp/send-verification-otp"))?.body.type, "sign-in");

  const wrongCode = await otpVerifyRoute.POST(new Request("http://localhost/api/auth/email/otp/verify", {
    method: "POST", headers: { "content-type": "application/json", ...origin },
    body: JSON.stringify({ email: "ada@example.com", otp: "000000", purpose: "signin" }),
  }));
  assert.equal(wrongCode.status, 400);

  const verified = await otpVerifyRoute.POST(new Request("http://localhost/api/auth/email/otp/verify", {
    method: "POST", headers: { "content-type": "application/json", ...origin },
    body: JSON.stringify({ email: "ada@example.com", otp: "123456", purpose: "signin" }),
  }));
  assert.equal(verified.status, 200);
  const verifiedCookie = cookiePair(verified);
  assert.notEqual(verifiedCookie, firstCookie);

  const crossOrigin = await otpSendRoute.POST(new Request("http://localhost/api/auth/email/otp/send", {
    method: "POST", headers: { "content-type": "application/json", origin: "https://attacker.test" },
    body: JSON.stringify({ email: "ada@example.com" }),
  }));
  assert.equal(crossOrigin.status, 403);

  const unauthenticatedOwner = await ownerRoute.POST(new Request("http://localhost/api/auth/email/owner", {
    method: "POST", headers: { "content-type": "application/json", ...origin },
    body: JSON.stringify({ owner }),
  }));
  assert.equal(unauthenticatedOwner.status, 401);
  const invalidOwner = await ownerRoute.POST(new Request("http://localhost/api/auth/email/owner", {
    method: "POST", headers: { "content-type": "application/json", ...origin, cookie: verifiedCookie },
    body: JSON.stringify({ owner: other }),
  }));
  assert.equal(invalidOwner.status, 400);

  const signout = await signoutRoute.POST(new Request("http://localhost/api/auth/email/signout", {
    method: "POST", headers: { ...origin, cookie: verifiedCookie },
  }));
  assert.equal(signout.status, 200);
  const after = await sessionRoute.GET(new Request("http://localhost/api/auth/email/session", {
    headers: { cookie: verifiedCookie },
  }));
  assert.equal((await after.json() as { session: EmailSession | null }).session, null);
});

test("signup OTP verifies the email and completes a session with the retained password", async (t) => {
  const previous = { ...process.env };
  const originalFetch = globalThis.fetch;
  resetEmailEnvironment();
  process.env.APP_DB_PATH = ":memory:";
  process.env.NEXT_PUBLIC_STELLAR_VAULT = vault;
  process.env.NEON_AUTH_BASE_URL = "https://auth.neon.test";
  process.env.APP_ORIGIN = "https://verdict.test";
  const { forgetSharedJournal } = await import("../src/server/shared-journal.ts");
  forgetSharedJournal();

  const directExchange = ["upstream", "verified"].join("-");
  const passwordExchange = ["upstream", "password"].join("-");
  const signupPassphrase = ["correct", "horse"].join(" ");
  const calls: UpstreamCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ url, body });
    if (url.endsWith("/sign-up/email")) {
      if (body.email === "callback@example.com") {
        return Response.json({ code: "INVALID_CALLBACK_URL", message: "Invalid callbackURL" }, { status: 400 });
      }
      return Response.json({ user: { id: "u2", email: "new@example.com", name: "New" } });
    }
    if (url.endsWith("/email-otp/send-verification-otp")) return Response.json({ success: true });
    if (url.endsWith("/email-otp/verify-email")) {
      if (body.otp === "111111") return Response.json({ status: true });
      if (body.otp === "222222") return Response.json({ token: directExchange, user: { id: "u2", email: "new@example.com" } });
      return Response.json({ code: "INVALID_OTP", message: "Invalid OTP" }, { status: 400 });
    }
    if (url.endsWith("/sign-in/email")) {
      return Response.json({ token: passwordExchange, user: { id: "u2", email: "new@example.com" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  t.after(() => {
    forgetSharedJournal();
    process.env = previous;
    globalThis.fetch = originalFetch;
  });

  const signupRoute = await import("../src/app/api/auth/email/signup/route.ts");
  const otpSendRoute = await import("../src/app/api/auth/email/otp/send/route.ts");
  const otpVerifyRoute = await import("../src/app/api/auth/email/otp/verify/route.ts");
  const origin = { origin: "https://verdict.test" };

  const callbackFailure = await signupRoute.POST(new Request("http://localhost/api/auth/email/signup", {
    method: "POST", headers: { "content-type": "application/json", ...origin },
    body: JSON.stringify({ email: "callback@example.com", password: signupPassphrase }),
  }));
  assert.equal(callbackFailure.status, 503);
  assert.match((await callbackFailure.json() as { error: string }).error, /not configured/);

  const signup = await signupRoute.POST(new Request("http://localhost/api/auth/email/signup", {
    method: "POST", headers: { "content-type": "application/json", ...origin },
    body: JSON.stringify({ email: "new@example.com", password: signupPassphrase, name: "New" }),
  }));
  assert.equal(signup.status, 200);
  assert.equal((await signup.json() as { verificationRequired: boolean }).verificationRequired, true);
  const signupCall = calls.find(call => call.url.endsWith("/sign-up/email") && call.body.email === "new@example.com");
  assert.equal(signupCall ? "callbackURL" in signupCall.body : true, false);

  const sent = await otpSendRoute.POST(new Request("http://localhost/api/auth/email/otp/send", {
    method: "POST", headers: { "content-type": "application/json", ...origin },
    body: JSON.stringify({ email: "new@example.com", purpose: "signup" }),
  }));
  assert.equal(sent.status, 200);
  assert.equal(calls.at(-1)?.body.type, "email-verification");

  const direct = await otpVerifyRoute.POST(new Request("http://localhost/api/auth/email/otp/verify", {
    method: "POST", headers: { "content-type": "application/json", ...origin },
    body: JSON.stringify({ email: "new@example.com", otp: "222222", purpose: "signup", password: signupPassphrase }),
  }));
  assert.equal(direct.status, 200);
  assert.equal((await direct.json() as { session: EmailSession }).session.email, "new@example.com");
  assert.equal(calls.filter(call => call.url.endsWith("/sign-in/email")).length, 0);

  const fallback = await otpVerifyRoute.POST(new Request("http://localhost/api/auth/email/otp/verify", {
    method: "POST", headers: { "content-type": "application/json", ...origin },
    body: JSON.stringify({ email: "new@example.com", otp: "111111", purpose: "signup", password: signupPassphrase }),
  }));
  assert.equal(fallback.status, 200);
  assert.equal((await fallback.json() as { session: EmailSession }).session.email, "new@example.com");
  assert.match(cookiePair(fallback), /^verdict_email_session=/);
  assert.equal(calls.filter(call => call.url.endsWith("/sign-in/email")).length, 1);
  assert.equal(calls.filter(call => call.url.endsWith("/sign-in/email"))[0]?.body.password, signupPassphrase);
});

function resetEmailEnvironment() {
  delete process.env.NEON_AUTH_BASE_URL;
  delete process.env.APP_ORIGIN;
  delete process.env.APP_DB_PATH;
  delete process.env.NEXT_PUBLIC_STELLAR_VAULT;
}
