-- ============================================================
-- Migration: 20261204000002_whatsapp_index_add_conecta_zernio
-- La regla "una sola integración de WhatsApp activa por workspace" ahora
-- incluye a los proveedores nuevos 'conecta' y 'zernio'.
--
-- Recrea el índice único parcial creado en 20260927000001: sin esto, un
-- workspace podría tener YCloud y Conecta activas a la vez y los mensajes
-- saldrían por dos números distintos.
--
-- No puede haber filas 'conecta'/'zernio' todavía (los enum values se
-- agregan en las dos migraciones previas), así que recrearlo es seguro.
-- ============================================================

DROP INDEX IF EXISTS public.uq_integrations_one_active_whatsapp;

CREATE UNIQUE INDEX uq_integrations_one_active_whatsapp
  ON public.integrations (workspace_id)
  WHERE enabled AND provider IN ('ycloud', 'kapso', 'conecta', 'zernio');
