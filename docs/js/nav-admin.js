// Hides the 'Well' nav link from everyone, including admins, for now -- it's
// Ashley's birthday card, and there's currently no active occasion to show
// it for. Purely cosmetic, not a security boundary: board_messages RLS
// already governs who can actually read/write there regardless of this
// link's visibility, so a direct link still works fine for anyone who
// already has it. Revert to `link.hidden = !isAdmin` to bring it back for
// admins once there's a new occasion worth surfacing.
export function setBoardNavVisible(_isAdmin) {
  const link = document.getElementById('nav-board-link');
  if (link) link.hidden = true;
}

// For pages that don't already fetch is_admin for some other reason --
// fetches it and applies the toggle in one call.
export async function applyAdminNavVisibility(supabaseClient, userId) {
  const { data } = await supabaseClient.from('profiles').select('is_admin').eq('id', userId).single();
  const isAdmin = !!data?.is_admin;
  setBoardNavVisible(isAdmin);
  return isAdmin;
}
