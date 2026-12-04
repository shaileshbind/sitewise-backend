#!/bin/sh
# Runs once, when the database volume is first created (docker-entrypoint-initdb.d). The application role is not a
# superuser and has no BYPASSRLS: superusers skip row-level security, which would switch off tenant isolation.
set -eu

psql -v ON_ERROR_STOP=1 -v app_password="$RAG_APP_PASSWORD" --username "$POSTGRES_USER" --dbname postgres <<'SQL'
CREATE ROLE rag_app LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
CREATE DATABASE rag_ai_search OWNER rag_app;
\connect rag_ai_search
-- Created by the superuser so the app role never needs superuser rights.
CREATE EXTENSION IF NOT EXISTS vector;
SQL
