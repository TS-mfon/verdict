import { StrKey } from "@stellar/stellar-sdk";

export const PROFILE_LIMITS = {
  usernameMin: 3,
  usernameMax: 24,
  displayNameMax: 40,
  bioMax: 160,
  avatarBytes: 1_000_000,
} as const;

const reserved = new Set(["admin", "administrator", "verdict", "support", "help", "official", "root", "system", "settings",
  "profile", "markets", "market", "portfolio", "activity", "api", "bot", "moderator", "staff"]);

export type PublicProfile = {
  owner: string;
  username?: string;
  displayName?: string;
  bio?: string;
  avatar?: string;
  linked: boolean;
  telegramUsername?: string;
  createdAt?: number;
  updatedAt?: number;
};

export type ProfileInput = {
  owner: string;
  username?: string | null;
  displayName?: string | null;
  bio?: string | null;
  avatar?: string | null;
};

export class ProfileValidationError extends Error {}

export function validProfileOwner(value: string | undefined | null) {
  if (typeof value !== "string" || value.length < 50 || value.length > 64) return false;
  return StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value);
}

export function normalizeUsername(value: string) {
  return value.trim().toLocaleLowerCase();
}

export function usernameProblem(value: string) {
  if (value.length < PROFILE_LIMITS.usernameMin || value.length > PROFILE_LIMITS.usernameMax) {
    return `Use ${PROFILE_LIMITS.usernameMin}–${PROFILE_LIMITS.usernameMax} characters.`;
  }
  if (!/^[a-z0-9_]+$/.test(value)) return "Use lowercase letters, numbers, and underscores only.";
  if (reserved.has(value)) return "That username is reserved.";
  return "";
}

export function avatarDataUrl(value: string) {
  if (!value.startsWith("data:image/")) throw new ProfileValidationError("Choose a PNG, JPEG, or WebP image.");
  const match = /^data:image\/(png|jpeg|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(value);
  if (!match) throw new ProfileValidationError("The profile picture must be a PNG, JPEG, or WebP image.");
  const base64 = match[2];
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const bytes = Math.floor(base64.length * 3 / 4) - padding;
  if (bytes <= 0) throw new ProfileValidationError("That profile picture is empty.");
  if (bytes > PROFILE_LIMITS.avatarBytes) throw new ProfileValidationError("Profile pictures must be under 1 MB.");
  return value;
}

export function profileInput(body: Record<string, unknown>): ProfileInput {
  const owner = typeof body.owner === "string" ? body.owner.trim() : "";
  if (!validProfileOwner(owner)) throw new ProfileValidationError("Connect a valid Stellar account first.");
  const output: ProfileInput = { owner };
  if ("username" in body) {
    if (body.username === null || body.username === "") output.username = null;
    else if (typeof body.username !== "string") throw new ProfileValidationError("Username must be text.");
    else {
      const username = normalizeUsername(body.username);
      const problem = usernameProblem(username);
      if (problem) throw new ProfileValidationError(problem);
      output.username = username;
    }
  }
  if ("displayName" in body) {
    if (body.displayName === null || body.displayName === "") output.displayName = null;
    else if (typeof body.displayName !== "string") throw new ProfileValidationError("Display name must be text.");
    else {
      const displayName = body.displayName.trim().replace(/\s+/g, " ");
      if (displayName.length > PROFILE_LIMITS.displayNameMax) throw new ProfileValidationError(`Keep your display name under ${PROFILE_LIMITS.displayNameMax} characters.`);
      if (/[\u0000-\u001f\u007f]/.test(displayName)) throw new ProfileValidationError("Display name contains unsupported characters.");
      output.displayName = displayName || null;
    }
  }
  if ("bio" in body) {
    if (body.bio === null || body.bio === "") output.bio = null;
    else if (typeof body.bio !== "string") throw new ProfileValidationError("Bio must be text.");
    else {
      const bio = body.bio.trim();
      if (bio.length > PROFILE_LIMITS.bioMax) throw new ProfileValidationError(`Keep your bio under ${PROFILE_LIMITS.bioMax} characters.`);
      output.bio = bio || null;
    }
  }
  if ("avatar" in body) {
    if (body.avatar === null || body.avatar === "") output.avatar = null;
    else if (typeof body.avatar !== "string") throw new ProfileValidationError("Profile picture is invalid.");
    else output.avatar = avatarDataUrl(body.avatar);
  }
  return output;
}

export function publicProfile(profile: {
  owner: string;
  username?: string;
  displayName?: string;
  bio?: string;
  avatar?: string;
  telegramChatId?: string;
  telegramUsername?: string;
  createdAt?: number;
  updatedAt?: number;
}): PublicProfile {
  return {
    owner: profile.owner,
    username: profile.username,
    displayName: profile.displayName,
    bio: profile.bio,
    avatar: profile.avatar,
    linked: !!profile.telegramChatId,
    telegramUsername: profile.telegramUsername,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}
