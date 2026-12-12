import { randomBytes } from 'node:crypto';
import { BeefwebError } from './beefweb.js';
import { trackFingerprint } from './catalog.js';
import { observePlayback, PlaybackError } from './playback.js';
import { buildSimulation } from './simulator.js';

const MAX_OUTPUT = 10_000;
const HISTORY_LIMIT = 50;
const OPERATION_MS = 120_000;
const OPENING_SECONDS = 60;
const RUNNING = 'Guest changes affect the next open spot.';

// The caller owns the lease and schedules ticks. This controller owns exactly one run.
export function createLiveParty(client, catalog, { getScenario, isActive, now = () => performance.now() }) {
  let status = 'none';
  let message = 'Live Party has not started.';
  let playlist = null;
  let eligible = [];
  let tail = []; // Last two verified output rows, in order; tracks projected by buildSimulation.
  const recent = [];
  let playedCount = 0;
  let busy = false;
  let deadline;
  let pendingWrite = false; // Remains set through read-back, not just until acknowledgement.
  let stage;

  function trackAt(index) {
    return tail[index - (playlist.itemCount - tail.length)];
  }

  function snapshot() {
    const current = status === 'running' && trackAt(playedCount - 1);
    const next = status === 'running' && trackAt(playedCount);
    return {
      status, message, playlist: playlist ? { ...playlist } : null,
      current: current ? { ...current } : null, next: next ? { ...next } : null, playedCount,
    };
  }

  function discardPlan() {
    catalog = null;
    eligible = [];
    tail = [];
    recent.length = 0;
  }

  function release() {
    status = 'released';
    message = 'Released. Audio and the playlist stay in foobar2000.';
    if (!busy) discardPlan();
    return snapshot();
  }

  function check() {
    if (status === 'released' || !isActive()) throw new PlaybackError('PLAYBACK_CANCELLED');
    if (!(now() < deadline)) throw new PlaybackError('PLAYBACK_TIMEOUT');
  }

  async function call(label, request, write = false) {
    check();
    stage = label;
    if (write) pendingWrite = true;
    const result = await request(); // A rejection (especially auth) goes straight to operation().
    check();
    return result;
  }

  function yieldControl(reason) {
    status = 'yielded';
    message = `${reason} Automatic picks stopped.`;
  }

  function refuse(code, reason) {
    check();
    const error = new PlaybackError(code);
    if (!pendingWrite) yieldControl(reason ?? error.message);
    throw error;
  }

  async function operation(starting, action) {
    if (busy) throw new PlaybackError('PLAYBACK_BUSY');
    if (starting) {
      if (status === 'released') throw new PlaybackError('PLAYBACK_CANCELLED');
      if (status !== 'none') throw new PlaybackError('PLAYBACK_RELEASE_REQUIRED');
      status = 'starting';
      message = 'Checking the player and preparing the first two output items.';
    } else if (status !== 'running') return snapshot();
    busy = true;
    try {
      deadline = now() + OPERATION_MS;
      check();
      await action();
      check();
      return snapshot();
    } catch (error) {
      const safe = error instanceof BeefwebError ? new BeefwebError(error.code)
        : error instanceof PlaybackError ? new PlaybackError(error.code) : new PlaybackError();
      const reason = safe instanceof BeefwebError ? `${stage}: ${safe.message}` : safe.message;
      if (status === 'yielded') {
        // A local monitoring guard is an observed reason to yield, not an upstream error.
        if (!starting && error instanceof PlaybackError) return snapshot();
      } else if (status !== 'released') {
        if (safe.code === 'PLAYBACK_CANCELLED') release();
        else if (pendingWrite) {
          status = 'uncertain';
          message = `${reason} No more songs will be added. Check foobar2000, then release control.`;
        } else yieldControl(reason);
      }
      throw safe;
    } finally {
      busy = false;
      if (status !== 'running') discardPlan();
    }
  }

  function verifySourceList(lists) {
    const matches = lists.filter(({ id }) => id === catalog.source.id);
    if (matches.length !== 1 || matches[0].itemCount !== catalog.source.itemCount) refuse('PLAYBACK_SOURCE_CHANGED');
  }

  async function verifyRows(id, count, offset, fingerprints, code) {
    const label = id === catalog.source.id ? 'Checking the source track' : 'Checking the output tracks';
    const page = await call(label, () => client.getPlaylistItems(id, offset, fingerprints.length));
    if (page.offset !== offset || page.totalCount !== count || page.items.length !== fingerprints.length
      || page.items.some((row, i) => trackFingerprint(row) !== fingerprints[i])) refuse(code);
  }

  function verifySourceRow(reference) {
    const { id, itemCount } = catalog.source;
    return verifyRows(id, itemCount, reference.sourceIndex, [reference.fingerprint], 'PLAYBACK_SOURCE_CHANGED');
  }

  async function verifyOutput(count = playlist.itemCount, expected = tail) {
    const lists = await call('Checking the output playlist', () => client.getPlaylists());
    const matches = lists.filter(({ id }) => id === playlist.id);
    if (matches.length !== 1 || matches[0].title !== playlist.title || matches[0].itemCount !== count) {
      refuse('PLAYBACK_OUTPUT_CHANGED');
    }
    if (expected.length) {
      const fingerprints = expected.map(({ id }) => catalog.references.get(id).fingerprint);
      await verifyRows(playlist.id, count, count - expected.length, fingerprints, 'PLAYBACK_OUTPUT_CHANGED');
    }
    return lists;
  }

  async function guardedState() {
    const queue = await call('Checking the queue', () => client.getPlayQueue());
    if (queue.length !== 0) refuse('PLAYBACK_QUEUE', 'The explicit playback queue is not empty. It was left untouched.');
    const state = await call('Reading playback state', () => client.getPlaybackState());
    if (state.canChangePlaylists !== true) refuse('PLAYBACK_PERMISSION');
    if (state.playbackOrder !== 'Default' || state.stopAfterCurrent !== false) {
      refuse('PLAYBACK_ORDER', 'Live Party requires Default order with Stop after current off. No settings were changed.');
    }
    return state;
  }

  async function guardedIndex(stopped) {
    if (stopped) {
      if ((await guardedState()).playbackState !== 'stopped') refuse('PLAYBACK_NOT_STOPPED');
      return;
    }
    const state = await observePlayback(guardedState, { afterStart: status === 'starting' });
    if (state.playbackState !== 'playing') {
      refuse('PLAYBACK_UNCONFIRMED', state.playbackState === 'paused' ? 'Playback was paused.' : 'Playback stopped.');
    }
    if (state.activeItem?.playlistId !== playlist.id) refuse('PLAYBACK_UNCONFIRMED', 'Playback is outside the dedicated output playlist.');
    return state.activeItem.index;
  }

  function observe(index) {
    check();
    if (playedCount > 0 && index === playedCount - 1) return;
    if (index !== playedCount || !trackAt(index)) refuse('PLAYBACK_UNCONFIRMED', 'Playback jumped to an unexpected output item.');
    const id = trackAt(index).id;
    recent.push(id);
    if (recent.length > HISTORY_LIMIT) recent.shift();
    // Only break ties differently in Live: unheard tracks first, then least recently
    // started. Otherwise a quiet party loops the first few rows of a large library.
    const position = eligible.findIndex((track) => track.id === id);
    eligible.push(...eligible.splice(position, 1));
    playedCount += 1;
  }

  async function append(track, sceneKey) {
    const starting = status === 'starting';
    const reference = catalog.references.get(track.id);
    await verifySourceRow(reference);
    verifySourceList(await verifyOutput());
    const index = await guardedIndex(starting);
    check();
    if (!starting) {
      if (index !== playedCount - 1) refuse('PLAYBACK_UNCONFIRMED', 'Playback moved during refill checks.');
      // Applied scenarios are bounded JSON. Compare values, not identity: getters may clone
      // or update in place. No await between this check and dispatch of the singleton copy.
      if (JSON.stringify(getScenario()) !== sceneKey) {
        message = 'The applied scenario changed during refill checks. No copy was sent; the next tick will choose again if playback still matches.';
        return false;
      }
    }
    await call('Adding a track', () => client.copyPlaylistItem(catalog.source.id, playlist.id, reference.sourceIndex), true);
    const count = playlist.itemCount + 1;
    const expected = [...tail, track];
    const lists = await verifyOutput(count, expected);
    check();
    pendingWrite = false;
    playlist.itemCount = count;
    tail = expected.slice(-2);
    verifySourceList(lists);
    await verifySourceRow(reference);
    return true;
  }

  async function start() {
    eligible = catalog.tracks.filter(({ id }) => catalog.references.get(id)?.playable);
    if (!eligible.length) refuse('PLAYBACK_NO_TRACKS');
    // Avoid leading with clips from the top of a duration-sorted library.
    // Only the opening pair is biased; later picks use the full eligible pool.
    const songs = eligible.filter((track) => track.durationSeconds >= OPENING_SECONDS);
    const scene = getScenario();
    const { queue } = buildSimulation(songs.length ? songs : eligible, scene, recent, 2);
    const first = queue[0].track;
    const following = queue[1]?.track ?? (eligible.length === 1 ? first
      : buildSimulation(eligible.filter((track) => track.id !== first.id), scene, [first.id], 1).queue[0].track);
    const lists = await call('Checking the source playlist', () => client.getPlaylists());
    verifySourceList(lists);
    const existing = new Set(lists.map(({ id }) => id));
    await verifySourceRow(catalog.references.get(first.id));
    await guardedIndex(true);
    const title = `MobMentality - ${randomBytes(8).toString('hex')}`;
    const created = await call('Creating the output playlist', () => client.createOutputPlaylist(title), true);
    check();
    if (!created || typeof created.id !== 'string' || !created.id.trim() || existing.has(created.id)
      || created.title !== title || created.itemCount !== 0) refuse('PLAYBACK_OUTPUT_CHANGED');
    playlist = { id: created.id, title, itemCount: 0 };
    const afterCreate = await verifyOutput();
    check();
    pendingWrite = false;
    verifySourceList(afterCreate);
    await append(first);
    await append(following);

    verifySourceList(await verifyOutput());
    await guardedIndex(true);
    await call('Starting playback', () => client.startPlaylist(playlist.id), true);
    verifySourceList(await verifyOutput());
    const index = await guardedIndex(false);
    if (index !== 0) refuse('PLAYBACK_UNCONFIRMED');
    observe(index);
    pendingWrite = false;
    status = 'running';
    message = RUNNING;
  }

  async function tick() {
    verifySourceList(await verifyOutput());
    observe(await guardedIndex(false));
    if (playedCount < playlist.itemCount) return; // The verified next item is already there.
    if (playedCount >= MAX_OUTPUT) {
      yieldControl('The 10,000-entry Live Party limit was reached.');
      return;
    }
    const scene = getScenario();
    const sceneKey = JSON.stringify(scene);
    const { queue } = buildSimulation(eligible, scene, recent, 2);
    const first = queue[0].track;
    const pick = first.id === recent.at(-1) && queue.length > 1 ? queue[1].track : first;
    if (await append(pick, sceneKey)) {
      // A short track can advance during read-back. Count it once; never chase it with a second copy in this tick.
      observe(await guardedIndex(false));
      message = RUNNING;
    }
  }

  return Object.freeze({ snapshot, release, start: () => operation(true, start), tick: () => operation(false, tick), get busy() { return busy; } });
}
