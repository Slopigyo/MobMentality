import { createHash } from 'node:crypto';
import { BeefwebError } from './beefweb.js';

const MAX_ENTRIES = 100000;
const MAX_METADATA_BYTES = 32 * 1024 * 1024;
const ROW_OVERHEAD_BYTES = 128;
const PAGE_SIZE = 100;
const CHOICE_LIMIT = 1000;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const ERRORS = Object.freeze({
  SOURCE_REQUIRED: [409, 'Select a non-empty source playlist before loading the catalog.'],
  SOURCE_CHANGED: [409, 'The source playlist changed or disappeared. Refresh playlists, select the source again, and reload the catalog.'],
  CATALOG_TOO_LARGE: [413, 'The source exceeds the 100000-entry or 32 MiB metadata limit. Choose a smaller source playlist.'],
  CATALOG_CANCELLED: [409, 'Catalog loading was canceled. Load the source catalog again when ready.'],
  CATALOG_BUSY: [409, 'A catalog load step is already in progress. Wait for it to finish before requesting another page.'],
  CATALOG_TIMEOUT: [504, 'Catalog loading exceeded the time limit. Try again or choose a smaller source playlist.'],
  CATALOG_INVALID_RESPONSE: [502, 'The source metadata could not be read safely. Refresh playlists and try again.'],
  CATALOG_ERROR: [502, 'Unable to load the catalog. Check the connection and try again.'],
});

