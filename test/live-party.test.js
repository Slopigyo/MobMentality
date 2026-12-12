import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { BeefwebError } from '../src/beefweb.js';
import { loadCatalog } from '../src/catalog.js';
import { createLiveParty } from '../src/live-party.js';

async function fixture(size = 4, durations = []) {
  const rows = Array.from({ length: size }, (_, i) => ({
    artist: `Artist ${i}`, title: `Track ${i}`, genre: `Genre ${i}`, durationSeconds: i in durations ? durations[i] : 180,
    pathHash: createHash('sha256').update(`synthetic-${i}`).digest('hex'),
  }));
  const source = { id: 'source', title: 'ALL MUSIC', itemCount: size, totalTime: 0 };
  const f = {
    scenario: {}, queue: [], output: [], calls: [], now: 0, active: true,
    state: { playbackOrder: 'Default', playbackState: 'stopped', activeItem: null, stopAfterCurrent: false, canChangePlaylists: true },
    rows, source,
  };
  async function call(name, fn) {
    f.calls.push(name);
    const value = fn();
    await f.after?.(name);
    return structuredClone(value);
  }
  const client = {
    getPlaylists: () => call('lists', () => f.list ? [source, f.list] : [source]),
    getPlaybackState: () => call('state', () => f.state),
    getPlayQueue: () => call('queue', () => f.queue),
    getPlaylistItems: (id, offset, count) => call('items', () => {
      const items = id === source.id ? rows : f.output;
      return { offset, totalCount: items.length, items: items.slice(offset, offset + count) };
    }),
    createOutputPlaylist: (title) => call('create', () => {
      f.list = { id: f.reuseId ? source.id : 'output', title, itemCount: 0 };
      return f.list;
    }),
    copyPlaylistItem: (from, to, index) => call('copy', () => {
      assert.equal(from, 'source');
      assert.equal(to, 'output');
      f.output.push({ ...rows[index] });
      f.list.itemCount += 1;
    }),
    startPlaylist: (id) => call('play', () => {
      assert.equal(id, 'output');
      f.state.playbackState = 'playing';
      f.state.activeItem = { playlistId: id, index: 0 };
    }),
  };
  const catalog = await loadCatalog(client, source);
  f.catalog = catalog;
  f.calls = [];
  f.writes = () => f.calls.filter((name) => ['create', 'copy', 'play'].includes(name));
  f.live = createLiveParty(client, catalog, { getScenario: () => f.scenario, isActive: () => f.active, now: () => f.now });
  f.advance = () => { f.state.activeItem.index += 1; return f.live.tick(); };
  return f;
}

test('Live starts once, keeps one ahead, and adapts only the next open slot to arrivals and departures', async () => {
  const f = await fixture();
  const start = await f.live.start();
  assert.equal(start.status, 'running');
  assert.equal(start.current.id, 'track-0');
  assert.equal(start.next.id, 'track-1');
  assert.equal(start.playedCount, 1);
  assert.deepEqual(f.writes(), ['create', 'copy', 'copy', 'play']);
  assert.ok(!/pathHash|fingerprint|sourceIndex/.test(JSON.stringify(start)));
  await assert.rejects(f.live.start(), { code: 'PLAYBACK_RELEASE_REQUIRED' });
  f.scenario = { groups: [{ id: 'quick-1', name: 'Guest', count: 1, genres: ['Genre 3'] }] };
  assert.deepEqual(await f.live.tick(), start);
  const joined = await f.advance();
  assert.equal(joined.current.id, start.next.id);
  assert.equal(joined.next.id, 'track-3');
  f.scenario = {};
  const left = await f.advance();
  assert.equal(left.current.id, 'track-3');
  assert.equal(left.next.id, 'track-2');
  assert.equal(left.playlist.itemCount, left.playedCount + 1);
  assert.deepEqual(f.writes(), ['create', 'copy', 'copy', 'play', 'copy', 'copy']);
  assert.deepEqual(f.catalog.tracks.map((t) => t.id), ['track-0', 'track-1', 'track-2', 'track-3']);
});

test('live ties rotate past the simulator history window; a single eligible item can repeat', async () => {
  for (const size of [1, 17]) {
    const f = await fixture(size);
    await f.live.start();
    for (let i = 0; i < 54; i++) await f.advance();
    assert.equal(f.output.length, 56);
    assert.deepEqual(f.output.map((t) => t.title), Array.from({ length: 56 }, (_, i) => `Track ${i % size}`));
    assert.equal(f.writes().filter((w) => w === 'play').length, 1);
  }
});

test('opening songs favor known durations of a minute or more without dropping clips from the library', async () => {
  const f = await fixture(4, [4, null, 60, 200]);
  const start = await f.live.start();
  assert.deepEqual([start.current.id, start.next.id], ['track-2', 'track-3']);
  assert.equal((await f.advance()).next.id, 'track-0');
  for (const [durations, expected] of [[[3, 120], ['track-1', 'track-0']], [[3, 4], ['track-0', 'track-1']]]) {
    const other = await fixture(2, durations);
    const live = await other.live.start();
    assert.deepEqual([live.current.id, live.next.id], expected);
  }
});

