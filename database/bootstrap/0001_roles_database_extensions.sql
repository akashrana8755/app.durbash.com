-- Privileged, cluster-local bootstrap for PostgreSQL 18.
--
-- This file is intentionally separate from application migrations. It must be
-- executed by the cluster bootstrap superuser. The official image executes it
-- once when the data directory is first initialized.

\set ON_ERROR_STOP on

\getenv db_name POSTGRES_DB
\getenv migrator_password DURBASH_MIGRATOR_PASSWORD
\getenv app_password DURBASH_APP_PASSWORD
\getenv worker_password DURBASH_WORKER_PASSWORD

SELECT 'CREATE ROLE durbash_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS'
WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'durbash_owner')
\gexec

SELECT 'CREATE ROLE durbash_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS'
WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'durbash_migrator')
\gexec

SELECT 'CREATE ROLE durbash_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS'
WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'durbash_app')
\gexec

SELECT 'CREATE ROLE durbash_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS'
WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'durbash_worker')
\gexec

-- Passwords are supplied by the environment. format(%L) keeps arbitrary
-- password content out of SQL syntax and psql does not echo the value.
SELECT pg_catalog.format('ALTER ROLE durbash_migrator PASSWORD %L', :'migrator_password')
\gexec
SELECT pg_catalog.format('ALTER ROLE durbash_app PASSWORD %L', :'app_password')
\gexec
SELECT pg_catalog.format('ALTER ROLE durbash_worker PASSWORD %L', :'worker_password')
\gexec

ALTER ROLE durbash_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
ALTER ROLE durbash_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
ALTER ROLE durbash_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
ALTER ROLE durbash_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;

-- The migrator can deliberately SET ROLE to the non-login owner. Runtime roles
-- are not members of the owner role and never own application objects.
GRANT durbash_owner TO durbash_migrator;

ALTER ROLE durbash_owner SET search_path = pg_catalog;
ALTER ROLE durbash_migrator SET search_path = pg_catalog;
ALTER ROLE durbash_app SET search_path = pg_catalog;
ALTER ROLE durbash_worker SET search_path = pg_catalog;
ALTER ROLE durbash_app SET row_security = on;
ALTER ROLE durbash_worker SET row_security = on;

SELECT pg_catalog.format('ALTER DATABASE %I OWNER TO durbash_owner', :'db_name')
\gexec
SELECT pg_catalog.format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db_name')
\gexec
SELECT pg_catalog.format('GRANT CONNECT ON DATABASE %I TO durbash_migrator, durbash_app, durbash_worker', :'db_name')
\gexec

-- Keep the conventional public schema for extension objects only. Application
-- schemas are created by migration 0001 and are never writable by PUBLIC.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO durbash_owner, durbash_migrator, durbash_app, durbash_worker;

-- pgvector is not a trusted extension, so a cluster administrator installs it
-- here rather than granting elevated privileges to the migrator.
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
