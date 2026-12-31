-- Phase 6: 1-hour-before session reminders, sent by a scheduled call from pg_cron (via pg_net)
-- to the `send-reminders` Edge Function every 15 minutes.

-- Put your own random CRON_SECRET in place of REPLACE_WITH_CRON_SECRET before running this, and do
-- not commit it.

alter table bookings add column if not exists reminder_sent_at timestamptz;

create extension if not exists pg_net;

select cron.schedule(
  'send-session-reminders',
  '*/15 * * * *',
  $$
  select net.http_post(
    url := 'https://rtsappypilzgmghcynft.supabase.co/functions/v1/send-reminders',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', 'REPLACE_WITH_CRON_SECRET'),
    body := '{}'::jsonb
  );
  $$
);
