import assert from "node:assert/strict";
import { test } from "node:test";
import { whatsappSender } from "./whatsapp-sender.ts";

// A sender without the id it sends from must say so — before calling the
// provider, whose answer to an empty id is opaque.

let fetchCalls = 0;
let lastFetchBody: string | null = null;
globalThis.fetch = (async (_url, init?: RequestInit) => {
  fetchCalls++;
  lastFetchBody = typeof init?.body === "string" ? init.body : null;
  // One body that satisfies every client: Kapso reads messages[0].id,
  // Zernio reads data.messageId.
  return new Response(
    JSON.stringify({
      messages: [{ id: "wamid.1" }],
      success: true,
      data: { messageId: "msg_zrn_1", conversationId: "conv_zrn_1" },
    }),
    { status: 200 },
  );
}) as typeof fetch;

test("Kapso without phone_number_id names the missing setting", async () => {
  fetchCalls = 0;
  const sender = whatsappSender("kapso", { kapso_api_key: "kp" }, { phone_number_id: "" });
  await assert.rejects(sender.sendText("+15550001111", "hola"), /Falta el Phone Number ID de Kapso/);
  await assert.rejects(
    sender.sendTemplate({ to: "+15550001111", templateName: "t" }),
    /Falta el Phone Number ID de Kapso/,
  );
  assert.equal(fetchCalls, 0, "the provider is never called");
});

test("YCloud without its number names the missing setting", async () => {
  fetchCalls = 0;
  const sender = whatsappSender("ycloud", { ycloud_api_key: "yk" }, {});
  await assert.rejects(sender.sendText("+5215550001111", "hola"), /Falta el número de WhatsApp de YCloud/);
  assert.equal(fetchCalls, 0);
});

test("a configured Kapso sender still sends", async () => {
  fetchCalls = 0;
  const sender = whatsappSender("kapso", { kapso_api_key: "kp" }, { phone_number_id: "pn_1" });
  const sent = await sender.sendText("+15550001111", "hola");
  assert.equal(sent.wamid, "wamid.1");
  assert.equal(fetchCalls, 1);
});

// Fase 3: Conecta is still saved-and-selectable with a stub sender — nothing
// may reach the wire until its connector lands.

test("conecta refuses to send while its connector is unbuilt", async () => {
  fetchCalls = 0;
  const sender = whatsappSender("conecta", { conecta_org_key: "ck_org_1" }, {});
  await assert.rejects(sender.sendText("+15550001111", "hola"), /en construcción/);
  await assert.rejects(
    sender.sendTemplate({ to: "+15550001111", templateName: "t" }),
    /en construcción/,
  );
  assert.equal(fetchCalls, 0, "the network is never touched");
});

// Fase 2: Zernio sends for real. Without the Account ID it names the setting;
// with one, it POSTs the inbox conversation and maps Zernio's messageId to our
// wamid (what message.delivered/read come back keyed by).

test("zernio without account id names the missing setting", async () => {
  fetchCalls = 0;
  const sender = whatsappSender("zernio", { zernio_api_key: "sk_1" }, {});
  await assert.rejects(sender.sendText("17814000000000", "hola"), /Falta el Account ID de Zernio/);
  assert.equal(fetchCalls, 0);
});

test("zernio has no templates: the 24h window rules instead", async () => {
  fetchCalls = 0;
  const sender = whatsappSender(
    "zernio",
    { zernio_api_key: "sk_1" },
    { zernio_account_id: "acc_ig_1" },
  );
  await assert.rejects(
    sender.sendTemplate({ to: "17814000000000", templateName: "t" }),
    /no usa plantillas/,
  );
  assert.equal(fetchCalls, 0);
});

test("a configured zernio sender sends a DM and maps messageId to wamid", async () => {
  fetchCalls = 0;
  const sender = whatsappSender(
    "zernio",
    { zernio_api_key: "sk_1" },
    { zernio_account_id: "acc_ig_1" },
  );
  const sent = await sender.sendText("+17814000000000", "hola");
  assert.equal(sent.wamid, "msg_zrn_1");
  assert.equal(fetchCalls, 1);
  // The '+' that normalizePhone adds is stripped: the participant id goes to
  // Zernio exactly as the webhook's sender.id carried it.
  const sentBody = JSON.parse(lastFetchBody ?? "{}") as { participantId?: string };
  assert.equal(sentBody.participantId, "17814000000000");
});
