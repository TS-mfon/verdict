import { BodyTooLarge, readBoundedText } from "../../../lib/bounded-body.ts";
import { ProfileValidationError, profileInput, publicProfile, validProfileOwner } from "../../../lib/profile.ts";
import { bindSharedVault, sharedJournal } from "../../../server/shared-journal.ts";
import { publicConfig } from "../../../lib/server-config.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_PROFILE_BYTES = 1_600_000;

function unavailable(error: unknown) {
  const detail = error instanceof Error ? error.message : "";
  console.error("Profile store unavailable.", detail.replace(/postgres(?:ql)?:\/\/\S+/gi, "[database]").slice(0, 200));
  return Response.json({ error: "Profiles are temporarily unavailable. Try again shortly." }, { status: 503 });
}

async function journal() {
  const store = sharedJournal();
  const { vault } = publicConfig();
  if (vault) await bindSharedVault(store, vault);
  return store;
}

export async function GET(request: Request) {
  const owner = new URL(request.url).searchParams.get("owner")?.trim() ?? "";
  if (!validProfileOwner(owner)) return Response.json({ error: "Connect a valid Stellar account first." }, { status: 400 });
  try {
    const profile = await (await journal()).getProfile(owner);
    return Response.json({ profile: publicProfile(profile ?? { owner }) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return unavailable(error); }
}

export async function PUT(request: Request) {
  let input;
  try {
    const text = await readBoundedText(request.body, MAX_PROFILE_BYTES,
      AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]));
    input = profileInput(JSON.parse(text) as Record<string, unknown>);
  } catch (error) {
    if (error instanceof BodyTooLarge) return Response.json({ error: "The profile picture must be under 1 MB." }, { status: 413 });
    if (error instanceof ProfileValidationError) return Response.json({ error: error.message }, { status: 400 });
    return Response.json({ error: "Check your profile details and try again." }, { status: 400 });
  }
  try {
    const store = await journal();
    if (input.username) {
      const existing = await store.findProfileByUsername(input.username);
      if (existing && existing.owner !== input.owner) return Response.json({ error: "That username is already taken." }, { status: 409 });
    }
    const profile = await store.saveProfile(input.owner, {
      username: input.username,
      displayName: input.displayName,
      bio: input.bio,
      avatar: input.avatar,
    });
    return Response.json({ profile: publicProfile(profile) });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "23505" || /UNIQUE constraint failed/i.test(error instanceof Error ? error.message : "")) {
      return Response.json({ error: "That username is already taken." }, { status: 409 });
    }
    return unavailable(error);
  }
}
