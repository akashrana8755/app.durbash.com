-- Migration 0038: allow the NOINHERIT migration role to resolve loan tables
-- during the standard read-only security catalog audit. No customer-data grant.

SET LOCAL ROLE durbash_owner;

GRANT USAGE ON SCHEMA loan TO durbash_migrator;
