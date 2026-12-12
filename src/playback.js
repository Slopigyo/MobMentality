import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BeefwebError } from './beefweb.js';
import { trackFingerprint } from './catalog.js';

const ERRORS = Object.freeze({
  PLAYBACK_BUSY: [409, 'A playback operation is already in progress.'],
  PLAYBACK_RELEASE_REQUIRED: [409, 'Release the previous preparation before creating another output playlist.'],
  PLAYBACK_NOT_PREPARED: [409, 'Prepare and review a new output playlist before starting playback.'],
  PLAYBACK_NO_TRACKS: [409, 'No tracks have a unique, verifiable source path. Use another source or inspect its duplicate/shared-file entries.'],
  PLAYBACK_SOURCE_CHANGED: [409, 'A proposed source item changed. Reload the catalog before preparing again.'],
  PLAYBACK_OUTPUT_CHANGED: [409, 'The dedicated output playlist changed or could not be verified. No further commands will be sent.'],
  PLAYBACK_PERMISSION: [403, 'Beefweb does not permit playlist changes. No access settings were changed.'],
  PLAYBACK_NOT_STOPPED: [409, 'Stop foobar2000 yourself before Start playback. Paused playback is not stopped.'],
  PLAYBACK_ORDER: [409, 'Start requires playback order Default and Stop after current track off. Change these yourself if desired.'],
  PLAYBACK_QUEUE: [409, 'The explicit foobar2000 playback queue is not empty. Resolve it yourself before Start; MobMentality will not clear it.'],
  PLAYBACK_CANCELLED: [409, 'Playback control was released or expired. An already-sent request may still complete.'],
  PLAYBACK_TIMEOUT: [504, 'Playback preparation exceeded its time limit. Inspect foobar2000; no write was retried or rolled back.'],
  PLAYBACK_UNCONFIRMED: [409, 'The requested playback start could not be confirmed. Inspect foobar2000; Start will not be retried.'],
  PLAYBACK_NO_LOCATION: [409, 'Beefweb reports playback but cannot identify the playing playlist and track.'],
  PLAYBACK_ERROR: [502, 'The playback operation could not be completed safely. Inspect foobar2000 before preparing again.'],
});

export class PlaybackError extends Error {
  constructor(code = 'PLAYBACK_ERROR') {
    const safeCode = Object.hasOwn(ERRORS, code) ? code : 'PLAYBACK_ERROR';
    const [status, message] = ERRORS[safeCode];
    super(message);
    this.name = 'PlaybackError';
    this.status = status;
    this.code = safeCode;
  }
}

// A successful Play can precede the first usable location. Only wait on
// known transitional states. Every read must still pass the caller's lease
// and deadline checks; never repeat a write or swallow a failed request.
export async function observePlayback(read, { afterStart = false } = {}) {
  let state = await read();
  for (const ms of [100, 250, 500, 1000]) {
    if (state.playbackState === 'playing' && state.activeItem === null) afterStart = false;
    else if (!afterStart || state.playbackState !== 'stopped') break;
    await delay(ms);
    state = await read();
  }
  if (state.playbackState === 'playing' && state.activeItem === null) throw new PlaybackError('PLAYBACK_NO_LOCATION');
  return state;
}

function publicTrack({ id, artist, title, genre, durationSeconds }) {
  return { id, artist, title, genre, durationSeconds };
}

