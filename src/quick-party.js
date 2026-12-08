const NAMES = ['Jules', 'Remy', 'Kit', 'Robin', 'Pip', 'Ash'];

// Input is the loaded catalog's normalized public tracks, not path references or capped suggestions.
export function generateGuests(tracks, random = Math.random) {
  const pool = tracks.slice();
  const varied = [];
  const extras = [];
  const lanes = new Set();
  const tastes = new Set();
  while (pool.length && varied.length < NAMES.length) {
    // Sample without replacement or changing the source order used for simulation ties.
    const index = Math.floor(random() * pool.length);
    const { artist, genre } = pool[index];
    pool[index] = pool[pool.length - 1];
    pool.pop();
    if (!artist && !genre) continue;

    // Prefer contrasting genres (or artists when genre is missing). In a single-genre
    // library other artists can still fill the roster. Never split or invent a tag.
    const lane = genre ? `genre:${genre.toLowerCase()}` : `artist:${artist.toLowerCase()}`;
    const bucket = lanes.has(lane) ? extras : varied;
    if (bucket.length >= NAMES.length) continue;
    const taste = JSON.stringify([artist.toLowerCase(), genre.toLowerCase()]);
    if (tastes.has(taste)) continue;
    tastes.add(taste);
    lanes.add(lane);
    bucket.push({ artist, genre });
  }
  return [...varied, ...extras].slice(0, NAMES.length).map(({ artist, genre }, index) => ({
    id: `quick-${index + 1}`, name: NAMES[index], count: 1,
    artists: artist ? [artist] : [], genres: genre ? [genre] : [],
  }));
}
