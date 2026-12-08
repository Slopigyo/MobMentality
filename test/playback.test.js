import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { BeefwebError } from '../src/beefweb.js';
import { loadCatalog } from '../src/catalog.js';
import { createPlaybackController, PlaybackError } from '../src/playback.js';

async function fixture(options = {}) {
  const source = { id: 'source', title: 'ALL MUSIC fixture', itemCount: 3, totalTime: 0 };
  const original = Array.from({ length: 3 }, (_, index) => ({
    artist: `Artist ${index}`, title: `Song ${index}`, genre: 'Rock', durationSeconds: 180,
    pathHash: createHash('sha256').update(`fictional-file-${index}`).digest('hex'),
  }));
  const state = {
    rows: { source: structuredClone(original) }, lists: [source], calls: [], queue: [], active: true, time: 0,
    player: { playbackState: 'stopped', activeItem: null, playbackOrder: 'Default', stopAfterCurrent: false, canChangePlaylists: true },
    before: null, after: null, reusedId: false, startAcknowledgedOnly: false,
  };
  async function invoke(name, args, action) {
    state.calls.push({ name, args });
    await state.before?.(name, args);
    const result = action();
    await state.after?.(name, args);
    return structuredClone(result);
  }
  const client = {
    getPlaylists: () => invoke('lists', [], () => state.lists),
    getPlaylistItems: (id, offset, count) => invoke('items', [id, offset, count], () => ({
      offset, totalCount: state.rows[id].length, items: state.rows[id].slice(offset, offset + count),
    })),
    getPlaybackState: () => invoke('player', [], () => state.player),
    getPlayQueue: () => invoke('queue', [], () => state.queue),
    createOutputPlaylist: (title) => invoke('create', [title], () => {
      if (state.reusedId) return { id: 'source', title, itemCount: 0, totalTime: 0 };
      const output = { id: `output-${state.lists.length}`, title, itemCount: 0, totalTime: 0 };
      state.lists.push(output);
      state.rows[output.id] = [];
      return output;
    }),
    copyPlaylistItem: (from, to, index) => invoke('copy', [from, to, index], () => {
      state.rows[to].push(structuredClone(state.rows[from][index]));
      state.lists.find((list) => list.id === to).itemCount += 1;
    }),
    startPlaylist: (id) => invoke('start', [id], () => {
      if (!state.startAcknowledgedOnly) Object.assign(state.player, { playbackState: 'playing', activeItem: { playlistId: id, index: 0 } });
    }),
  };
  const catalog = await loadCatalog(client, source);
  state.calls = [];
  const controller = createPlaybackController(client, { isActive: () => state.active, now: () => state.time, ...options });
  const queue = [2, 0, 1].map((index) => ({ track: catalog.tracks[index] }));
  return { state, catalog, controller, queue, original, prepare: () => controller.prepare(catalog, queue) };
}

const writes = (state) => state.calls.filter((call) => ['create', 'copy', 'start'].includes(call.name));
const rejects = (promise, code) => assert.rejects(promise, (error) => error.code === code);

test('prepare verifies singleton copies in ranked order, never plays, and projects no private references', async () => {
  const f = await fixture();
  const view = await f.prepare();
  assert.equal(view.status, 'prepared');
  assert.equal(view.playlist.itemCount, 3);
  assert.match(view.playlist.title, /^MobMentality - [a-f0-9]{16}$/u);
  assert.deepEqual(writes(f.state).map((call) => call.name), ['create', 'copy', 'copy', 'copy']);
  assert.deepEqual(writes(f.state).slice(1).map((call) => call.args[2]), [2, 0, 1]);
  assert.deepEqual(f.state.rows.source, f.original);
  assert.deepEqual(f.state.rows[view.playlist.id], [f.original[2], f.original[0], f.original[1]]);
  assert.equal(f.state.player.playbackState, 'stopped');
  for (const track of view.tracks) assert.deepEqual(Object.keys(track).sort(), ['artist', 'durationSeconds', 'genre', 'id', 'title']);
  for (const secret of ['pathHash', 'fingerprint', 'sourceIndex', f.original[0].pathHash]) assert.ok(!JSON.stringify(view).includes(secret));
});