// No autonomous refill, timer, cleanup, or generic player mutation lives in this controller.
export function createPlaybackController(client, {
  isActive = () => true, now = () => performance.now(), maxDurationMs = 120000,
} = {}) {
  let status = 'none';
  let message = 'No output prepared. Simulation does not control playback.';
  let playlist = null;
  let tracks = [];
  let references = [];
  let busy = false;
  let deadline = 0;
  let writeAttempted = false;

  function snapshot() {
    return { status, message, playlist: playlist ? { ...playlist } : null, tracks: tracks.map(publicTrack) };
  }

  function release() {
    status = 'released';
    references = [];
    message = 'Control released. No further commands will be sent. Existing output playlists remain; playback or an already-sent request may continue.';
    return snapshot();
  }

  function check() {
    if (status === 'released' || !isActive()) throw new PlaybackError('PLAYBACK_CANCELLED');
    if (now() >= deadline) throw new PlaybackError('PLAYBACK_TIMEOUT');
  }

  async function call(action, writes = false) {
    check();
    if (writes) writeAttempted = true;
    const result = await action();
    check();
    return result;
  }

  async function operation(phase, action) {
    if (busy) throw new PlaybackError('PLAYBACK_BUSY');
    const previous = status;
    busy = true;
    writeAttempted = false;
    deadline = now() + maxDurationMs;
    status = phase;
    try {
      await action();
      return snapshot();
    } catch (error) {
      const safe = error instanceof BeefwebError ? new BeefwebError(error.code)
        : error instanceof PlaybackError ? new PlaybackError(error.code) : new PlaybackError();
      if (status !== 'released') {
        // A failed Start preflight made no write, so the same verified preparation may be reviewed again.
        status = phase === 'starting' && !writeAttempted && previous === 'prepared' ? 'prepared' : 'uncertain';
        message = `${safe.message} ${writeAttempted ? 'An upstream write may have completed. No retry, deletion, or rollback was attempted.' : 'No write was sent by this operation.'}`;
      }
      throw safe;
    } finally {
      busy = false;
    }
  }

  async function verifyOutput(expected) {
    const lists = await call(() => client.getPlaylists());
    const found = lists.filter((entry) => entry.id === playlist.id);
    if (found.length !== 1 || found[0].title !== playlist.title || found[0].itemCount !== expected.length) {
      throw new PlaybackError('PLAYBACK_OUTPUT_CHANGED');
    }
    if (expected.length === 0) return;
    const page = await call(() => client.getPlaylistItems(playlist.id, 0, expected.length));
    if (page.offset !== 0 || page.totalCount !== expected.length || page.items.length !== expected.length
      || page.items.some((item, index) => trackFingerprint(item) !== expected[index].fingerprint)) {
      throw new PlaybackError('PLAYBACK_OUTPUT_CHANGED');
    }
  }

  async function writableOutput() {
    const state = await call(() => client.getPlaybackState());
    if (!state.canChangePlaylists) throw new PlaybackError('PLAYBACK_PERMISSION');
    if (state.playbackState !== 'stopped' && !state.activeItem) throw new PlaybackError('PLAYBACK_NO_LOCATION');
    if (state.activeItem?.playlistId === playlist.id) throw new PlaybackError('PLAYBACK_OUTPUT_CHANGED');
  }

  return Object.freeze({
    snapshot,
    release,
    async prepare(catalog, queue) {
      if (!['none', 'released'].includes(status)) throw new PlaybackError('PLAYBACK_RELEASE_REQUIRED');
      return operation('preparing', async () => {
        playlist = null;
        tracks = [];
        references = [];
        if (!Array.isArray(queue) || queue.length === 0 || queue.length > 10) throw new PlaybackError('PLAYBACK_NO_TRACKS');
        const byId = new Map(catalog.tracks.map((track) => [track.id, track]));
        const ids = new Set();
        for (const pick of queue) {
          const track = byId.get(pick.track.id);
          const reference = catalog.references.get(pick.track.id);
          if (!track || !reference?.playable || ids.has(track.id)) throw new PlaybackError('PLAYBACK_NO_TRACKS');
          ids.add(track.id);
          tracks.push(publicTrack(track));
          references.push({ ...reference });
        }
        const state = await call(() => client.getPlaybackState());
        if (!state.canChangePlaylists) throw new PlaybackError('PLAYBACK_PERMISSION');
        if (state.playbackState !== 'stopped' && !state.activeItem) throw new PlaybackError('PLAYBACK_NO_LOCATION');
        const before = await call(() => client.getPlaylists());
        const source = before.find((entry) => entry.id === catalog.source.id);
        if (!source || source.itemCount !== catalog.source.itemCount) throw new PlaybackError('PLAYBACK_SOURCE_CHANGED');
        const existing = new Set(before.map((entry) => entry.id));
        const title = `MobMentality - ${randomBytes(8).toString('hex')}`;
        const created = await call(() => client.createOutputPlaylist(title), true);
        if (!created || existing.has(created.id) || created.id === source.id || created.title !== title || created.itemCount !== 0) {
          throw new PlaybackError('PLAYBACK_OUTPUT_CHANGED');
        }
        playlist = { id: created.id, title, itemCount: 0 };
        const verified = [];
        for (const reference of references) {
          const page = await call(() => client.getPlaylistItems(source.id, reference.sourceIndex, 1));
          if (page.offset !== reference.sourceIndex || page.totalCount !== source.itemCount || page.items.length !== 1
            || trackFingerprint(page.items[0]) !== reference.fingerprint) {
            throw new PlaybackError('PLAYBACK_SOURCE_CHANGED');
          }
          await verifyOutput(verified);
          await writableOutput();
          // Beefweb sorts multi-index copies. Singleton copies retain the ranked sequence.
          await call(() => client.copyPlaylistItem(source.id, playlist.id, reference.sourceIndex), true);
          verified.push(reference);
          await verifyOutput(verified);
          playlist.itemCount = verified.length;
        }
        status = 'prepared';
        message = 'Prepared a fixed sequence in a new playlist without starting audio. Review this list, stop foobar2000 yourself, and explicitly confirm Start. Keep source/output playlists unchanged; Beefweb has no atomic compare-and-play operation.';
      });
    },
    async start() {
      if (status !== 'prepared') throw new PlaybackError('PLAYBACK_NOT_PREPARED');
      return operation('starting', async () => {
        await verifyOutput(references);
        const queue = await call(() => client.getPlayQueue());
        if (queue.length !== 0) throw new PlaybackError('PLAYBACK_QUEUE');
        const state = await call(() => client.getPlaybackState());
        if (!state.canChangePlaylists) throw new PlaybackError('PLAYBACK_PERMISSION');
        if (state.playbackOrder !== 'Default' || state.stopAfterCurrent !== false) throw new PlaybackError('PLAYBACK_ORDER');
        if (state.playbackState !== 'stopped') throw new PlaybackError('PLAYBACK_NOT_STOPPED');
        await call(() => client.startPlaylist(playlist.id), true);
        await verifyOutput(references);
        const playing = await observePlayback(() => call(() => client.getPlaybackState()), { afterStart: true });
        if (playing.playbackState !== 'playing' || playing.activeItem?.playlistId !== playlist.id || playing.activeItem.index !== 0) {
          throw new PlaybackError('PLAYBACK_UNCONFIRMED');
        }
        status = 'started';
        message = 'The first track was observed playing. Foobar2000 now owns this fixed playlist sequence; MobMentality will not refill it or change it when groups change. Release control does not stop audio.';
      });
    },
  });
}
