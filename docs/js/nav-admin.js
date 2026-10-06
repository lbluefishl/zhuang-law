// Hides the 'Well' nav link from everyone except admins -- it's Ashley's
// birthday card, and now that the birthday's passed there's no reason for
// it to sit in the main nav for every relative browsing the site. Purely
// cosmetic, not a security boundary: board_messages RLS already governs
// who can actually read/write there regardless of this link's visibility,
// so a direct link still works fine for anyone who already has it.
export function setBoardNavVisible(isAdmin) {
  const link = document.getElementById('nav-board-link');
  if (link) link.hidden = !isAdmin;
}

// For pages that don't already fetch is_admin for some other reason --
// fetches it and applies the toggle in one call.
export async function applyAdminNavVisibility(supabaseClient, userId) {
  const { data } = await supabaseClient.from('profiles').select('is_admin').eq('id', userId).single();
  const isAdmin = !!data?.is_admin;
  setBoardNavVisible(isAdmin);
  return isAdmin;
}
