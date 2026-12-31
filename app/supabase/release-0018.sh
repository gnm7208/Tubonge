#!/usr/bin/env bash
# Puts migration 0018 on the live project, gives the reminder job a new secret, and checks both from outside.
# Sign in once first with: supabase login
# Safe to run again: each part is skipped when it is already done.
set -euo pipefail
cd "$(dirname "$0")/.."

REF=rtsappypilzgmghcynft
URL="https://$REF.supabase.co"
KEY="$(sed -n 's/^VITE_SUPABASE_ANON_KEY=//p' .env.local | tr -d "\"'")"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
umask 077

supabase projects list >/dev/null 2>&1 || { echo "Not signed in. Run: supabase login"; exit 1; }
mkdir -p "$work/supabase"
supabase link --project-ref "$REF" --workdir "$work" >/dev/null
query() { supabase db query --linked --workdir "$work" --file "$1"; }
code() { curl -s -o /dev/null -w "%{http_code}" -m 20 -H "apikey: $KEY" "$URL/rest/v1/$1"; }

if [[ "$(code 'profiles?select=phone&limit=1')" == 200 ]]; then
  # One transaction: either all of it applies, or none.
  { echo "begin;"; cat supabase/migrations/0018_close_access_gaps.sql; echo "notify pgrst, 'reload schema'; commit;"; } > "$work/fix.sql"
  query "$work/fix.sql" >/dev/null
  sleep 5
  echo "Migration 0018 is on the live project."
else
  echo "Migration 0018 was already there."
fi

failed=0
for hidden in 'profiles?select=phone&limit=1' 'profiles?select=email&limit=1' 'reviews?select=client_id&limit=1' 'group_sessions?select=video_room_url&limit=1'; do
  [[ "$(code "$hidden")" == 200 ]] && { echo "STILL OPEN: $hidden"; failed=1; }
done
for open in 'profiles?select=id,full_name,avatar_url&limit=1' 'reviews?select=rating&limit=1' 'group_sessions?select=id,title&limit=1'; do
  [[ "$(code "$open")" == 200 ]] || { echo "BROKEN: $open"; failed=1; }
done
(( failed )) && exit 1
echo "Checked from outside: private details are closed, public pages still work."

if [[ "${1:-}" != --keep-secret ]]; then
  # The new secret is never shown and is only in files that this script deletes.
  secret="$(openssl rand -hex 32)"
  echo "CRON_SECRET=$secret" > "$work/secret.env"
  cat > "$work/job.sql" <<SQL
do \$do\$
declare job bigint;
begin
  select jobid into job from cron.job where jobname = 'send-session-reminders';
  if job is null then raise exception 'The reminder job does not exist on this project.'; end if;
  perform cron.alter_job(job, command := \$job\$
  select net.http_post(
    url := '$URL/functions/v1/send-reminders',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', '$secret'),
    body := '{}'::jsonb
  );
  \$job\$);
end \$do\$;
SQL
  query "$work/job.sql" >/dev/null
  supabase secrets set --project-ref "$REF" --env-file "$work/secret.env" >/dev/null
  echo "The reminder job has a new CRON_SECRET."
fi
