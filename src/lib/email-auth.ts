export const EMAIL_SESSION_COOKIE = "verdict_email_session";

export type EmailOtpPurpose = "signup" | "signin";

export type EmailSession = {
  email: string;
  name?: string;
  owner?: string;
  depositAddress?: string;
  linked: boolean;
};

export function normalizeEmail(value: string) {
  return value.trim().toLowerCase();
}

export function emailProblem(value: string) {
  const email = normalizeEmail(value);
  if (!email) return "Enter your email address.";
  if (email.length > 254) return "That email address is too long.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return "Enter a valid email address.";
  return "";
}

export function passwordProblem(value: string) {
  if (value.length < 8) return "Use at least 8 characters for your password.";
  if (value.length > 128) return "Keep your password under 128 characters.";
  return "";
}

export function emailNameProblem(value: string) {
  if (value.length > 80) return "Keep your name under 80 characters.";
  if (/[\u0000-\u001f\u007f]/.test(value)) return "Your name contains unsupported characters.";
  return "";
}
