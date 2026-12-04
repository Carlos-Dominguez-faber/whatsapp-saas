// Provider-neutral send surface. dispatch.ts (the SEC-04 single exit point)
// asks for a sender for the workspace's active WhatsApp integration and never
// names a provider: YCloud addresses the sender by its E.164 number, Kapso by
// Meta's phone_number_id in the request path.

import * as ycloud from "./ycloud-client";
import * as kapso from "./kapso-client";
import * as zernio from "./zernio-client";
import {
  WHATSAPP_PROVIDER_LABELS,
  whatsappApiKey,
  type WhatsAppProvider,
} from "./whatsapp-provider";

/** FLAT parameters per component (both providers take Meta's shape). */
export type TemplateComponents = NonNullable<ycloud.TemplateParams["components"]>;

export interface SendResult {
  /** WhatsApp message id — synchronous on Kapso, may arrive later on YCloud */
  wamid?: string;
  /** The provider's own message id (YCloud only), for status reconciliation */
  providerMessageId?: string;
}

export interface WhatsAppSender {
  provider: WhatsAppProvider;
  label: string;
  /** False for a missing/"placeholder" key: dev mode, nothing is sent. */
  live: boolean;
  sendText(to: string, body: string): Promise<SendResult>;
  sendTemplate(params: {
    to: string;
    templateName: string;
    language?: string;
    components?: TemplateComponents;
  }): Promise<SendResult>;
}

/**
 * A setting the workspace is missing, named in Spanish for the team. dispatch
 * shows this message as is: unlike a provider error, it carries no remote text.
 */
export class WhatsAppConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WhatsAppConfigError";
  }
}

/**
 * Without the id it sends from, the provider API answers with an opaque error
 * (Kapso even gets an empty path segment). Name the missing setting instead:
 * dispatch stores this message on the failed outbound, where the team sees it.
 */
function requireSenderId(value: string, what: string, label: string): string {
  if (!value.trim()) {
    throw new WhatsAppConfigError(
      `Falta ${what} de ${label}: complétalo en Configuración → Integraciones → WhatsApp`,
    );
  }
  return value;
}

export function whatsappSender(
  provider: WhatsAppProvider,
  credentials: Record<string, unknown>,
  config: Record<string, unknown>,
): WhatsAppSender {
  const apiKey = whatsappApiKey(provider, credentials);
  const live = Boolean(apiKey && apiKey !== "placeholder");
  const label = WHATSAPP_PROVIDER_LABELS[provider];

  // Conecta is Phase 1 only: its connector lands in Fase 3 of
  // BLUEPRINT-ampliacion-multicanal. WhatsAppConfigError (not a throw) so
  // dispatch records it like any other config gap instead of crashing.
  if (provider === "conecta") {
    const notReady = (): never => {
      throw new WhatsAppConfigError(
        `${label} todavía no puede enviar mensajes: su conector está en construcción (Fase 3). Usa YCloud o Kapso mientras tanto.`,
      );
    };
    return {
      provider,
      label,
      live,
      async sendText(): Promise<SendResult> {
        return notReady();
      },
      async sendTemplate(): Promise<SendResult> {
        return notReady();
      },
    };
  }

  if (provider === "zernio") {
    const configuredAccount = (config.zernio_account_id as string) ?? "";
    const accountId = () =>
      requireSenderId(configuredAccount, "el Account ID", label);
    return {
      provider,
      label,
      live,
      async sendText(to, body) {
        const sent = await zernio.sendText({
          apiKey,
          accountId: accountId(),
          // `to` is the contact's platform id, exactly what the Zernio
          // webhook stores as the sender id and processInbound keeps as
          // the contact's phone. normalizePhone stored it E.164-style with
          // a leading '+', which the Zernio API does not expect.
          participantId: to.replace(/^\+/, ""),
          body,
        });
        // Zernio's messageId is what message.sent/delivered/read come back
        // keyed by — store it where Kapso would store the wamid.
        return { wamid: sent.messageId };
      },
      async sendTemplate() {
        // Instagram/Facebook DMs have no template system — Meta's 24 h
        // window applies instead (the contact must have written first).
        throw new WhatsAppConfigError(
          `${label} no usa plantillas: en Instagram/Facebook solo se puede escribir dentro de la ventana de 24 h después de que el contacto escribió. Responde desde el inbox.`,
        );
      },
    };
  }

  if (provider === "kapso") {
    const configured = (config.phone_number_id as string | undefined) ?? "";
    const phoneNumberId = () =>
      requireSenderId(configured, "el Phone Number ID", label);
    return {
      provider,
      label,
      live,
      async sendText(to, body) {
        const sent = await kapso.sendText({
          apiKey,
          phoneNumberId: phoneNumberId(),
          to,
          body,
        });
        return { wamid: sent.wamid || undefined };
      },
      async sendTemplate({ to, templateName, language, components }) {
        const sent = await kapso.sendTemplate({
          apiKey,
          phoneNumberId: phoneNumberId(),
          to,
          templateName,
          language,
          components,
        });
        return { wamid: sent.wamid || undefined };
      },
    };
  }

  const configured = (config.phone_number as string | undefined) ?? "";
  const from = () => requireSenderId(configured, "el número de WhatsApp", label);
  return {
    provider,
    label,
    live,
    async sendText(to, body) {
      const sent = await ycloud.sendText({ apiKey, from: from(), to, body });
      return {
        wamid: sent.wamid || undefined,
        providerMessageId: sent.id || undefined,
      };
    },
    async sendTemplate({ to, templateName, language, components }) {
      const sent = await ycloud.sendTemplate({
        apiKey,
        from: from(),
        to,
        templateName,
        language,
        components,
      });
      return {
        wamid: sent.wamid || undefined,
        providerMessageId: sent.id || undefined,
      };
    },
  };
}