test('preparation permits another playlist to continue playing without activating its output', async () => {
  const f = await fixture();
  f.state.player.playbackState = 'playing';
  f.state.player.activeItem = { playlistId: 'source', index: 1 };
  await f.prepare();
  assert.deepEqual(f.state.player.activeItem, { playlistId: 'source', index: 1 });
  assert.ok(!f.state.calls.some((call) => call.name === 'start'));
});

test('Start is explicit, single-use, and verifies actual playback rather than trusting an acknowledgement', async () => {
  const f = await fixture();
  await rejects(f.controller.start(), 'PLAYBACK_NOT_PREPARED');
  await f.prepare();
  const view = await f.controller.start();
  assert.equal(view.status, 'started');
  await rejects(f.controller.start(), 'PLAYBACK_NOT_PREPARED');
  assert.equal(writes(f.state).filter((call) => call.name === 'start').length, 1);
  const count = f.state.calls.length;
  f.controller.release();
  assert.equal(f.state.calls.length, count);
  assert.equal(f.state.player.playbackState, 'playing');
  assert.equal(f.state.rows[view.playlist.id].length, 3);
});

test('Start guards never change playback, queue, permissions or options to satisfy prerequisites', async (t) => {
  for (const [code, change] of [
    ['PLAYBACK_NOT_STOPPED', (s) => { s.player.playbackState = 'playing'; }],
    ['PLAYBACK_NOT_STOPPED', (s) => { s.player.playbackState = 'paused'; }],
    ['PLAYBACK_ORDER', (s) => { s.player.playbackOrder = 'Shuffle (tracks)'; }],
    ['PLAYBACK_ORDER', (s) => { s.player.playbackOrder = 'Repeat (playlist)'; }],
    ['PLAYBACK_ORDER', (s) => { s.player.stopAfterCurrent = true; }],
    ['PLAYBACK_PERMISSION', (s) => { s.player.canChangePlaylists = false; }],
    ['PLAYBACK_QUEUE', (s) => { s.queue = [{ playlistId: 'source', itemIndex: 1 }]; }],
  ]) {
    await t.test(code, async () => {
      const f = await fixture();
      await f.prepare();
      change(f.state);
      const before = structuredClone({ player: f.state.player, queue: f.state.queue });
      const count = writes(f.state).length;
      await rejects(f.controller.start(), code);
      assert.equal(f.controller.snapshot().status, 'prepared');
      assert.equal(writes(f.state).length, count);
      assert.deepEqual({ player: f.state.player, queue: f.state.queue }, before);
    });
  }
});

test('missing or ambiguous identity never reaches a write', async () => {
  const f = await fixture();
  f.catalog.references.get('track-2').playable = false;
  await rejects(f.prepare(), 'PLAYBACK_NO_TRACKS');
  assert.deepEqual(writes(f.state), []);
});

test('a reused output ID is rejected without modifying the existing source', async () => {
  const f = await fixture();
  f.state.reusedId = true;
  await rejects(f.prepare(), 'PLAYBACK_OUTPUT_CHANGED');
  assert.deepEqual(writes(f.state).map((call) => call.name), ['create']);
  assert.deepEqual(f.state.rows.source, f.original);
});

test('same-count source reorder is detected before copying a stale index', async () => {
  const f = await fixture();
  f.state.rows.source.reverse();
  await rejects(f.prepare(), 'PLAYBACK_SOURCE_CHANGED');
  assert.deepEqual(writes(f.state).map((call) => call.name), ['create']);
});

test('output tampering during preparation or before Start prevents further writes', async () => {
  const f = await fixture();
  f.state.after = (name) => {
    if (name === 'copy') f.state.rows['output-1'][0].title = 'Changed';
  };
  await rejects(f.prepare(), 'PLAYBACK_OUTPUT_CHANGED');
  assert.deepEqual(writes(f.state).map((call) => call.name), ['create', 'copy']);
  const other = await fixture();
  const view = await other.prepare();
  other.state.rows[view.playlist.id].reverse();
  await rejects(other.controller.start(), 'PLAYBACK_OUTPUT_CHANGED');
  assert.ok(!writes(other.state).some((call) => call.name === 'start'));
});

