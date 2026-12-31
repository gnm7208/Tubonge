# Tubonge

Online therapy for Kenya. Clients find a licensed therapist, book a time, pay with M-Pesa, card or bank
transfer, and meet by video or chat. Therapists set their times, run sessions, send worksheets and ask for
payouts. Staff check each therapist's licence before they appear.

React, TypeScript, Vite, Tailwind and shadcn/ui, on Supabase (accounts, Postgres, files, live chat, Edge
Functions). Payments go through Pesapal, video through Daily.co, email through Resend.

## What it does

| For | |
|---|---|
| Clients | Search and filter therapists, a matching quiz, a free intro call, paid bookings, half price for ages 13–24, video or audio-only sessions, chat, mood check-ins (PHQ-9 and GAD-7), worksheets, free group sessions, reviews |
| Therapists | Application with licence upload, open times, sessions with private notes, each client's check-ins and worksheets, group sessions, earnings and payout requests |
| Staff | Approve or reject therapists, open their licence documents, mark payouts as paid |

Bookings, payments and sessions all use the real database. Only the filter lists in `app/src/data/mock.ts`
are fixed.

## Set up

1. Create a project at [supabase.com](https://supabase.com).
2. In its SQL editor, run every file in `app/supabase/migrations/` in number order. Before `0010`, put your
   own random secret in place of `REPLACE_WITH_CRON_SECRET`, and do not commit it.
3. In the dashboard, create one Edge Function for each folder in `app/supabase/functions/` and paste its file.
   Leave "Enforce JWT Verification" on, except for `pesapal-ipn` and `send-reminders`.
4. Set the functions' secrets:

   | Secret | Used for |
   |---|---|
   | `PESAPAL_CONSUMER_KEY`, `PESAPAL_CONSUMER_SECRET`, `PESAPAL_ENV`, `PESAPAL_IPN_ID` | Payments. `PESAPAL_ENV` is `sandbox` or `production`. The IPN id comes from registering `https://<project>.supabase.co/functions/v1/pesapal-ipn` with Pesapal |
   | `DAILY_API_KEY` | Video rooms |
   | `RESEND_API_KEY` | Emails. Without it, none are sent |
   | `CRON_SECRET` | Reminders. The same value as in step 2 |
   | `SITE_URL` | Links in emails and the return from payment |

5. Copy `app/.env.example` to `app/.env.local` and fill in the project address and its `anon` key.

```bash
cd app
pnpm install
pnpm dev
```

To make somebody staff, set `role` to `admin` on their row in `profiles`, in the Supabase dashboard.

## Checks

```bash
pnpm lint
pnpm test
pnpm build
```

These run on every push. `tests/access.test.ts` runs the real migrations in an in-memory Postgres and then
acts as a visitor, a client, a therapist and staff, to check who can read and change what. Add a case there
with every new table or rule.

Vercel builds from the top folder with `vercel.json`, which asks for pnpm 12 because its own is older. It needs `VITE_SUPABASE_URL` and
`VITE_SUPABASE_ANON_KEY` in its settings.

**The public site is a test version**: https://app-seven-omega-76.vercel.app. Every push to `main` publishes it. A notice on
each page says that the therapists are samples, and search engines are asked not to list it. Before a real launch: replace
the sample therapists, check that every staff account uses a private mail address, then remove `TestNotice` and the `robots`
tag in `app/index.html`.

## Layout

- `app/src/screens/`: one file per screen. `app/src/App.tsx` moves between them
- `app/src/lib/`: sign-in, the Supabase client, therapist data, check-in scoring
- `app/supabase/migrations/`: tables and access rules. Never edit one that has been run, add the next number
- `app/supabase/functions/`: everything that needs a secret or changes money
- `BUILD_PLAN.md`: the original plan and what each phase covered
