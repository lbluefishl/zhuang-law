import { fetchAllRows } from './fetch-all.js';

// Every non-Live-Photo video across every collection is reel-eligible — no
// curation step exists (or is needed) per the owner's direction. Order is a
// weighted random shuffle favoring videos with more likes, but popular
// videos surface more often without it being strictly "sorted by likes".
//
// Reel is paginated (see reel.html) across real page navigations, which
// means this needs to produce the SAME order again when asked for page 2
// as it did for page 1, rather than re-randomizing into an overlapping or
// different set each time. A `seed` carried across those navigations (in
// the URL) makes that possible: the same seed always drives the shuffle
// the same way. Only the very first page passes no seed, in which case one
// is generated here and handed back so the caller can carry it forward.
export async function loadReelVideos(supabaseClient, { seed } = {}) {
  const videos = await fetchAllRows(() => supabaseClient
    .from('media')
    .select('id, r2_key, thumb_key, width, height')
    .eq('media_type', 'video')
    .eq('is_live_photo_video', false));
  if (videos.length === 0) return { videos: [], seed: 0 };

  // .in() takes an explicit id list, not a blanket select, but still
  // subject to the same 1000-row response cap on ITS OWN result once likes
  // add up — see fetch-all.js.
  const likeRows = await fetchAllRows(() => supabaseClient
    .from('likes')
    .select('media_id')
    .in('media_id', videos.map((v) => v.id)));

  const likeCounts = new Map();
  for (const row of likeRows) likeCounts.set(row.media_id, (likeCounts.get(row.media_id) || 0) + 1);

  const actualSeed = seed ?? Math.floor(Math.random() * 2 ** 31);
  const ordered = weightedShuffle(videos, (v) => 1 + (likeCounts.get(v.id) || 0), mulberry32(actualSeed));
  return { videos: ordered, seed: actualSeed };
}

// Weighted sampling without replacement — every item can appear anywhere,
// but a higher weight makes earlier placement more likely on average. Simple
// O(n²) approach; the reel is a family video collection, not millions of
// rows, so this is plenty fast and easy to follow.
function weightedShuffle(items, weightFn, rng) {
  const pool = items.map((item) => ({ item, weight: weightFn(item) }));
  const result = [];
  while (pool.length > 0) {
    const total = pool.reduce((sum, p) => sum + p.weight, 0);
    let r = rng() * total;
    let i = 0;
    for (; i < pool.length - 1; i++) {
      r -= pool[i].weight;
      if (r <= 0) break;
    }
    result.push(pool.splice(i, 1)[0].item);
  }
  return result;
}

// Small, standard seeded PRNG (mulberry32) — deterministic given the same
// numeric seed, unlike Math.random(), which is exactly what carrying a
// stable order across page navigations needs.
function mulberry32(seed) {
  let a = seed;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
