import { createHash, randomBytes } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { EMAIL_SESSION_COOKIE, emailNameProblem, emailProblem, normalizeEmail, passwordProblem, type EmailOtpPurpose, type EmailSession } from "../lib/email-auth.ts";
import { publicConfig } from "../lib/server-config.ts";
import { muxedDepositAddress, readContract, stellarAddress } from "../lib/stellar.ts";
import { EmailOwnerTakenError, type EmailAccount, type EmailSessionRecord } from "./journal.ts";
import { bindSharedVault, sharedJournal } from "./shared-journal.ts";

const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

export class EmailAuthError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

type AuthUser = { id: string; email: string; name?: string; emailVerified?: boolean };
type AuthPayload = { token?: string | null; user?: Partial<AuthUser>; message?: string; code?: string };

function authBase() {
  const value = process.env.NEON_AUTH_BASE_URL?.trim().replace(/\/$/, "");
  if (!value) throw new EmailAuthError("Email sign-in is not configured on this deployment.", 503);
  return value;
}

function upstreamError(status: number, payload: AuthPayload | null): EmailAuthError {
  const code = String(payload?.code ?? "");
  const message = String(payload?.message ?? "");
  const combined = `${code} ${message}`;
  if (status === 429) return new EmailAuthError("Too many attempts. Wait a minute and try again.", 429);
  if (/INVALID_ORIGIN|MISSING_OR_NULL_ORIGIN/i.test(combined)) {
    return new EmailAuthError("Email sign-in is not configured for this deployment.", 503);
  }
  if (/INVALID_CALLBACK_URL|invalid callbackurl/i.test(combined)) {
    return new EmailAuthError("Email sign-in is not configured for this deployment.", 503);
  }
  if (/INVALID_EMAIL_OR_PASSWORD|invalid email or password/i.test(combined)) {
    return new EmailAuthError("Incorrect email or password.", 401);
  }
  if (/USER_ALREADY_EXISTS|already exists|already been registered/i.test(combined)) {
    return new EmailAuthError("An account with this email already exists. Sign in instead.", 409);
  }
  if (/PASSWORD_TOO_SHORT|password too short/i.test(combined)) {
    return new EmailAuthError("Use at least 8 characters for your password.", 400);
  }
  if (/INVALID_OTP|OTP_EXPIRED|otp.*expired|invalid otp/i.test(combined)) {
    return new EmailAuthError("That code isn't right or has expired. Request a new code.", 400);
  }
  if (/TOO_MANY_ATTEMPTS|too many requests/i.test(combined)) {
    return new EmailAuthError("Too many attempts. Wait a minute and try again.", 429);
  }
  if (/EMAIL_NOT_VERIFIED|email.*not.*verified/i.test(combined)) {
    return new EmailAuthError("Verify your email before signing in.", 403);
  }
  if (/EMAIL_ALREADY_VERIFIED|already verified/i.test(combined)) {
    return new EmailAuthError("Your email is already verified.", 409);
  }
  if (/INVALID_EMAIL|invalid email/i.test(combined)) return new EmailAuthError("Enter a valid email address.", 400);
  return new EmailAuthError(status >= 500 ? "Email sign-in is temporarily unavailable." : "We could not complete email sign-in. Try again.", status >= 500 ? 503 : 400);
}

async function neonAuth(path: string, body: Record<string, unknown>): Promise<AuthPayload> {
  const base = authBase();
  const origin = new URL(base).origin;
  let response: Response;
  try {
    response = await fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Origin: origin },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
    });
  } catch {
    throw new EmailAuthError("Email sign-in is temporarily unavailable. Try again in a moment.", 503);
  }
  const payload = await response.json().catch(() => null) as AuthPayload | null;
  if (!response.ok) throw upstreamError(response.status, payload);
  return payload ?? {};
}

function fromAuthUser(payload: AuthPayload): { authUserId: string; email: string; name?: string } {
  const user = payload.user;
  if (!user || typeof user.id !== "string" || typeof user.email !== "string") {
    throw new EmailAuthError("Email sign-in returned an invalid account. Try again.", 502);
  }
  const email = normalizeEmail(user.email);
  if (emailProblem(email)) throw new EmailAuthError("Email sign-in returned an invalid address.", 502);
  return { authUserId: user.id, email, name: typeof user.name === "string" ? user.name.trim().slice(0, 80) || undefined : undefined };
}