export class CatalogError extends Error {
  constructor(code = 'CATALOG_ERROR') {
    const safeCode = typeof code === 'string' && Object.hasOwn(ERRORS, code)
      ? code
      : 'CATALOG_ERROR';
    const [status, message] = ERRORS[safeCode];
    super(message);
    this.name = 'CatalogError';
    this.status = status;
    this.code = safeCode;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validString(value, maxLength) {
  return typeof value === 'string' && value.length <= maxLength
    && !CONTROL_CHARACTERS.test(value);
}

function validSource(source) {
  return isRecord(source) && validString(source.id, 256) && source.id.trim() !== ''
    && source.id.isWellFormed() && source.id !== '.' && source.id !== '..'
    && validString(source.title, 4096)
    && Number.isSafeInteger(source.itemCount) && source.itemCount >= 0
    && Number.isFinite(source.totalTime) && source.totalTime >= 0;
}

function projectSource({ id, title, itemCount, totalTime }) {
  return { id, title, itemCount, totalTime };
}

function recheckSource(playlists, selected) {
  if (!Array.isArray(playlists) || playlists.some((playlist) => !isRecord(playlist))) {
    throw new CatalogError('CATALOG_INVALID_RESPONSE');
  }
  const matches = playlists.filter((playlist) => playlist.id === selected.id);
  if (matches.length === 0) throw new CatalogError('SOURCE_CHANGED');
  if (matches.length !== 1 || !validSource(matches[0])) {
    throw new CatalogError('CATALOG_INVALID_RESPONSE');
  }
  const source = projectSource(matches[0]);
  if (source.itemCount > MAX_ENTRIES) throw new CatalogError('CATALOG_TOO_LARGE');
  // Count/duration detect some edits, not identity: Beefweb can report totalTime as zero.
  if (source.itemCount === 0 || source.itemCount !== selected.itemCount
    || source.totalTime !== selected.totalTime) {
    throw new CatalogError('SOURCE_CHANGED');
  }
  return source;
}

function readTrack(item, index) {
  if (!isRecord(item) || (item.durationSeconds !== null
    && (!Number.isFinite(item.durationSeconds) || item.durationSeconds <= 0))) {
    throw new CatalogError('CATALOG_INVALID_RESPONSE');
  }
  const fields = ['artist', 'title', 'genre'].map((field) => {
    if (!validString(item[field], 1024)) throw new CatalogError('CATALOG_INVALID_RESPONSE');
    const value = item[field].trim();
    return value === '?' ? '' : value;
  });
  const [artist, title, genre] = fields;
  return { id: `track-${index}`, artist, title, genre, durationSeconds: item.durationSeconds };
}

function readPathHash(item) {
  const hash = item.pathHash ?? null;
  if (hash !== null && (typeof hash !== 'string' || !/^[a-f0-9]{64}$/iu.test(hash))) {
    throw new CatalogError('CATALOG_INVALID_RESPONSE');
  }
  return hash;
}

export function trackFingerprint(item) {
  return createHash('sha256').update(JSON.stringify([
    item.pathHash ?? null, item.artist, item.title, item.genre, item.durationSeconds,
  ])).digest('hex');
}

function metadataBytes(item, pathHash) {
  // Charge every raw row before normalization/deduplication, not just retained tracks.
  // Numeric fields and rough per-row bookkeeping are included in the fixed overhead.
  return ROW_OVERHEAD_BYTES + Buffer.byteLength(item.artist, 'utf8')
    + Buffer.byteLength(item.title, 'utf8') + Buffer.byteLength(item.genre, 'utf8')
    + (pathHash === null ? 0 : Buffer.byteLength(pathHash, 'utf8'));
}

function choices(values) {
  // Sorting folded keys by code unit keeps ordering independent of the host's locale.
  return [...values.keys()].sort().slice(0, CHOICE_LIMIT).map((key) => values.get(key));
}

function summarize(source, tracks, playbackEligibleCount) {
  const missing = { artist: 0, title: 0, genre: 0, duration: 0 };
  const artists = new Map();
  const genres = new Map();
  for (const track of tracks) {
    for (const field of ['artist', 'title', 'genre']) {
      if (track[field] === '') missing[field] += 1;
    }
    if (track.durationSeconds === null) missing.duration += 1;
    for (const [field, values] of [['artist', artists], ['genre', genres]]) {
      const value = track[field];
      const key = value.toLowerCase();
      if (value !== '' && !values.has(key)) values.set(key, value);
    }
  }
  return {
    sourceId: source.id,
    sourceTitle: source.title,
    sourceEntries: source.itemCount,
    trackCount: tracks.length,
    duplicateCount: source.itemCount - tracks.length,
    missing,
    artists: choices(artists),
    genres: choices(genres),
    choiceCounts: { artists: artists.size, genres: genres.size },
    choicesLimited: artists.size > CHOICE_LIMIT || genres.size > CHOICE_LIMIT,
    playbackEligibleCount,
  };
}

function safeError(error) {
  // Reconstruct known safe errors; never carry upstream messages, causes or extra properties.
  if (error instanceof BeefwebError) return new BeefwebError(error.code);
  if (error instanceof CatalogError) return new CatalogError(error.code);
  return new CatalogError();
}

export function createCatalogLoad(client, selectedPlaylist, {
  now = () => performance.now(), maxDurationMs = 300000,
} = {}) {
  let startedAt;
  let selected;
  try {
    if (typeof now !== 'function' || !Number.isFinite(maxDurationMs) || maxDurationMs < 0) {
      throw new CatalogError();
    }
    startedAt = now();
    if (!Number.isFinite(startedAt)) throw new CatalogError();
    if (!validSource(selectedPlaylist) || selectedPlaylist.itemCount === 0) {
      throw new CatalogError('SOURCE_REQUIRED');
    }
    selected = projectSource(selectedPlaylist);
    if (selected.itemCount > MAX_ENTRIES) throw new CatalogError('CATALOG_TOO_LARGE');
  } catch (error) {
    throw safeError(error);
  }
  selectedPlaylist = undefined;

  let tracks = [];
  let references = new Map();
  const seen = new Set();
  const pathCounts = new Map();
  let offset = 0;
  let retainedBytes = 0;
  let pending = false;
  let canceled = false;
  let failure;
  let completed;

  function clearRetained() {
    tracks = [];
    references = new Map();
    seen.clear();
    pathCounts.clear();
    retainedBytes = 0;
  }

  function checkCanceled() {
    if (canceled) throw new CatalogError('CATALOG_CANCELLED');
  }

  function checkBudget() {
    checkCanceled();
    const current = now();
    if (!Number.isFinite(current) || current < startedAt) throw new CatalogError();
    if (current - startedAt >= maxDurationMs) throw new CatalogError('CATALOG_TIMEOUT');
  }

  async function read(request) {
    checkBudget();
    let result;
    try {
      result = await request();
    } catch (error) {
      // A late authentication rejection must still dispose the credential-bearing session,
      // even after cancellation or expiry. Other failures cannot revive an abandoned load.
      if (!(error instanceof BeefwebError && error.code === 'BEEFWEB_AUTHENTICATION_FAILED')) checkBudget();
      throw error;
    }
    // The adapter bounds the in-flight read to five seconds; never start another after cancel/expiry.
    checkBudget();
    return result;
  }

  return Object.freeze({
    async next() {
      checkCanceled();
      if (pending) throw new CatalogError('CATALOG_BUSY');
      if (failure) throw safeError(failure);
      if (completed) return { done: true, catalog: completed };
      pending = true;
      try {
        if (offset === 0) {
          const playlists = await read(() => client.getPlaylists());
          checkCanceled();
          recheckSource(playlists, selected);
        }
        const count = Math.min(PAGE_SIZE, selected.itemCount - offset);
        const page = await read(() => client.getPlaylistItems(selected.id, offset, count));
        checkCanceled();
        if (!isRecord(page) || !Array.isArray(page.items)) {
          throw new CatalogError('CATALOG_INVALID_RESPONSE');
        }
        if (page.offset !== offset || page.totalCount !== selected.itemCount || page.items.length !== count) {
          throw new CatalogError('SOURCE_CHANGED');
        }
        for (let index = 0; index < page.items.length; index += 1) {
          const item = page.items[index];
          const track = readTrack(item, offset + index);
          const pathHash = readPathHash(item);
          retainedBytes += metadataBytes(item, pathHash);
          if (retainedBytes > MAX_METADATA_BYTES) throw new CatalogError('CATALOG_TOO_LARGE');
          if (pathHash !== null) {
            const pathKey = pathHash.toLowerCase();
            pathCounts.set(pathKey, (pathCounts.get(pathKey) ?? 0) + 1);
          }
          const fingerprint = trackFingerprint(item);
          let key = pathHash === null ? null : fingerprint;
          if (pathHash === null && track.artist !== '' && track.title !== '' && track.durationSeconds !== null) {
            key = JSON.stringify([
              track.artist.toLowerCase(), track.title.toLowerCase(), track.genre.toLowerCase(), track.durationSeconds,
            ]);
          }
          if (key !== null) {
            if (seen.has(key)) continue;
            seen.add(key);
          }
          tracks.push(track);
          references.set(track.id, { sourceIndex: offset + index, pathHash, fingerprint, playable: false });
        }
        offset += count;
        if (offset < selected.itemCount) {
          checkBudget();
          return { done: false, progress: { loadedEntries: offset, totalEntries: selected.itemCount } };
        }

        const playlists = await read(() => client.getPlaylists());
        checkCanceled();
        const source = recheckSource(playlists, selected);
        let playbackEligibleCount = 0;
        for (const reference of references.values()) {
          // Subsong identity is unverified: even identical duplicate rows make a shared path unsafe.
          reference.playable = reference.pathHash !== null && pathCounts.get(reference.pathHash.toLowerCase()) === 1;
          if (reference.playable) playbackEligibleCount += 1;
        }
        const summary = summarize(source, tracks, playbackEligibleCount);
        checkBudget();
        completed = { source, tracks, summary, references };
        clearRetained();
        client = undefined;
        return { done: true, catalog: completed };
      } catch (error) {
        failure = safeError(error);
        clearRetained();
        client = undefined;
        throw failure;
      } finally {
        pending = false;
      }
    },
    cancel() {
      canceled = true;
      clearRetained();
      completed = failure = client = undefined;
    },
  });
}

export async function loadCatalog(client, selectedPlaylist, options) {
  const load = createCatalogLoad(client, selectedPlaylist, options);
  for (;;) {
    const result = await load.next();
    if (result.done) return result.catalog;
  }
}
