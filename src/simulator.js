const MAX_GROUPS = 12;
const MAX_ATTENDEES = 2000;
const MAX_PREFERENCES = 16;
const MAX_TRACKS = 100000;
const HISTORY_LIMIT = 50;
const RECENT_LIMIT = 10;
const PREVIEW_LIMIT = 10;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

export class SimulationError extends Error {
  constructor() {
    super('Supply a valid, bounded simulation scenario.');
    this.name = 'SimulationError';
    this.status = 400;
    this.code = 'INVALID_SCENARIO';
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function text(value, maxLength) {
  if (typeof value !== 'string' || CONTROL_CHARACTERS.test(value)) {
    throw new SimulationError();
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) throw new SimulationError();
  return trimmed;
}

function key(value) {
  return value.trim().toLowerCase();
}

function preferences(input = []) {
  if (!Array.isArray(input) || input.length > MAX_PREFERENCES) throw new SimulationError();
  const seen = new Set();
  const result = [];
  for (const value of input) {
    const display = text(value, 1024);
    const normalized = key(display);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(display);
    }
  }
  return result;
}

function tastes(input) {
  if (!isRecord(input)) throw new SimulationError();
  return { artists: preferences(input.artists), genres: preferences(input.genres) };
}

function percentage(value) {
  if (!Number.isInteger(value) || value < 0 || value > 100) throw new SimulationError();
  return value;
}

export function normalizeScenario(input = {}) {
  if (!isRecord(input)) throw new SimulationError();
  const { groups: rawGroups = [], host: rawHost = {}, settings: rawSettings = {} } = input;
  if (!Array.isArray(rawGroups) || rawGroups.length > MAX_GROUPS || !isRecord(rawSettings)) {
    throw new SimulationError();
  }

  const groups = [];
  const ids = new Set();
  let attendeeCount = 0;
  for (const group of rawGroups) {
    if (!isRecord(group) || typeof group.id !== 'string' || group.id.length < 1 || group.id.length > 40
      || /[^A-Za-z0-9_-]/u.test(group.id) || ids.has(group.id)
      || !Number.isInteger(group.count) || group.count < 1 || group.count > 500) {
      throw new SimulationError();
    }
    ids.add(group.id);
    attendeeCount += group.count;
    if (attendeeCount > MAX_ATTENDEES) throw new SimulationError();
    groups.push({ id: group.id, name: text(group.name, 80), count: group.count, ...tastes(group) });
  }

  const { policy = 'democracy', hostInfluence = 20, variety = 50 } = rawSettings;
  if (policy !== 'democracy' && policy !== 'diplomacy') throw new SimulationError();
  return {
    groups,
    host: tastes(rawHost),
    settings: { policy, hostInfluence: percentage(hostInfluence), variety: percentage(variety) },
  };
}

function projectCatalog(tracks) {
  if (!Array.isArray(tracks) || tracks.length > MAX_TRACKS) throw new SimulationError();
  const ids = new Set();
  const catalog = [];
  for (const track of tracks) {
    if (!isRecord(track) || typeof track.id !== 'string' || track.id.length === 0
      || ids.has(track.id) || typeof track.artist !== 'string' || typeof track.title !== 'string'
      || typeof track.genre !== 'string'
      || (track.durationSeconds !== null && !Number.isFinite(track.durationSeconds))) {
      throw new SimulationError();
    }
    ids.add(track.id);
    catalog.push({
      id: track.id,
      artist: track.artist,
      title: track.title,
      genre: track.genre,
      durationSeconds: track.durationSeconds,
    });
  }
  return catalog;
}

function hasTastes(preferences) {
  return preferences.artists.length > 0 || preferences.genres.length > 0;
}

function matchScores(preferences, trackKeys) {
  const artists = new Set(preferences.artists.map(key));
  const genres = new Set(preferences.genres.map(key));
  const dimensions = Number(artists.size > 0) + Number(genres.size > 0);
  return trackKeys.map((track) => dimensions === 0 ? 0
    : (Number(artists.has(track.artist)) + Number(genres.has(track.genre))) / dimensions);
}

function groupWeights(groups, policy, recent) {
  return groups.map((group) => {
    // A common empty-history baseline cancels out, preserving exact Democracy ties.
    if (policy === 'democracy' || recent.length === 0) return group.count;
    const representation = recent.reduce((sum, index) => sum + group.matches[index], 0) / recent.length;
    return group.count / (0.1 + representation);
  });
}

function rounded(value) {
  return Number(value.toFixed(6)) || 0;
}

function selectionReason(policy, crowdScore, hostScore, hostInfluence, variety, penalty) {
  const label = policy === 'democracy' ? 'Democracy' : 'Diplomacy';
  const hostRatio = hostInfluence / 100;
  return `${label} crowd +${rounded(crowdScore * (1 - hostRatio))} (${100 - hostInfluence}% weight); `
    + `host +${rounded(hostScore * hostRatio)} (${hostInfluence}% weight); `
    + `variety -${rounded(penalty)} (${variety}% setting).`;
}

export function buildSimulation(tracks, scenario, historyIds = [], limit = 10) {
  const normalized = normalizeScenario(scenario);
  if (!Array.isArray(historyIds) || !Number.isInteger(limit) || limit < 0) {
    throw new SimulationError();
  }
  const catalog = projectCatalog(tracks);
  const trackKeys = catalog.map((track) => ({ artist: key(track.artist), genre: key(track.genre) }));
  const indexById = new Map(catalog.map((track, index) => [track.id, index]));
  const history = historyIds.filter((id) => indexById.has(id)).slice(-HISTORY_LIMIT)
    .map((id) => indexById.get(id));
  const recent = history.slice(-RECENT_LIMIT);
  const notices = [];
  const activeGroups = [];
  let attendeeCount = 0;

  for (const group of normalized.groups) {
    attendeeCount += group.count;
    if (!hasTastes(group)) {
      notices.push(`Group "${group.name}" has no preferences; its attendees are counted but have no active influence.`);
      continue;
    }
    const matches = matchScores(group, trackKeys);
    if (!matches.some((match) => match > 0)) {
      notices.push(`Group "${group.name}" has preferences, but none match this catalog's artist or genre tags. No fallback matches are used.`);
    }
    activeGroups.push({ count: group.count, matches });
  }

  const hostActive = hasTastes(normalized.host);
  const hostMatches = matchScores(normalized.host, trackKeys);
  const { policy, hostInfluence, variety } = normalized.settings;
  let effectiveHostInfluence = hostInfluence;
  if (!hostActive) {
    effectiveHostInfluence = 0;
    if (hostInfluence > 0) {
      notices.push(`Host preferences are empty; effective host influence is 0% instead of ${hostInfluence}%.`);
    }
  } else {
    if (!hostMatches.some((match) => match > 0)) {
      notices.push('Host preferences do not match this catalog\'s artist or genre tags. No fallback matches are used.');
    }
    if (activeGroups.length === 0) {
      effectiveHostInfluence = 100;
      notices.push('No crowd groups have preferences; effective host influence is 100%.');
    }
  }
  if (!hostActive && activeGroups.length === 0) {
    notices.push('No active crowd or host preferences; this preview uses source order and variety only.');
  }
  if (policy === 'diplomacy') {
    notices.push('Diplomacy uses a recent-taste representation heuristic over the last 10 simulated selections, including hypothetical preview choices. It is not a fairness guarantee or attendance-aware satisfaction: current tastes are compared with past selections regardless of when groups joined.');
  }
  if (catalog.length === 0) notices.push('The source catalog is empty; there are no tracks to preview.');

  const hostRatio = effectiveHostInfluence / 100;
  const queue = [];
  const selected = new Set();
  const queueLength = Math.min(limit, PREVIEW_LIMIT, catalog.length);
  for (let position = 0; position < queueLength; position += 1) {
    const weights = groupWeights(activeGroups, policy, recent);
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    const recentTracks = new Set(recent);
    const recentArtists = new Set(recent.map((index) => trackKeys[index].artist).filter(Boolean));
    let best;
    for (let index = 0; index < catalog.length; index += 1) {
      if (selected.has(index)) continue;
      let crowdScore = 0;
      for (let group = 0; group < activeGroups.length; group += 1) {
        crowdScore += weights[group] * activeGroups[group].matches[index];
      }
      if (totalWeight > 0) crowdScore /= totalWeight;
      const hostScore = hostMatches[index];
      const varietyPenalty = (variety / 100) * Math.min(1,
        Number(recentTracks.has(index)) + (recentArtists.has(trackKeys[index].artist) ? 0.35 : 0));
      const score = crowdScore * (1 - hostRatio) + hostScore * hostRatio - varietyPenalty;
      // Compare unrounded scores; strict improvement keeps original source order on ties.
      if (!best || score > best.score) best = { index, score, crowdScore, hostScore, varietyPenalty };
    }

    const { index, score, crowdScore, hostScore, varietyPenalty } = best;
    queue.push({
      track: { ...catalog[index] },
      score: rounded(score),
      crowdScore: rounded(crowdScore),
      hostScore: rounded(hostScore),
      varietyPenalty: rounded(varietyPenalty),
      matchedAttendees: activeGroups.reduce((sum, group) =>
        sum + (group.matches[index] > 0 ? group.count : 0), 0),
      reason: selectionReason(policy, crowdScore, hostScore, effectiveHostInfluence, variety, varietyPenalty),
    });
    selected.add(index);
    recent.push(index);
    if (recent.length > RECENT_LIMIT) recent.shift();
  }

  return {
    scenario: normalized,
    attendeeCount,
    effectiveHostInfluence,
    queue,
    // Only the supplied history is returned; hypothetical preview choices never advance it.
    history: history.map((index) => ({ ...catalog[index] })),
    notices,
  };
}
