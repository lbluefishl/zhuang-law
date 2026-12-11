-- Tracks genuine usage per person, not just "ever logged in" --
-- auth.users.last_sign_in_at only updates on a real login, and this app's
-- sessions persist and silently auto-refresh for weeks, so that field goes
-- stale under perfectly normal daily use. This updates on every page load
-- instead (see js/auth-guard.js's requireAuth()).
--
-- A narrow SECURITY DEFINER function, not a plain client-side UPDATE via
-- profiles_update_own (policies.sql) -- that policy only checks row
-- ownership, not which columns get changed, so relying on it here would
-- mean trusting the client to only ever send last_active_at. This can only
-- ever do the one safe thing, for the caller's own row.
alter table profiles add column last_active_at timestamptz;

create or replace function public.touch_last_active()
returns void
language plpgsql
security definer set search_path = public
as $$
begin
  update profiles set last_active_at = now() where id = auth.uid();
end;
$$;

grant execute on function public.touch_last_active() to authenticated;
revoke execute on function public.touch_last_active() from anon, public;
