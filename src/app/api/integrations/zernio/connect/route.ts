import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import {
  ensureProfile,
  getConnectUrl,
  ZERNIO_DM_PLATFORMS,
} from "@/features/inbox/services/zernio-client";

// Starts Zernio's OAuth flow for a workspace (T-2.1.1/T-2.1.3). Auth-gated:
// the API key is typed in Settings and never leaves the server — here it is
// used once to (1) find-or-create the workspace's Zernio profile
// (externalId = workspace id, the multi-tenant routing key the webhooks carry
// back) and (2) get the hosted authUrl for Instagram or Facebook.
//
// The callback comes back on /api/integrations/zernio/callback?wsid=… (our
// own params survive Zernio's redirect).

const bodySchema = z.object({
  apiKey: z.string().min(1, "API key requerida"),
  platform: z.enum(ZERNIO_DM_PLATFORMS),
  workspaceId: z.string().uuid("workspaceId inválido"),
});

export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: parsed.error.issues[0].message },
      { status: 400 },
    );
  }
  const { apiKey, platform, workspaceId } = parsed.data;

  try {
    const profile = await ensureProfile({
      apiKey,
      workspaceId,
      name: `AWHatsapp ${workspaceId.slice(0, 8)}`,
    });
    const redirectUrl = `${req.nextUrl.origin}/api/integrations/zernio/callback?wsid=${workspaceId}`;
    const { authUrl } = await getConnectUrl({
      apiKey,
      platform,
      profileId: profile.id,
      redirectUrl,
    });
    return NextResponse.json({ ok: true, authUrl, profileId: profile.id });
  } catch (err) {
    console.error(
      "[integrations/zernio/connect] error:",
      err instanceof Error ? err.message : "unknown",
    );
    return NextResponse.json({
      ok: false,
      error: "No se pudo iniciar la conexión con Zernio (¿API Key válida?)",
    });
  }
}
