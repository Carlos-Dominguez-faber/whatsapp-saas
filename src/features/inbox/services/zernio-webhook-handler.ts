// Zernio webhook handler — signature verification + event parsing (Fase 2).
// Mirrors kapso-webhook-handler.ts so the route stays a near-copy.
//
// Contract (docs.zernio.com/webhooks):
// - Event name in the `X-Zernio-Event` header (body also carries `event`).
// - Signature: `X-Zernio-Signature` = lowercase-hex HMAC-SHA256 of the RAW
//   body with the endpoint secret. No timestamp → replay protection leans on
//   the messages.wamid unique index, same as Kapso.
// - At-least-once delivery: dedupe on the event `id` (also X-Zernio-Event-Id);
//   the wamid dedupe in processInbound covers inbound messages.

import { createHmac, timingSafeEqual } from "node:crypto";
import { extractWebhookError, type WhatsAppError } from "./whatsapp-errors";

export function verifyZernioSignature(
  rawBody: string,
  header: string | null,
  secret: string,
): boolean {
  try {
    if (!header) return false;

    const received = header.trim().replace(/^sha256=/i, "");
    if (!/^[0-9a-f]+$/i.test(received)) return false;

    const expected = createHmac("sha256", secret).update(rawBody).digest("hex");

    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(received.toLowerCase(), "utf8");
    if (a.length !== b.length) return false;

    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** Resolves the event name: header first, body `event` as fallback. */
export function resolveEventName(header: string | null, body: unknown): string | null {
  if (header && header.trim()) return header.trim();
  if (typeof body === "object" && body !== null) {
    const event = (body as Record<string, unknown>).event;
    if (typeof event === "string" && event) return event;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/**
 * The account that received the event (its Zernio accountId) — used to check
 * the ?wsid routing against the workspace's configured zernio_account_id.
 */
export function eventAccountId(body: unknown): string | null {
  const account = asRecord(asRecord(body)?.account);
  return asString(account?.accountId) ?? asString(account?.id);
}

export interface NormalizedZernioInbound {
  /** Zernio accountId that received the message (routing check) */
  accountId: string | null;
  /** Contact's platform id (instagram/facebook user id) */
  from: string;
  /** Clamped message type — valid public.message_type enum value */
  type: string;
  rawType: string;
  text: string | null;
  /** Zernio's own message id — our dedupe key (messages.wamid) */
  wamid: string;
  customerName: string | null;
  createTime: string;
  /** Direct CDN link; expires — download promptly, never persist (SEC-08 note) */
  mediaLink: string | null;
  mediaMime: string | null;
}

/** Valid public.message_type enum values — the DB rejects anything else. */
const MESSAGE_TYPE_ENUM = new Set([
  "text",
  "audio",
  "image",
  "document",
  "video",
  "sticker",
  "location",
  "template",
  "system",
]);

/**
 * Zernio attachment types → our message_type enum. "file" carries no enum of
 * its own → document; "share" (reels, posts, story mentions) is not a media
 * we can render → text, keeping the platform link in the text itself.
 */
function toMessageType(raw: string, attachmentType: string | null): string {
  if (raw === "voice") return "audio";
  if (attachmentType === "file") return "document";
  if (MESSAGE_TYPE_ENUM.has(raw)) return raw;
  return "text";
}

export function parseInbound(
  body: unknown,
  eventName: string | null,
): NormalizedZernioInbound | null {
  try {
    if (eventName !== "message.received") return null;
    const event = asRecord(body);
    if (!event) return null;

    const message = asRecord(event.message);
    if (!message) return null;

    // Outbound copies come through message.sent, never message.received —
    // but guard anyway: we only answer contacts.
    if (message.direction === "outgoing") return null;

    const wamid = asString(message.id);
    if (!wamid) return null;

    const sender = asRecord(message.sender);
    const from =
      asString(sender?.id) ??
      asString(sender?.phoneNumber) ??
      asString(sender?.username);
    if (!from) return null;

    const account = asRecord(event.account);
    const accountId = asString(account?.accountId) ?? asString(account?.id);

    const platform = asString(message.platform) ?? "";
    if (
      platform &&
      !["instagram", "facebook", "whatsapp"].includes(platform)
    ) {
      // Telegram/X/etc. connected to the same Zernio profile are out of
      // scope (BLUEPRINT: solo IG + FB por ahora).
      return null;
    }

    let text = asString(message.text);
    let mediaLink: string | null = null;
    let mediaMime: string | null = null;
    let attachmentType: string | null = null;

    const attachments = Array.isArray(message.attachments)
      ? (message.attachments as unknown[])
      : [];
    const first = asRecord(attachments[0]);
    if (first) {
      attachmentType = asString(first.type);
      mediaLink = asString(first.url);
      mediaMime = asString(first.mimeType);
      // Instagram/Facebook: attachment without text → "[Multimedia]".
      if (text === null) text = "[Multimedia]";
    }

    // There is no per-message type field beyond the attachments: text when
    // there is no attachment, the attachment type otherwise.
    const rawType = attachmentType ?? "text";

    // Sent time: ISO 8601 per the docs (sentAt), fallback to the event time.
    const sentAtRaw = asString(message.sentAt);
    const createTime =
      sentAtRaw && !Number.isNaN(Date.parse(sentAtRaw))
        ? new Date(Date.parse(sentAtRaw)).toISOString()
        : typeof event.timestamp === "string" &&
            !Number.isNaN(Date.parse(event.timestamp))
          ? new Date(Date.parse(event.timestamp)).toISOString()
          : new Date().toISOString();

    const customerName =
      asString(sender?.name) ??
      asString(sender?.username) ??
      asString(sender?.phoneNumber);

    return {
      accountId,
      from,
      type: toMessageType(rawType, attachmentType),
      rawType,
      text,
      wamid,
      customerName,
      createTime,
      mediaLink,
      mediaMime,
    };
  } catch {
    return null;
  }
}

/** Status events Zernio emits for outbound messages, mapped to our statuses. */
const STATUS_EVENTS: Record<string, string> = {
  "message.sent": "sent",
  "message.delivered": "delivered",
  "message.read": "read",
  "message.failed": "failed",
};

export interface ParsedStatus {
  wamid: string;
  status: string;
  /** Only on 'failed': why, already translated for the team. */
  error: WhatsAppError | null;
}

export function parseStatusUpdate(
  body: unknown,
  eventName: string | null,
): ParsedStatus | null {
  try {
    if (!eventName) return null;
    const status = STATUS_EVENTS[eventName];
    if (!status) return null;

    const event = asRecord(body);
    const message = asRecord(event?.message);
    const wamid = asString(message?.id);
    if (!wamid) return null;

    // A 'failed' without a reason is the silent red icon — same rule as
    // Kapso: always produce a WhatsAppError, walking the envelope candidates.
    let error: WhatsAppError | null = null;
    if (status === "failed") {
      const detail = extractWebhookError(event);
      error =
        detail ??
        ({
          code: null,
          message: "Zernio/la plataforma rechazó el envío",
          retryable: false,
          detail: null,
          source: "webhook",
          httpStatus: null,
          fbtraceId: null,
        } satisfies WhatsAppError);
    }
    return { wamid, status, error };
  } catch {
    return null;
  }
}

/** True when the event is one of Zernio's outbound status events. */
export function isStatusEvent(eventName: string | null): boolean {
  return eventName !== null && eventName in STATUS_EVENTS;
}
