-- Step 21: one token-signing-key table per environment.
--
-- Staging and production share this D1 database. Better Auth keeps its
-- signing keys in "jwks", with each private key encrypted by the Worker's
-- BETTER_AUTH_SECRET, so staging found production's key, couldn't decrypt it
-- and couldn't issue tokens. Production keeps "jwks" (and the key it signs
-- with now); staging and local dev get their own tables, chosen by the
-- AUTH_KEY_TABLE variable (environments.ts). Additive only: "jwks" is untouched.

create table "jwks_staging" ("id" text not null primary key, "publicKey" text not null, "privateKey" text not null, "createdAt" date not null, "expiresAt" date, "alg" text, "crv" text);

create table "jwks_dev" ("id" text not null primary key, "publicKey" text not null, "privateKey" text not null, "createdAt" date not null, "expiresAt" date, "alg" text, "crv" text);
