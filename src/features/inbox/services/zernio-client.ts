// Zernio connector — Instagram + Facebook DMs (Fase 2 of
// BLUEPRINT-ampliacion-multicanal). Pure `fetch`, like every other provider in
// this app: no `@zernio/node` dependency, the REST surface is small.
//
// Docs: https://docs.zernio.com (every page also as .md). Key facts baked in:
// - Base URL https://zernio.com/api/v1, auth `Authorization: Bearer <apiKey>`.
// - Sending = POST /v1/inbox/conversations with accountId + participantId:
//   if a conversation with that person exists the message joins it, otherwise
//   one is created. On Instagram/Facebook the CONTACT writes first (Meta
//   window), so "create" is really "join existing" in the bot's daily work.
// - The send answers 200 = accepted; delivered/read arrive by webhook, keyed
//   by data.messageId (which we store as the message's wamid).
// - Connect = GET /v1/connect/{platform}?profileId&redirect_url → the user's
//   browser opens authUrl; our redirect_url gets back ?connected&accountId.

export const ZERNIO_BASE = "https://zernio.com/api/v1";

/** Platforms this connector answers DMs on (Zernio's own platform names). */
export const ZERNIO_DM_PLATFORMS = ["instagram", "facebook"] as const;
export type ZernioDmPlatform = (typeof ZERNIO_DM_PLATFORMS)[number];

export class ZernioError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "ZernioError";
    this.status = status;
    this.body = body;
  }
}

/** Pulls a human message out of Zernio's error envelope. */
function extractErrorMessage(body: unknown): string | null {
  if (typeof body === "object" && body !== null) {
    const rec = body as Record<string, unknown>;
    if (typeof rec.error === "string") return rec.error;
    if (typeof rec.message === "string") return rec.message;
    if (typeof rec.code === "string") return rec.code;
  }
  return null;
}

async function zernioFetch(
  url: string,
  apiKey: string,
  init: RequestInit,
  context: string,
): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Non-JSON error pages happen on 5xx; keep body null.
  }
  if (!response.ok) {
    const reason = extractErrorMessage(body) ?? response.statusText;
    throw new ZernioError(
      `[zernio] ${context} failed (${response.status}): ${reason}`,
      response.status,
      body,
    );
  }
  return body;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

export interface ConnectUrl {
  authUrl: string;
}

/**
 * Starts the OAuth flow: GET /v1/connect/{platform}. `scopes=messaging` keeps
 * the consent screen to what the inbox needs (identity + messaging) — asking
 * for posting/analytics the bot never uses only spooks the merchant.
 *
 * `profileId` is the Zernio profile (one per workspace — multi-tenant model,
 * docs.zernio.com/multi-tenant). Create it with `ensureProfile` below.
 */
export async function getConnectUrl(params: {
  apiKey: string;
  platform: ZernioDmPlatform;
  profileId: string;
  redirectUrl: string;
}): Promise<ConnectUrl> {
  const query = new URLSearchParams({
    profileId: params.profileId,
    scopes: "messaging",
    redirect_url: params.redirectUrl,
  });
  const data = (await zernioFetch(
    `${ZERNIO_BASE}/connect/${params.platform}?${query}`,
    params.apiKey,
    { method: "GET" },
    "connect url",
  )) as Record<string, unknown>;
  const authUrl = typeof data?.authUrl === "string" ? data.authUrl : null;
  if (!authUrl) {
    // A 2xx without authUrl is an API contract break, not a user error.
    throw new ZernioError(
      "[zernio] connect url response has no authUrl",
      500,
      data,
    );
  }
  return { authUrl };
}

export interface ZernioProfile {
  id: string;
  externalId: string | null;
}

/**
 * Finds the workspace's profile by its externalId (= workspace id), creating
 * it on first use. This is what makes one Zernio account serve many tenants:
 * every connected account and webhook event carries the profile back.
 */
export async function ensureProfile(params: {
  apiKey: string;
  workspaceId: string;
  name: string;
}): Promise<ZernioProfile> {
  const listUrl = `${ZERNIO_BASE}/profiles?externalId=${encodeURIComponent(params.workspaceId)}`;
  const existing = (await zernioFetch(
    listUrl,
    params.apiKey,
    { method: "GET" },
    "list profiles",
  )) as { data?: unknown };
  const rows = Array.isArray(existing?.data) ? existing.data : [];
  const found = rows
    .map(asRecord)
    .find((r) => r && (r.id || r._id));
  if (found) {
    return {
      id: (found.id ?? found._id) as string,
      externalId: params.workspaceId,
    };
  }
  const created = (await zernioFetch(
    `${ZERNIO_BASE}/profiles`,
    params.apiKey,
    {
      method: "POST",
      body: JSON.stringify({
        name: params.name,
        externalId: params.workspaceId,
      }),
    },
    "create profile",
  )) as Record<string, unknown>;
  const profile = asRecord(created?.data) ?? created ?? {};
  const id = (profile.id ?? profile._id) as string | undefined;
  if (!id) {
    throw new ZernioError(
      "[zernio] create profile response has no id",
      500,
      created,
    );
  }
  return { id, externalId: params.workspaceId };
}

export interface ZernioAccount {
  accountId: string;
  platform: string;
  username: string | null;
  isActive: boolean;
}

/** Connected accounts — doubles as the connection test (like Kapso's list). */
export async function listAccounts(apiKey: string): Promise<ZernioAccount[]> {
  const data = (await zernioFetch(
    `${ZERNIO_BASE}/accounts`,
    apiKey,
    { method: "GET" },
    "list accounts",
  )) as { data?: unknown };
  const rows = Array.isArray(data?.data) ? data.data : [];
  return rows
    .map(asRecord)
    .filter((r): r is Record<string, unknown> => r !== null)
    .map((r) => ({
      accountId: (String(r.accountId ?? r._id ?? r.id ?? "")),
      platform: String(r.platform ?? ""),
      username: typeof r.username === "string" ? r.username : null,
      isActive: r.isActive !== false,
    }))
    .filter((a) => a.accountId !== "");
}

export interface SendTextResult {
  /** Zernio message id — the key status webhooks come back with */
  messageId: string;
  conversationId: string | null;
}

/**
 * Sends a text into the conversation with `participantId` (the contact's
 * platform id, what our webhook stores as the sender id). Joins the existing
 * conversation when there is one — no separate lookup needed.
 */
export async function sendText(params: {
  apiKey: string;
  accountId: string;
  participantId: string;
  body: string;
}): Promise<SendTextResult> {
  const data = (await zernioFetch(
    `${ZERNIO_BASE}/inbox/conversations`,
    params.apiKey,
    {
      method: "POST",
      headers: { "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({
        accountId: params.accountId,
        participantId: params.participantId,
        message: params.body,
      }),
    },
    "send text",
  )) as Record<string, unknown>;
  const inner = asRecord(data?.data) ?? data ?? {};
  const messageId =
    typeof inner.messageId === "string"
      ? inner.messageId
      : (typeof inner.messageIds === "object" &&
          inner.messageIds !== null &&
          Array.isArray(inner.messageIds)
          ? String((inner.messageIds as unknown[])[0] ?? "")
          : null);
  if (!messageId) {
    throw new ZernioError(
      "[zernio] send response has no messageId",
      500,
      data,
    );
  }
  return {
    messageId,
    conversationId:
      typeof inner.conversationId === "string" ? inner.conversationId : null,
  };
}
