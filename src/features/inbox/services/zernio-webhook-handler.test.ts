import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  verifyZernioSignature,
  resolveEventName,
  parseInbound,
  parseStatusUpdate,
  isStatusEvent,
  eventAccountId,
} from "./zernio-webhook-handler.ts";

const SECRET = "whsec_test";

function sign(rawBody: string): string {
  return createHmac("sha256", SECRET).update(rawBody).digest("hex");
}

test("verifyZernioSignature accepts the exact raw body", () => {
  const rawBody = JSON.stringify({ event: "message.received" });
  assert.equal(verifyZernioSignature(rawBody, sign(rawBody), SECRET), true);
});

test("verifyZernioSignature rejects a re-serialised body", () => {
  const rawBody = JSON.stringify({ event: "message.received" });
  const tampered = JSON.stringify({ event: "message.received", extra: 1 });
  assert.equal(verifyZernioSignature(rawBody, sign(tampered), SECRET), false);
});

test("verifyZernioSignature rejects a foreign secret and garbage", () => {
  const rawBody = "{}";
  assert.equal(
    verifyZernioSignature(rawBody, sign(rawBody), "whsec_other"),
    false,
  );
  assert.equal(verifyZernioSignature(rawBody, "nothex!", SECRET), false);
  assert.equal(verifyZernioSignature(rawBody, null, SECRET), false);
});

const INBOUND = {
  id: "evt_1",
  event: "message.received",
  message: {
    id: "msg_ig_1",
    conversationId: "conv_1",
    platform: "instagram",
    direction: "incoming",
    text: "¿precio?",
    sender: { id: "17841400000000000", name: "Jane", username: "jane_doe" },
    sentAt: "2027-01-04T14:00:03Z",
  },
  conversation: { id: "conv_1", status: "active" },
  account: {
    accountId: "acc_ig_1",
    platform: "instagram",
  },
  timestamp: "2027-01-04T14:00:04Z",
};

test("resolveEventName prefers the header over body.event", () => {
  assert.equal(resolveEventName("message.received", INBOUND), "message.received");
  assert.equal(resolveEventName(null, INBOUND), "message.received");
});

test("parseInbound normalises an Instagram DM", () => {
  const parsed = parseInbound(INBOUND, "message.received");
  assert.ok(parsed);
  assert.equal(parsed.from, "17841400000000000");
  assert.equal(parsed.wamid, "msg_ig_1");
  assert.equal(parsed.text, "¿precio?");
  assert.equal(parsed.type, "text");
  assert.equal(parsed.accountId, "acc_ig_1");
  assert.equal(parsed.customerName, "Jane");
  assert.equal(parsed.createTime, "2027-01-04T14:00:03.000Z");
});

test("parseInbound ignores outgoing copies and other platforms", () => {
  assert.equal(
    parseInbound(
      { ...INBOUND, message: { ...INBOUND.message, direction: "outgoing" } },
      "message.received",
    ),
    null,
  );
  assert.equal(
    parseInbound(
      { ...INBOUND, message: { ...INBOUND.message, platform: "telegram" } },
      "message.received",
    ),
    null,
  );
  assert.equal(parseInbound(INBOUND, "conversation.started"), null);
});

test("parseInbound maps an image attachment to type image", () => {
  const parsed = parseInbound(
    {
      ...INBOUND,
      message: {
        ...INBOUND.message,
        text: null,
        attachments: [
          { type: "image", url: "https://cdninstagram.com/x.jpg", mimeType: "image/jpeg" },
        ],
      },
    },
    "message.received",
  );
  assert.ok(parsed);
  assert.equal(parsed.type, "image");
  assert.equal(parsed.text, "[Multimedia]");
  assert.equal(parsed.mediaLink, "https://cdninstagram.com/x.jpg");
});

test("parseInbound maps a file attachment to document", () => {
  const parsed = parseInbound(
    {
      ...INBOUND,
      message: {
        ...INBOUND.message,
        attachments: [{ type: "file", url: "https://fbcdn.net/x.pdf" }],
      },
    },
    "message.received",
  );
  assert.ok(parsed);
  assert.equal(parsed.type, "document");
});

test("status events map to sent/delivered/read/failed", () => {
  for (const [event, status] of [
    ["message.sent", "sent"],
    ["message.delivered", "delivered"],
    ["message.read", "read"],
    ["message.failed", "failed"],
  ] as const) {
    assert.equal(isStatusEvent(event), true);
    const parsed = parseStatusUpdate(
      { id: "evt_2", event, message: { id: "msg_zrn_1" } },
      event,
    );
    assert.ok(parsed);
    assert.equal(parsed.wamid, "msg_zrn_1");
    assert.equal(parsed.status, status);
  }
});

test("a failed status always carries an error for the team", () => {
  const parsed = parseStatusUpdate(
    { event: "message.failed", message: { id: "msg_zrn_1" } },
    "message.failed",
  );
  assert.ok(parsed);
  assert.ok(parsed.error, "no silent red icon");
  assert.ok(parsed.error!.message.length > 0);
});

test("eventAccountId reads account.accountId", () => {
  assert.equal(eventAccountId(INBOUND), "acc_ig_1");
  assert.equal(eventAccountId({}), null);
});
