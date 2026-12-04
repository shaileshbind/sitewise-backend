-- Runs once, when the data volume is first created. Local development only; the password is a placeholder.
CREATE ROLE rag_app LOGIN PASSWORD 'rag_app' NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
CREATE DATABASE rag_ai_search OWNER rag_app;
CREATE DATABASE rag_ai_search_test OWNER rag_app;

-- pgvector is created here by the superuser so the app role never needs superuser rights.
\connect rag_ai_search
CREATE EXTENSION IF NOT EXISTS vector;
\connect rag_ai_search_test
CREATE EXTENSION IF NOT EXISTS vector;
