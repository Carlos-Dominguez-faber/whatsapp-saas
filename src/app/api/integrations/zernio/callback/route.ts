import { NextRequest, NextResponse } from "next/server";
import { createClient as createSbClient } from "@supabase/supabase-js";

// Zernio OAuth callback (T-2.1.2). Zernio redirects the merchant here with
// `connected`, `accountId`, `username`, `profileId` (+ our own `wsid`, which
// survives the redirect). This endpoint is NOT auth-gated — it cannot be,
// it's a browser redirect — so it does exactly one thing: stamp the returned
// accountId into the workspace's Zernio integration config, then bounce the
// merchant back to Settings. The workspace id comes from ?wsid, which only
// someone who opened Settings could have embedded in the redirect_url.
//
// Nothing secret is stored here (accountId is a public identifier); the
// credentials were already saved by the Settings form.

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const wsid = params.get("wsid");
  const error = params.get("error");
  const settingsUrl = new URL("/settings", request.nextUrl.origin);

  if (error) {
    console.warn("[integrations/zernio/callback] OAuth error:", error);
    settingsUrl.searchParams.set("zernio", "error");
    return NextResponse.redirect(settingsUrl);
  }
  if (!wsid) {
    return NextResponse.json({ error: "Missing wsid" }, { status: 400 });
  }
  if (params.get("connected") !== "instagram" && params.get("connected") !== "facebook") {
    settingsUrl.searchParams.set("zernio", "error");
    return NextResponse.redirect(settingsUrl);
  }

  const accountId = params.get("accountId");
  if (!accountId) {
    settingsUrl.searchParams.set("zernio", "error");
    return NextResponse.redirect(settingsUrl);
  }

  const supabase = createSbClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );

  const { data: row } = await supabase
    .from("integrations")
    .select("id, config")
    .eq("workspace_id", wsid)
    .eq("provider", "zernio")
    .maybeSingle();

  if (!row) {
    // No Zernio row yet — the merchant must save the integration in Settings
    // first (that is where credentials live). Surface a clear state.
    settingsUrl.searchParams.set("zernio", "no_row");
    return NextResponse.redirect(settingsUrl);
  }

  const config: Record<string, unknown> = {
    ...(typeof row.config === "object" && row.config !== null
      ? (row.config as Record<string, unknown>)
      : {}),
    zernio_account_id: accountId,
  };
  const username = params.get("username");
  if (username) config.zernio_username = username;
  const profileId = params.get("profileId");
  if (profileId) config.zernio_profile_id = profileId;

  const { error: updateError } = await supabase
    .from("integrations")
    .update({ config })
    .eq("id", row.id);

  settingsUrl.searchParams.set(
    "zernio",
    updateError ? "error" : "connected",
  );
  if (updateError) {
    console.error(
      "[integrations/zernio/callback] config update failed:",
      updateError.message,
    );
  }
  return NextResponse.redirect(settingsUrl);
}
