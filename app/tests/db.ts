import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS = new URL("../supabase/migrations/", import.meta.url);

// The parts of Supabase the migrations lean on. The default grants matter most: Supabase gives the
// browser roles every privilege on every new table, so row rules and explicit revokes are the only guard.
const SUPABASE = `
  create role anon; create role authenticated; create role service_role bypassrls;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  create schema auth; grant usage on schema auth to anon, authenticated, service_role;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb not null default '{}');
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create schema storage; grant usage on schema storage to anon, authenticated, service_role;
  create table storage.buckets (id text primary key, name text, public boolean);
  create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
  alter table storage.objects enable row level security;
  grant all on storage.objects to anon, authenticated, service_role;
  create function storage.foldername(name text) returns text[] language sql immutable as
    $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  create schema cron; create function cron.schedule(text, text, text) returns bigint language sql as 'select 1::bigint';
`;

export async function openDatabase(upTo = "9999") {
  const db = new PGlite();
  await db.exec(SUPABASE);
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql") && f <= upTo).sort()) {
    // Extensions are Supabase's to install, and none of the rules under test need them.
    const sql = readFileSync(new URL(file, MIGRATIONS), "utf8").replace(/^create extension.*$/gm, "");
    await db.exec(sql);
  }
  return db;
}

type Row = Record<string, unknown>;

/** Runs SQL the way the app's browser requests do: as the given person, or as a visitor when null. */
export async function as(db: PGlite, person: string | null, sql: string, params: unknown[] = []): Promise<Row[]> {
  return db.transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [person ?? ""]);
    await tx.exec(`set local role ${person ? "authenticated" : "anon"}`);
    return (await tx.query<Row>(sql, params)).rows;
  });
}

export async function signUp(db: PGlite, name: string, role: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id",
    [`${name}@example.test`, { role, full_name: name, phone: "0700000000" }],
  );
  return rows[0].id;
}
