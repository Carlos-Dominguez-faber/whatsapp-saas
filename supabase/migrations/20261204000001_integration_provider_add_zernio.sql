-- Agrega 'zernio' a integration_provider (Zernio: Instagram + Facebook DMs,
-- 2 cuentas gratis y 10.000 mensajes/mes incluidos).
-- DEBE quedar sola en su archivo, igual que 20261003000004_integration_provider_add_hubspot.sql:
-- ALTER TYPE ... ADD VALUE no puede ir seguido de un uso del valor nuevo en la misma transacción.

ALTER TYPE integration_provider ADD VALUE IF NOT EXISTS 'zernio';