function tokenHash(token: string) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function accountDepositAddress(account: Pick<EmailAccount, "owner" | "accountId">) {
  const { vault } = publicConfig();
  if (!vault || !account.owner || !account.accountId || !/^[0-9]+$/.test(account.accountId)) return undefined;
  try { return muxedDepositAddress(vault, BigInt(account.accountId)); }
  catch { return undefined; }
}

export function publicEmailSession(record: EmailAccount | EmailSessionRecord): EmailSession {
  return {
    email: record.email,
    name: record.name,
    owner: record.owner,
    depositAddress: accountDepositAddress(record),
    linked: !!record.owner,
  };
}

async function storeForEmail() {
  const store = sharedJournal();
  const { vault } = publicConfig();
  if (vault) await bindSharedVault(store, vault);
  return store;
}

async function createSession(account: { email: string; authUserId: string; name?: string }) {
  const store = await storeForEmail();
  await store.saveEmailAccount(account);
  const raw = randomBytes(32).toString("base64url");
  const expiresAt = Math.floor(Date.now() / 1_000) + SESSION_TTL_SECONDS;
  await store.createEmailSession(tokenHash(raw), account.email, expiresAt);
  const saved = await store.getEmailAccount(account.email);
  if (!saved) throw new EmailAuthError("Email account could not be saved. Try again.", 503);
  return { token: raw, expiresAt, session: publicEmailSession(saved) };
}

export async function signUpEmail(input: { email: string; password: string; name?: string }) {
  const email = normalizeEmail(input.email);
  const name = (input.name ?? "").trim().replace(/\s+/g, " ");
  const problem = emailProblem(email) || passwordProblem(input.password) || emailNameProblem(name);
  if (problem) throw new EmailAuthError(problem, 400);
  const payload = await neonAuth("/sign-up/email", {
    email,
    password: input.password,
    name: name || email.split("@")[0],
    rememberMe: true,
  });
  const user = fromAuthUser(payload);
  if (!payload.token) return { verificationRequired: true as const, email: user.email };
  return { verificationRequired: false as const, ...(await createSession(user)) };
}

export async function signInEmail(input: { email: string; password: string }) {
  const email = normalizeEmail(input.email);
  const problem = emailProblem(email) || passwordProblem(input.password);
  if (problem) throw new EmailAuthError(problem, 400);
  const payload = await neonAuth("/sign-in/email", { email, password: input.password, rememberMe: true });
  return createSession(fromAuthUser(payload));
}

export function emailOtpPurpose(value: unknown): EmailOtpPurpose {
  if (value === "signup" || value === "signin") return value;
  if (value === undefined || value === null || value === "") return "signin";
  throw new EmailAuthError("Invalid verification request.", 400);
}

export async function sendEmailCode(input: { email: string; purpose?: EmailOtpPurpose }) {
  const email = normalizeEmail(input.email);
  const problem = emailProblem(email);
  if (problem) throw new EmailAuthError(problem, 400);
  const type = input.purpose === "signup" ? "email-verification" : "sign-in";
  await neonAuth("/email-otp/send-verification-otp", { email, type });
  return { sent: true };
}

export async function verifyEmailCode(input: { email: string; otp: string; purpose?: EmailOtpPurpose; password?: string }) {
  const email = normalizeEmail(input.email);
  const otp = input.otp.trim();
  const problem = emailProblem(email);
  if (problem) throw new EmailAuthError(problem, 400);
  if (!/^\d{4,8}$/.test(otp)) throw new EmailAuthError("Enter the numeric code from your email.", 400);
  if (input.purpose === "signup") {
    let verified: AuthPayload | undefined;
    try {
      verified = await neonAuth("/email-otp/verify-email", { email, otp });
    } catch (error) {
      const alreadyVerified = error instanceof EmailAuthError && /already verified/i.test(error.message);
      if (!alreadyVerified || !input.password) throw error;
    }
    if (verified?.token && verified.user) return createSession(fromAuthUser(verified));
    if (!input.password) {
      throw new EmailAuthError("Your email is verified. Sign in with your password to continue.", 401);
    }
    return signInEmail({ email, password: input.password });
  }
  const payload = await neonAuth("/sign-in/email-otp", { email, otp });
  if (!payload.token) throw new EmailAuthError("That code was accepted but sign-in did not complete. Try signing in with your password.", 401);
  return createSession(fromAuthUser(payload));
}