test('manual playback of the output during preparation stops additional copies', async () => {
  const f = await fixture();
  f.state.after = (name) => {
    if (name === 'create') Object.assign(f.state.player, { playbackState: 'playing', activeItem: { playlistId: 'output-1', index: 0 } });
  };
  await rejects(f.prepare(), 'PLAYBACK_OUTPUT_CHANGED');
  assert.deepEqual(writes(f.state).map((call) => call.name), ['create']);
});

test('lost create/copy responses leave uncertain outputs without retries or rollback', async (t) => {
  for (const failAt of ['create', 'copy']) await t.test(failAt, async () => {
    const f = await fixture();
    f.state.after = (name) => { if (name === failAt) throw new BeefwebError('BEEFWEB_TIMEOUT'); };
    await rejects(f.prepare(), 'BEEFWEB_TIMEOUT');
    assert.equal(f.controller.snapshot().status, 'uncertain');
    assert.equal(writes(f.state).filter((call) => call.name === failAt).length, 1);
    assert.equal(f.state.lists.length, 2);
    assert.deepEqual(f.state.rows.source, f.original);
    await rejects(f.controller.start(), 'PLAYBACK_NOT_PREPARED');
  });
});

test('lost Start responses and unconfirmed playback never trigger a retry or compensating stop', async (t) => {
  for (const lost of [true, false]) await t.test(String(lost), async () => {
    const f = await fixture();
    await f.prepare();
    if (lost) f.state.after = (name) => { if (name === 'start') throw new BeefwebError('BEEFWEB_TIMEOUT'); };
    else f.state.startAcknowledgedOnly = true;
    await rejects(f.controller.start(), lost ? 'BEEFWEB_TIMEOUT' : 'PLAYBACK_UNCONFIRMED');
    assert.equal(f.controller.snapshot().status, 'uncertain');
    await rejects(f.controller.start(), 'PLAYBACK_NOT_PREPARED');
    assert.equal(writes(f.state).filter((call) => call.name === 'start').length, 1);
  });
});

test('release or session expiry after any prepare await prevents the next write', async (t) => {
  const baseline = await fixture();
  await baseline.prepare();
  for (const mode of ['release', 'expiry']) await t.test(mode, async () => {
    for (let position = 1; position <= baseline.state.calls.length; position += 1) {
      const f = await fixture();
      let calls = 0;
      let writesAtCancellation;
      f.state.after = () => {
        if (++calls === position) {
          writesAtCancellation = writes(f.state).length;
          if (mode === 'release') f.controller.release();
          else f.state.active = false;
        }
      };
      await rejects(f.prepare(), 'PLAYBACK_CANCELLED');
      assert.equal(writes(f.state).length, writesAtCancellation);
    }
  });
});

test('release while a copy is in flight leaves the possible copy but prevents later commands', async () => {
  const f = await fixture();
  let release;
  let signal;
  const blocked = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { signal = resolve; });
  f.state.before = async (name) => { if (name === 'copy') { signal(); await blocked; } };
  const preparing = f.prepare();
  await started;
  const count = writes(f.state).length;
  f.controller.release();
  release();
  await rejects(preparing, 'PLAYBACK_CANCELLED');
  assert.equal(writes(f.state).length, count);
  assert.equal(f.controller.snapshot().status, 'released');
  assert.equal(f.state.rows['output-1'].length, 1);
});

test('total operation deadline prevents subsequent writes and unexpected errors are sanitized', async () => {
  const f = await fixture({ maxDurationMs: 10 });
  f.state.after = (name) => { if (name === 'create') f.state.time = 10; };
  await rejects(f.prepare(), 'PLAYBACK_TIMEOUT');
  assert.deepEqual(writes(f.state).map((call) => call.name), ['create']);
  const other = await fixture();
  other.state.before = () => { throw new Error('private fixture error'); };
  await assert.rejects(other.prepare(), (error) => error instanceof PlaybackError && !error.message.includes('private fixture'));
  assert.ok(!JSON.stringify(other.controller.snapshot()).includes('private fixture'));
});