test('release while locating the first song cancels subsequent reads as well as writes', async () => {
  const f = await fixture();
  let reads = 0;
  f.after = (name) => {
    if (name === 'play') f.state.activeItem = null;
    if (name === 'state' && f.state.playbackState === 'playing') {
      reads++;
      setImmediate(() => f.live.release());
    }
  };
  await assert.rejects(f.live.start(), { code: 'PLAYBACK_CANCELLED' });
  assert.equal(f.live.snapshot().status, 'released');
  assert.equal(reads, 1);
  assert.deepEqual(f.writes(), ['create', 'copy', 'copy', 'play']);
});

test('Live startup guards make no writes if the player or source is not ready', async () => {
  for (const [change, code] of [
    [(f) => { f.state.playbackState = 'playing'; }, 'PLAYBACK_NOT_STOPPED'],
    [(f) => { f.state.playbackState = 'paused'; }, 'PLAYBACK_NOT_STOPPED'],
    [(f) => { f.state.stopAfterCurrent = true; }, 'PLAYBACK_ORDER'],
    [(f) => { f.state.playbackOrder = 'Shuffle'; }, 'PLAYBACK_ORDER'],
    [(f) => { f.state.canChangePlaylists = false; }, 'PLAYBACK_PERMISSION'],
    [(f) => { f.queue.push({}); }, 'PLAYBACK_QUEUE'],
    [(f) => { f.rows.reverse(); }, 'PLAYBACK_SOURCE_CHANGED'],
    [(f) => { for (const ref of f.catalog.references.values()) ref.playable = false; }, 'PLAYBACK_NO_TRACKS'],
  ]) {
    const f = await fixture();
    change(f);
    await assert.rejects(f.live.start(), { code });
    assert.equal(f.live.snapshot().status, 'yielded');
    assert.deepEqual(f.writes(), []);
  }
  const f = await fixture();
  f.reuseId = true;
  await assert.rejects(f.live.start(), { code: 'PLAYBACK_OUTPUT_CHANGED' });
  assert.deepEqual(f.writes(), ['create']);
});

test('manual intervention, changed output or stale source yields permanently without another player write', async () => {
  for (const change of [
    (f) => { f.state.playbackState = 'stopped'; }, (f) => { f.state.playbackState = 'paused'; },
    (f) => { f.state.activeItem.playlistId = 'source'; }, (f) => { f.state.activeItem.index = 3; },
    (f) => { f.state.canChangePlaylists = false; }, (f) => { f.state.playbackOrder = 'Repeat'; },
    (f) => { f.state.stopAfterCurrent = true; }, (f) => { f.queue.push({}); },
    (f) => { f.output.reverse(); }, (f) => { f.list.title = 'Renamed'; }, (f) => { f.list.itemCount++; },
    (f) => { f.source.itemCount--; }, (f) => { f.state.activeItem.index++; f.rows[2].title = 'Changed'; },
  ]) {
    const f = await fixture();
    await f.live.start();
    change(f);
    assert.equal((await f.live.tick()).status, 'yielded');
    const count = f.calls.length;
    await f.live.tick();
    assert.equal(f.calls.length, count);
    assert.deepEqual(f.writes(), ['create', 'copy', 'copy', 'play']);
  }
});

test('a scenario change during refill preflight defers the copy, then chooses with the new tastes', async () => {
  const f = await fixture();
  await f.live.start();
  let reads = 0;
  f.after = (name) => {
    if (name === 'state' && ++reads === 2) f.scenario = { host: { artists: ['Artist 3'] } };
  };
  const deferred = await f.advance();
  assert.equal(deferred.next, null);
  assert.equal(deferred.playedCount, 2);
  assert.equal(f.output.length, 2);
  const result = await f.live.tick();
  assert.equal(result.next.id, 'track-3');
  assert.equal(result.playedCount, 2);
});

test('ambiguous Start or refill is terminal, never retried or rolled back', async () => {
  for (const fail of ['play', 'copy']) {
    const f = await fixture();
    if (fail === 'copy') await f.live.start();
    f.after = (name) => { if (name === fail) throw new BeefwebError('BEEFWEB_TIMEOUT'); };
    await assert.rejects(fail === 'play' ? f.live.start() : f.advance(), { code: 'BEEFWEB_TIMEOUT' });
    assert.equal(f.live.snapshot().status, 'uncertain');
    const calls = f.calls.length;
    await f.live.tick();
    assert.equal(f.calls.length, calls);
    assert.equal(f.state.playbackState, 'playing');
    assert.equal(f.output.length, fail === 'play' ? 2 : 3);
  }
});

test('release, expired permission and deadlines prevent further commands across pending requests', async () => {
  for (const stop of [(f) => f.live.release(), (f) => { f.active = false; }, (f) => { f.now = 120000; }]) {
    const f = await fixture();
    f.after = (name) => { if (name === 'copy') stop(f); };
    await assert.rejects(f.live.start(), (err) => ['PLAYBACK_CANCELLED', 'PLAYBACK_TIMEOUT'].includes(err.code));
    assert.deepEqual(f.writes(), ['create', 'copy']);
    assert.equal(f.live.busy, false);
    assert.equal(f.state.playbackState, 'stopped');
  }
});