export function emailTokenFrom(request: Request) {
  const cookie = request.headers.get("cookie") ?? "";
  for (const entry of cookie.split(";")) {
    const separator = entry.indexOf("=");
    if (separator < 0) continue;
    if (entry.slice(0, separator).trim() !== EMAIL_SESSION_COOKIE) continue;
    const value = decodeURIComponent(entry.slice(separator + 1).trim());
    return /^[A-Za-z0-9_-]{20,200}$/.test(value) ? value : undefined;
  }
  return undefined;
}

export async function readEmailSession(request: Request) {
  const token = emailTokenFrom(request);
  if (!token) return undefined;
  const store = await storeForEmail();
  const record = await store.getEmailSession(tokenHash(token));
  return record ? { token, session: publicEmailSession(record) } : undefined;
}

export async function requireEmailSession(request: Request) {
  const current = await readEmailSession(request);
  if (!current) throw new EmailAuthError("Sign in with your email to continue.", 401);
  return current;
}

export async function signOutEmail(request: Request) {
  const token = emailTokenFrom(request);
  if (token) await (await storeForEmail()).deleteEmailSession(tokenHash(token));
}

export async function bindEmailOwner(request: Request, owner: string) {
  const current = await requireEmailSession(request);
  if (!StrKey.isValidContract(owner)) {
    throw new EmailAuthError("Create a passkey smart account before linking this email.", 400);
  }
  const config = publicConfig();
  if (!config.vault) throw new EmailAuthError("The Stellar vault is not configured.", 503);
  let rawId: unknown;
  try {
    rawId = await readContract(config, "account_id", stellarAddress(owner));
  } catch {
    throw new EmailAuthError("We could not verify your passkey account on Stellar. Try again in a moment.", 503);
  }
  if (rawId === null || rawId === undefined) {
    throw new EmailAuthError("Register your passkey account before claiming a deposit address.", 409);
  }
  let accountIdValue: bigint;
  try {
    accountIdValue = BigInt(rawId as bigint | number | string);
  } catch {
    throw new EmailAuthError("Your vault account is not ready yet. Try again in a moment.", 409);
  }
  if (accountIdValue < 1n || accountIdValue >= 1n << 64n) {
    throw new EmailAuthError("Your vault account is not ready yet. Try again in a moment.", 409);
  }
  const accountId = accountIdValue.toString();
  try {
    const account = await (await storeForEmail()).bindEmailOwner(current.session.email, owner, accountId);
    return publicEmailSession(account);
  } catch (error) {
    if (error instanceof EmailOwnerTakenError) throw new EmailAuthError(error.message, 409);
    throw error;
  }
}

function cookieSecure(request: Request) {
  return request.headers.get("x-forwarded-proto") === "https" || new URL(request.url).protocol === "https:";
}

export function sessionCookie(request: Request, token: string, maxAge = SESSION_TTL_SECONDS) {
  return `${EMAIL_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cookieSecure(request) ? "; Secure" : ""}`;
}

export function clearSessionCookie(request: Request) {
  return sessionCookie(request, "", 0);
}

export function emailAuthEnabled() {
  return Boolean(process.env.NEON_AUTH_BASE_URL?.trim());
}

export function assertSameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin) return;
  const allowed = new Set<string>();
  const requestOrigin = new URL(request.url).origin;
  allowed.add(requestOrigin);
  if (process.env.APP_ORIGIN) allowed.add(process.env.APP_ORIGIN.replace(/\/$/, ""));
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const proto = request.headers.get("x-forwarded-proto") ?? new URL(request.url).protocol.replace(":", "");
  if (host) allowed.add(`${proto}://${host}`);
  if (!allowed.has(origin)) throw new EmailAuthError("Cross-origin request rejected.", 403);
}
