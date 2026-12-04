-- Agrega 'conecta' a integration_provider (Conecta de Tecnolink: WhatsApp con
-- factura en Bs., $3 por número + $1 por cada 1.000 mensajes).
-- DEBE quedar sola en su archivo, igual que 20261003000004_integration_provider_add_hubspot.sql:
-- ALTER TYPE ... ADD VALUE no puede ir seguido de un uso del valor nuevo en la misma transacción.

ALTER TYPE integration_provider ADD VALUE IF NOT EXISTS 'conecta';
