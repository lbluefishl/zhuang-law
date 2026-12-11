import { supabaseClient } from './supabase-client.js';

// Every protected page calls this first. There's no server here to enforce
// this — RLS is the real boundary (§9) — this just gets a logged-out visitor
// to the login screen instead of an empty, broken page.
export async function requireAuth() {
  const { data: { session } } = await supabaseClient.auth.getSession();
  if (!session) {
    window.location.href = 'index.html';
    return null;
  }
  // Not awaited, and failure is silent -- this is a best-effort "someone's
  // actually using the site" signal (profiles.last_active_at), not
  // something that should ever hold up or break a page load. A real
  // session here can persist and silently auto-refresh for weeks without
  // the person ever hitting the login screen again, which is exactly why
  // auth's own last_sign_in_at looked stale despite daily use -- this
  // updates on every page load instead, so it actually tracks usage.
  supabaseClient.rpc('touch_last_active').then(() => {}, () => {});
  return session;
}

export async function signOut() {
  await supabaseClient.auth.signOut();
  window.location.href = 'index.html';
}

// Wires up any element with [data-sign-out] on the page to the sign-out flow.
export function initSignOutButtons() {
  document.querySelectorAll('[data-sign-out]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      signOut();
    });
  });
}
