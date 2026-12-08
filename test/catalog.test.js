import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { BeefwebError } from '../src/beefweb.js';
import { CatalogError, createCatalogLoad, loadCatalog, trackFingerprint } from '../src/catalog.js';

function playlist(itemCount, overrides = {}) {
  return { id: 'fictional-source', title: 'Fictional source', itemCount, totalTime: itemCount * 180, ...overrides };
}

function track(index, overrides = {}) {
  return {
    artist: `Artist ${index % 3}`, title: `Track ${index}`, genre: `Genre ${index % 2}`, durationSeconds: 180,
    ...overrides,
  };
}

function fixture(items, {
  selected = playlist(items.length), before = [selected], after = before, onRead = () => {},
} = {}) {
  const calls = [];
  const totalCount = selected.itemCount;
  let playlistReads = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  async function read(call, value) {
    calls.push(call);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await onRead(call, calls.length);
      return value;
    } finally {
      inFlight -= 1;
    }
  }
  return {
    selected,
    calls,
    get maxInFlight() { return maxInFlight; },
    client: {
      getPlaylists() {
        return read(['playlists'], playlistReads++ === 0 ? before : after);
      },
      getPlaylistItems(id, offset, count) {
        return read(['items', id, offset, count], { offset, totalCount, items: items.slice(offset, offset + count) });
      },
    },
  };
}

function reference(item, sourceIndex, playable = false) {
  const pathHash = item.pathHash ?? null;
  const fingerprint = createHash('sha256').update(JSON.stringify([
    pathHash, item.artist, item.title, item.genre, item.durationSeconds,
  ])).digest('hex');
  return { sourceIndex, pathHash, fingerprint, playable };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}

function expectError(code, status, forbidden = [], ErrorType = CatalogError) {
  return (error) => {
    assert.ok(error instanceof ErrorType, 'Expected a sanitized catalog or adapter error');
    assert.equal(error.name, ErrorType.name);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    assert.equal(error.message, new ErrorType(code).message);
    assert.equal(error.cause, undefined);
    const rendered = `${inspect(error)}\n${JSON.stringify(error)}`;
    for (const value of forbidden) {
      assert.ok(!rendered.includes(value), 'Errors must not disclose supplied or upstream data');
    }
    return true;
  };
}

test('loads sequential pages in source order and returns the latest projected source and exact summary', async () => {
  const hidden = 'fictional-private-file';
  const items = Array.from({ length: 205 }, (_value, index) => track(index, { path: hidden, filename: hidden }));
  const selected = playlist(items.length);
  const latest = { ...selected, title: 'Renamed fictional source', path: hidden, isCurrent: true };
  const f = fixture(items, {
    selected,
    before: [playlist(1, { id: 'another-source' }), { ...selected, title: 'Earlier rename' }],
    after: [latest, playlist(2, { id: 'another-source' })],
  });
  const result = await loadCatalog(f.client, selected);
  assert.deepEqual(f.calls, [
    ['playlists'], ['items', selected.id, 0, 100], ['items', selected.id, 100, 100],
    ['items', selected.id, 200, 5], ['playlists'],
  ]);
  assert.equal(f.maxInFlight, 1);
  assert.deepEqual(result, {
    source: { ...selected, title: latest.title },
    tracks: items.map((_item, index) => ({ id: `track-${index}`, ...track(index) })),
    summary: {
      sourceId: selected.id, sourceTitle: latest.title, sourceEntries: 205, trackCount: 205, duplicateCount: 0,
      missing: { artist: 0, title: 0, genre: 0, duration: 0 },
      artists: ['Artist 0', 'Artist 1', 'Artist 2'], genres: ['Genre 0', 'Genre 1'],
      choiceCounts: { artists: 3, genres: 2 }, choicesLimited: false, playbackEligibleCount: 0,
    },
    references: new Map(items.map((item, index) => [`track-${index}`, reference(item, index)])),
  });
  assert.notEqual(result.source, latest);
  assert.ok(!inspect(result).includes(hidden));
});

test('deduplicates only complete case-insensitive tuples, preserving ambiguous entries and multi-value strings', async () => {
  const complete = { artist: '  The Ensemble; Guest, Other  ', title: '  Opening  ', genre: ' Jazz; Soul, Fusion ', durationSeconds: 120 };
  const items = [
    complete,
    { artist: 'the ensemble; guest, other', title: 'opening', genre: 'jazz; soul, fusion', durationSeconds: 120 },
    { ...complete, durationSeconds: 121 },
    { ...complete, genre: '' },
    { ...complete, genre: ' ? ' },
    { artist: '', title: 'Known', genre: 'Rock', durationSeconds: 120 },
    { artist: ' ? ', title: 'Known', genre: 'Rock', durationSeconds: 120 },
    { artist: 'Another', title: '', genre: 'Rock', durationSeconds: 120 },
    { artist: 'Another', title: ' ? ', genre: 'Rock', durationSeconds: 120 },
    { artist: 'Another', title: 'Unknown time', genre: 'Rock', durationSeconds: null },
    { artist: 'ANOTHER', title: 'UNKNOWN TIME', genre: 'ROCK', durationSeconds: null },
    { artist: '', title: '', genre: '', durationSeconds: null },
    { artist: ' ? ', title: ' ? ', genre: ' ? ', durationSeconds: null },
    { artist: 'zeta', title: 'Closing', genre: 'Zouk', durationSeconds: 90 },
    { artist: ' Alpha ', title: 'Arrival', genre: ' Ambient, Drone ', durationSeconds: 60 },
    { artist: 'ALPHA', title: 'Different song', genre: 'ambient, drone', durationSeconds: 65 },
  ];
  const f = fixture(items);
  const { tracks, summary } = await loadCatalog(f.client, f.selected);
  const retained = [0, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
  assert.deepEqual(tracks, retained.map((index) => {
    const item = items[index];
    const normalize = (value) => value.trim() === '?' ? '' : value.trim();
    return {
      id: `track-${index}`, artist: normalize(item.artist), title: normalize(item.title),
      genre: normalize(item.genre), durationSeconds: item.durationSeconds,
    };
  }));
  assert.deepEqual(summary, {
    sourceId: f.selected.id, sourceTitle: f.selected.title, sourceEntries: 16, trackCount: 14, duplicateCount: 2,
    missing: { artist: 4, title: 4, genre: 3, duration: 4 },
    artists: ['Alpha', 'Another', 'The Ensemble; Guest, Other', 'zeta'],
    genres: ['Ambient, Drone', 'Jazz; Soul, Fusion', 'Rock', 'Zouk'],
    choiceCounts: { artists: 4, genres: 4 }, choicesLimited: false, playbackEligibleCount: 0,
  });
  assert.equal(items[0].artist, complete.artist, 'Input metadata must not be normalized in place');
});

test('deduplication spans pages without renumbering retained source indices', async () => {
  const items = Array.from({ length: 102 }, (_value, index) => track(index));
  items[100] = { ...items[0] };
  const f = fixture(items);
  const result = await loadCatalog(f.client, f.selected);
  assert.equal(result.tracks.length, 101);
  assert.equal(result.tracks[100].id, 'track-101');
  assert.equal(result.summary.duplicateCount, 1);
  assert.deepEqual(f.calls, [
    ['playlists'], ['items', f.selected.id, 0, 100], ['items', f.selected.id, 100, 2], ['playlists'],
  ]);
});

test('tuple keys cannot collide on punctuation and choices preserve first spelling in deterministic folded order', async () => {
  const items = [
    track(0, { artist: 'Zebra', title: 'End', genre: 'z; a' }),
    track(1, { artist: 'a,b', title: 'c', genre: 'b,c' }),
    track(2, { artist: 'a', title: 'b,c', genre: 'b,c' }),
    track(3, { artist: ' Alpha ', title: 'First', genre: ' A/B ' }),
    track(4, { artist: 'alpha', title: 'Second', genre: 'a/b' }),
    track(5, { artist: 'Écho', title: 'Accent', genre: 'électro' }),
  ];
  const f = fixture(items);
  const result = await loadCatalog(f.client, f.selected);
  assert.equal(result.summary.duplicateCount, 0);
  assert.deepEqual(result.summary.artists, ['a', 'a,b', 'Alpha', 'Zebra', 'Écho']);
  assert.deepEqual(result.summary.genres, ['A/B', 'b,c', 'z; a', 'électro']);
});

test('catalogs are memory-only projections with no file writes, filename fallbacks or input mutations', async (t) => {
  const failWrite = () => assert.fail('Catalog loading must not write to the filesystem');
  for (const method of ['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'createWriteStream']) {
    t.mock.method(fs, method, failWrite);
  }
  for (const method of ['writeFile', 'appendFile', 'open']) t.mock.method(fsPromises, method, failWrite);
  const hidden = `fictional-private-path-${randomBytes(12).toString('hex')}`;
  const item = Object.freeze(track(0, { artist: '', title: '', genre: '', durationSeconds: null, path: hidden, filename: hidden }));
  const selected = Object.freeze(playlist(1, { path: hidden }));
  const items = Object.freeze([item]);
  const f = fixture(items, { selected });
  const result = await loadCatalog(f.client, selected);
  assert.deepEqual(result, {
    source: playlist(1),
    tracks: [{ id: 'track-0', artist: '', title: '', genre: '', durationSeconds: null }],
    summary: {
      sourceId: selected.id, sourceTitle: selected.title, sourceEntries: 1, trackCount: 1, duplicateCount: 0,
      missing: { artist: 1, title: 1, genre: 1, duration: 1 }, artists: [], genres: [],
      choiceCounts: { artists: 0, genres: 0 }, choicesLimited: false, playbackEligibleCount: 0,
    },
    references: new Map([['track-0', reference(item, 0)]]),
  });
  assert.ok(!inspect(result).includes(hidden));
  assert.deepEqual(f.calls, [['playlists'], ['items', selected.id, 0, 1], ['playlists']]);
});

test('requires a valid nonempty selected source before any client call', async () => {
  const f = fixture([track(0)]);
  const invalid = [
    undefined, null, {}, [], 'fictional-source', playlist(0), playlist(-1), playlist(1.5),
    playlist(1, { id: '' }), playlist(1, { id: '..' }), playlist(1, { id: '\ud800' }),
    playlist(1, { id: 'fictional\0id' }), playlist(1, { title: null }), playlist(1, { totalTime: NaN }),
  ];
  for (const selected of invalid) {
    await assert.rejects(loadCatalog(f.client, selected), expectError('SOURCE_REQUIRED', 409));
  }
  assert.deepEqual(f.calls, []);
});

test('rejects missing, emptied, replaced or count/duration-changed sources before and after loading', async () => {
  const selected = playlist(2);
  const changed = [
    [], [playlist(2, { id: 'replacement-source' })], [playlist(0)],
    [{ ...selected, itemCount: 1 }], [{ ...selected, itemCount: 3 }], [{ ...selected, totalTime: selected.totalTime + 0.5 }],
  ];
  for (const playlists of changed) {
    for (const phase of ['before', 'after']) {
      const f = fixture([track(0), track(1)], { selected, [phase]: playlists });
      await assert.rejects(loadCatalog(f.client, selected), expectError('SOURCE_CHANGED', 409));
      assert.equal(f.calls.length, phase === 'before' ? 1 : 3);
    }
  }
});

test('rejects oversized sources instead of truncating, including growth at either source recheck', async () => {
  const selected = playlist(100001);
  const oversized = fixture([], { selected });
  await assert.rejects(loadCatalog(oversized.client, selected), expectError('CATALOG_TOO_LARGE', 413));
  assert.deepEqual(oversized.calls, []);
  for (const phase of ['before', 'after']) {
    const f = fixture([track(0)], { [phase]: [playlist(100001)] });
    await assert.rejects(loadCatalog(f.client, f.selected), expectError('CATALOG_TOO_LARGE', 413));
    assert.equal(f.calls.length, phase === 'before' ? 1 : 3);
  }
});

test('accepts exactly 100000 short source entries and requests no out-of-range or empty final page', async () => {
  const f = fixture(Array.from({ length: 100000 }, (_value, index) => track(index, {
    pathHash: index.toString(16).padStart(64, '0'),
  })));
  const result = await loadCatalog(f.client, f.selected, { now: () => 0 });
  assert.equal(result.summary.sourceEntries, 100000);
  assert.equal(result.tracks.length, 100000);
  assert.equal(result.references.size, 100000);
  assert.equal(result.summary.playbackEligibleCount, 100000);
  assert.deepEqual(result.references.get('track-99999'), reference(track(99999, {
    pathHash: (99999).toString(16).padStart(64, '0'),
  }), 99999, true));
  assert.equal(f.calls.length, 1002);
  assert.deepEqual(f.calls[1000], ['items', f.selected.id, 99900, 100]);
  assert.deepEqual(f.calls[1001], ['playlists']);
  assert.equal(f.maxInFlight, 1);
});

test('rejects malformed or ambiguous projected source lists at either recheck', async () => {
  const selected = playlist(1);
  const malformed = [
    null, {}, [null], [[]], [selected, selected],
    [{ ...selected, itemCount: '1' }], [{ ...selected, totalTime: -1 }], [{ ...selected, title: 'bad\0title' }],
  ];
  for (const playlists of malformed) {
    for (const phase of ['before', 'after']) {
      const f = fixture([track(0)], { selected, [phase]: playlists });
      await assert.rejects(loadCatalog(f.client, selected), expectError('CATALOG_INVALID_RESPONSE', 502));
    }
  }
});

test('requires exact page offsets, total counts and item counts without retries or partial results', async () => {
  const items = [track(0), track(1), track(2)];
  const page = { offset: 0, totalCount: 3, items };
  for (const mismatch of [
    { offset: 1 }, { offset: '0' }, { offset: undefined }, { totalCount: 2 }, { totalCount: 4 },
    { totalCount: undefined }, { items: items.slice(0, 2) }, { items: [] }, { items: [...items, track(3)] },
  ]) {
    const f = fixture(items);
    let itemReads = 0;
    f.client.getPlaylistItems = async () => { itemReads += 1; return { ...page, ...mismatch }; };
    await assert.rejects(loadCatalog(f.client, f.selected), expectError('SOURCE_CHANGED', 409));
    assert.equal(itemReads, 1);
    assert.deepEqual(f.calls, [['playlists']], 'A failed page must not proceed to the final source recheck');
  }
  const f = fixture(Array.from({ length: 101 }, (_value, index) => track(index)));
  const read = f.client.getPlaylistItems;
  f.client.getPlaylistItems = async (...args) => {
    const result = await read(...args);
    return result.offset === 0 ? result : { ...result, offset: 0 };
  };
  await assert.rejects(loadCatalog(f.client, f.selected), expectError('SOURCE_CHANGED', 409));
  assert.equal(f.calls.length, 3, 'A repeated first page must fail rather than duplicating tracks');
});

test('malformed projected pages and tracks fail closed with no raw metadata', async () => {
  const hidden = `fictional-hidden-${randomBytes(12).toString('hex')}`;
  const malformed = [
    null, [], {}, { items: null },
    ...[null, [], {}, track(0, { artist: null }), track(0, { title: 'x'.repeat(1025) }),
      track(0, { genre: `${hidden}\n` }), track(0, { durationSeconds: '180' }),
      track(0, { durationSeconds: 0 }), track(0, { durationSeconds: -1 }),
      track(0, { durationSeconds: Infinity }), track(0, { durationSeconds: NaN }),
      ...['', 'a'.repeat(63), 'a'.repeat(65), 'z'.repeat(64), `${hidden}\n`, 1, {}, []]
        .map((pathHash) => track(0, { pathHash })),
    ].map((item) => ({ offset: 0, totalCount: 1, items: [item], path: hidden })),
  ];
  for (const page of malformed) {
    const f = fixture([track(0)]);
    f.client.getPlaylistItems = async () => page;
    await assert.rejects(loadCatalog(f.client, f.selected), expectError('CATALOG_INVALID_RESPONSE', 502, [hidden]));
  }
});

test('the selected source snapshot cannot be changed by an in-flight caller mutation', async () => {
  const selected = playlist(1);
  const snapshot = { ...selected };
  const f = fixture([track(0)], {
    selected, before: [snapshot], after: [snapshot],
    onRead(_call, number) { if (number === 1) selected.itemCount = 2; },
  });
  const result = await loadCatalog(f.client, selected);
  assert.deepEqual(result.source, snapshot);
  assert.equal(result.tracks.length, 1);
});

test('the default five-minute total budget is checked after every await, including the final recheck', async () => {
  for (const expiresAfter of [1, 2, 3]) {
    let clock = 1234;
    const f = fixture([track(0)], {
      onRead(_call, number) { if (number === expiresAfter) clock += 300000; },
    });
    await assert.rejects(loadCatalog(f.client, f.selected, { now: () => clock }), expectError('CATALOG_TIMEOUT', 504));
    assert.equal(f.calls.length, expiresAfter);
  }
});

test('the budget is also checked before every await so no new request starts at the deadline', async () => {
  for (const expiresAtCheck of [2, 4, 6]) {
    let checks = 0;
    const f = fixture([track(0)]);
    await assert.rejects(loadCatalog(f.client, f.selected, {
      now: () => ++checks >= expiresAtCheck ? 300000 : 0,
    }), expectError('CATALOG_TIMEOUT', 504));
    assert.equal(f.calls.length, (expiresAtCheck - 2) / 2);
  }
});

test('the time budget is cumulative across pages rather than reset for each request', async () => {
  let clock = 0;
  const f = fixture(Array.from({ length: 205 }, (_value, index) => track(index)), {
    onRead() { clock += 75000; },
  });
  await assert.rejects(loadCatalog(f.client, f.selected, { now: () => clock }), expectError('CATALOG_TIMEOUT', 504));
  assert.deepEqual(f.calls, [
    ['playlists'], ['items', f.selected.id, 0, 100], ['items', f.selected.id, 100, 100], ['items', f.selected.id, 200, 5],
  ]);
});

test('a bounded in-flight read may exceed the total budget but cannot produce a catalog or trigger another read', async () => {
  let clock = 0;
  let release;
  let signalStarted;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const f = fixture([track(0)], {
    async onRead(_call, number) {
      if (number === 2) {
        signalStarted();
        await gate;
      }
    },
  });
  const pending = loadCatalog(f.client, f.selected, { now: () => clock });
  const rejected = assert.rejects(pending, expectError('CATALOG_TIMEOUT', 504));
  await started;
  clock = 305000;
  release();
  await rejected;
  assert.equal(f.calls.length, 2);
});

test('injectable budgets accept work below the limit and reject zero, exact limits and elapsed final processing', async () => {
  let clock = 0;
  const within = fixture([track(0)], { onRead() { clock += 10; } });
  assert.equal((await loadCatalog(within.client, within.selected, { now: () => clock, maxDurationMs: 31 })).tracks.length, 1);

  clock = 0;
  const exact = fixture([track(0)], { onRead() { clock += 10; } });
  await assert.rejects(loadCatalog(exact.client, exact.selected, { now: () => clock, maxDurationMs: 30 }), expectError('CATALOG_TIMEOUT', 504));

  const zero = fixture([track(0)]);
  await assert.rejects(loadCatalog(zero.client, zero.selected, { maxDurationMs: 0 }), expectError('CATALOG_TIMEOUT', 504));
  assert.deepEqual(zero.calls, []);

  let checks = 0;
  const processing = fixture([track(0)]);
  await assert.rejects(loadCatalog(processing.client, processing.selected, {
    now: () => ++checks >= 8 ? 300000 : 0,
  }), expectError('CATALOG_TIMEOUT', 504));
  assert.equal(processing.calls.length, 3);
});

test('invalid clock/budget configuration cannot disable time limits or disclose errors', async () => {
  const f = fixture([track(0)]);
  const hidden = 'fictional-private-clock';
  for (const options of [
    { now: null }, { now: () => NaN }, { now: () => Infinity }, { now: () => { throw new Error(hidden); } },
    { maxDurationMs: -1 }, { maxDurationMs: NaN }, { maxDurationMs: Infinity }, { maxDurationMs: '300000' },
  ]) {
    await assert.rejects(loadCatalog(f.client, f.selected, options), expectError('CATALOG_ERROR', 502, [hidden]));
  }
  assert.deepEqual(f.calls, []);
});

test('unknown failures at any read are sanitized and known adapter failures keep safe actionable codes', async () => {
  const hidden = `fictional-private-error-${randomBytes(12).toString('hex')}`;
  for (const failsAt of [1, 2, 3]) {
    for (const upstream of [
      new Error(hidden), { name: 'BeefwebError', code: 'BEEFWEB_AUTHENTICATION_FAILED', message: hidden },
      new BeefwebError('BEEFWEB_AUTHENTICATION_FAILED'), new BeefwebError('BEEFWEB_FORBIDDEN'),
      new BeefwebError('BEEFWEB_TIMEOUT'), new BeefwebError('CONNECTION_CLOSED'), new CatalogError('SOURCE_CHANGED'),
    ]) {
      upstream.message = hidden;
      upstream.cause = new Error(hidden);
      upstream.path = hidden;
      const f = fixture([track(0)], { onRead(_call, number) { if (number === failsAt) throw upstream; } });
      const ErrorType = upstream instanceof BeefwebError ? BeefwebError : CatalogError;
      const code = upstream instanceof BeefwebError || upstream instanceof CatalogError ? upstream.code : 'CATALOG_ERROR';
      const status = new ErrorType(code).status;
      await assert.rejects(loadCatalog(f.client, f.selected), expectError(code, status, [hidden], ErrorType));
      assert.equal(f.calls.length, failsAt);
    }
  }
});

test('rejected reads still check the total budget before forwarding an error', async () => {
  let clock = 0;
  const hidden = 'fictional-private-late-response';
  const f = fixture([track(0)], { onRead() { clock = 300000; throw new Error(hidden); } });
  await assert.rejects(loadCatalog(f.client, f.selected, { now: () => clock }), expectError('CATALOG_TIMEOUT', 504, [hidden]));
  assert.equal(f.calls.length, 1);
});

test('a late authentication rejection at any read takes precedence over the catalog budget', async () => {
  for (const failsAt of [1, 2, 3]) {
    let clock = 0;
    const f = fixture([track(0)], { onRead(_call, number) {
      if (number === failsAt) {
        clock = 300000;
        throw new BeefwebError('BEEFWEB_AUTHENTICATION_FAILED');
      }
    } });
    await assert.rejects(loadCatalog(f.client, f.selected, { now: () => clock }),
      expectError('BEEFWEB_AUTHENTICATION_FAILED', 401, [], BeefwebError));
    assert.equal(f.calls.length, failsAt);
  }
});

test('CatalogError accepts only fixed codes, messages and statuses', () => {
  for (const code of [undefined, null, 'fictional-private-error', '__proto__', 'constructor', {}, 401]) {
    expectError('CATALOG_ERROR', 502, ['fictional-private-error'])(new CatalogError(code));
  }
  for (const [code, status] of [
    ['SOURCE_REQUIRED', 409], ['SOURCE_CHANGED', 409], ['CATALOG_TOO_LARGE', 413],
    ['CATALOG_TIMEOUT', 504], ['CATALOG_INVALID_RESPONSE', 502],
    ['CATALOG_CANCELLED', 409], ['CATALOG_BUSY', 409],
  ]) {
    expectError(code, status)(new CatalogError(code));
  }
});

test('the synchronous load factory is idle until next and yields one page of raw progress per step', async () => {
  const items = Array.from({ length: 205 }, (_, index) => track(index));
  items[100] = { ...items[0] };
  const selected = playlist(items.length, { title: 'ALL MUSIC', totalTime: 0 });
  const snapshot = { ...selected };
  const latest = { ...snapshot, title: 'Renamed source' };
  const f = fixture(items, { selected, before: [snapshot], after: [latest] });
  const load = createCatalogLoad(f.client, selected);
  assert.equal(load.then, undefined);
  assert.deepEqual(Object.keys(load).sort(), ['cancel', 'next']);
  selected.id = 'caller-changed-id';
  selected.itemCount = 1;
  await Promise.resolve();
  assert.deepEqual(f.calls, [], 'Creating a job must not start an upstream read');

  const first = await load.next();
  assert.deepEqual(first, { done: false, progress: { loadedEntries: 100, totalEntries: 205 } });
  first.progress.loadedEntries = 99999;
  await Promise.resolve();
  assert.deepEqual(f.calls, [['playlists'], ['items', snapshot.id, 0, 100]]);
  const second = await load.next();
  assert.deepEqual(second, { done: false, progress: { loadedEntries: 200, totalEntries: 205 } });
  assert.deepEqual(f.calls[2], ['items', snapshot.id, 100, 100]);
  assert.equal(f.calls.length, 3, 'Progress must not run a background page loop');
  const final = await load.next();
  assert.deepEqual(Object.keys(final).sort(), ['catalog', 'done']);
  assert.equal(final.done, true);
  assert.deepEqual(final.catalog.source, latest);
  assert.equal(final.catalog.tracks.length, 204);
  assert.deepEqual(f.calls.slice(3), [['items', snapshot.id, 200, 5], ['playlists']]);
  assert.equal(f.maxInFlight, 1);
  assert.deepEqual(await load.next(), final, 'A completed step is idempotent, with no new reads');
  assert.equal(f.calls.length, 5);
});

test('invalid factory inputs throw safe errors synchronously without reading the client', () => {
  const f = fixture([track(0)]);
  assert.throws(() => createCatalogLoad(f.client, null), expectError('SOURCE_REQUIRED', 409));
  assert.throws(() => createCatalogLoad(f.client, playlist(100001)), expectError('CATALOG_TOO_LARGE', 413));
  assert.throws(() => createCatalogLoad(f.client, f.selected, { now: null }), expectError('CATALOG_ERROR', 502));
  assert.deepEqual(f.calls, []);
});

test('cancel is idempotent before starting and between pages, with no partial results or later reads', async () => {
  for (const advance of [false, true]) {
    const f = fixture(Array.from({ length: 101 }, (_, index) => track(index)));
    const load = createCatalogLoad(f.client, f.selected);
    if (advance) assert.deepEqual(await load.next(), { done: false, progress: { loadedEntries: 100, totalEntries: 101 } });
    load.cancel();
    load.cancel();
    await assert.rejects(load.next(), expectError('CATALOG_CANCELLED', 409));
    await assert.rejects(load.next(), expectError('CATALOG_CANCELLED', 409));
    assert.equal(f.calls.length, advance ? 2 : 0);
    assert.deepEqual(Object.keys(load).sort(), ['cancel', 'next'], 'Retained arrays/references are never exposed by the job');
  }
});

test('cancel during any pending read discards the response and cannot finalize or resurrect the job', async () => {
  for (const pauseAt of [1, 2, 3, 4]) {
    const started = deferred();
    const gate = deferred();
    const f = fixture(Array.from({ length: 101 }, (_, index) => track(index)), {
      async onRead(_call, number) {
        if (number === pauseAt) {
          started.resolve();
          await gate.promise;
        }
      },
    });
    const load = createCatalogLoad(f.client, f.selected);
    if (pauseAt >= 3) await load.next();
    const pending = load.next();
    const rejected = assert.rejects(pending, expectError('CATALOG_CANCELLED', 409));
    await started.promise;
    load.cancel();
    await assert.rejects(load.next(), expectError('CATALOG_CANCELLED', 409));
    gate.resolve();
    await rejected;
    await assert.rejects(load.next(), expectError('CATALOG_CANCELLED', 409));
    assert.equal(f.calls.length, pauseAt);
    assert.equal(f.maxInFlight, 1);
  }
});

test('cancellation between a settled upstream read and its continuation never produces a catalog', async () => {
  const f = fixture([track(0)]);
  const load = createCatalogLoad(f.client, f.selected);
  f.client.getPlaylistItems = () => {
    const result = Promise.resolve({ offset: 0, totalCount: 1, items: [track(0)] });
    result.then(() => queueMicrotask(() => load.cancel()));
    return result;
  };
  await assert.rejects(load.next(), expectError('CATALOG_CANCELLED', 409));
  assert.deepEqual(f.calls, [['playlists']], 'No final recheck may start after cancel');
  await assert.rejects(load.next(), expectError('CATALOG_CANCELLED', 409));
});

test('cancel after completion drops the job result without mutating the delivered catalog', async () => {
  const f = fixture([track(0, { pathHash: 'a'.repeat(64) })]);
  const load = createCatalogLoad(f.client, f.selected);
  const result = await load.next();
  const snapshot = structuredClone(result.catalog);
  load.cancel();
  await assert.rejects(load.next(), expectError('CATALOG_CANCELLED', 409));
  assert.deepEqual(result.catalog, snapshot);
  assert.equal(f.calls.length, 3);
});

test('only one next may be pending, and rejecting overlapping steps does not cancel the original one', async () => {
  for (const pauseAt of [1, 2, 3, 4]) {
    const started = deferred();
    const gate = deferred();
    const f = fixture(Array.from({ length: 101 }, (_, index) => track(index)), {
      async onRead(_call, number) {
        if (number === pauseAt) {
          started.resolve();
          await gate.promise;
        }
      },
    });
    const load = createCatalogLoad(f.client, f.selected);
    if (pauseAt >= 3) await load.next();
    const pending = load.next();
    await started.promise;
    await assert.rejects(load.next(), expectError('CATALOG_BUSY', 409));
    await assert.rejects(load.next(), expectError('CATALOG_BUSY', 409));
    assert.equal(f.calls.length, pauseAt);
    gate.resolve();
    let result = await pending;
    if (!result.done) result = await load.next();
    assert.equal(result.done, true);
    assert.equal(result.catalog.tracks.length, 101);
    assert.equal(f.calls.length, 4);
    assert.equal(f.maxInFlight, 1);
  }
});

test('a failed later page never exposes partial tracks and cannot be retried on the same job', async () => {
  const f = fixture(Array.from({ length: 101 }, (_, index) => track(index)));
  const read = f.client.getPlaylistItems;
  f.client.getPlaylistItems = async (...args) => {
    const page = await read(...args);
    return page.offset === 100 ? { ...page, totalCount: 102 } : page;
  };
  const load = createCatalogLoad(f.client, f.selected);
  assert.deepEqual(await load.next(), { done: false, progress: { loadedEntries: 100, totalEntries: 101 } });
  await assert.rejects(load.next(), expectError('SOURCE_CHANGED', 409));
  await assert.rejects(load.next(), expectError('SOURCE_CHANGED', 409));
  assert.equal(f.calls.length, 3);
  load.cancel();
  await assert.rejects(load.next(), expectError('CATALOG_CANCELLED', 409));
});

test('the five-minute budget includes idle time since creation and between caller-controlled pages', async () => {
  for (const advance of [false, true]) {
    let clock = 1234;
    const f = fixture(Array.from({ length: 101 }, (_, index) => track(index)));
    const load = createCatalogLoad(f.client, f.selected, { now: () => clock });
    if (advance) await load.next();
    clock += 300000;
    await assert.rejects(load.next(), expectError('CATALOG_TIMEOUT', 504));
    await assert.rejects(load.next(), expectError('CATALOG_TIMEOUT', 504));
    assert.equal(f.calls.length, advance ? 2 : 0);
  }
});

test('a load can take more than twenty seconds within the five-minute budget', async () => {
  let clock = 0;
  const f = fixture([track(0)], { onRead() { clock += 99000; } });
  const result = await loadCatalog(f.client, f.selected, { now: () => clock });
  assert.equal(result.tracks.length, 1);
  assert.equal(clock, 297000);
});

test('elapsed page processing cannot return progress, and a backward clock fails closed', async () => {
  let clock = 0;
  const items = Array.from({ length: 101 }, (_, index) => track(index));
  items[0] = { ...items[0], get title() { clock = 300000; return 'Fictional title'; } };
  const f = fixture(items);
  const load = createCatalogLoad(f.client, f.selected, { now: () => clock });
  await assert.rejects(load.next(), expectError('CATALOG_TIMEOUT', 504));
  await assert.rejects(load.next(), expectError('CATALOG_TIMEOUT', 504));
  assert.equal(f.calls.length, 2);
  clock = 10;
  const backward = fixture([track(0)]);
  const other = createCatalogLoad(backward.client, backward.selected, { now: () => clock });
  clock = 9;
  await assert.rejects(other.next(), expectError('CATALOG_ERROR', 502));
  assert.deepEqual(backward.calls, []);
});

test('late authentication rejection survives cancellation and expiry; other rejected reads stay canceled', async () => {
  for (const authentication of [false, true]) {
    let clock = 0;
    const started = deferred();
    const gate = deferred();
    const hidden = 'fictional-private-rejection';
    const f = fixture([track(0)], {
      async onRead(_call, number) {
        if (number === 2) {
          started.resolve();
          await gate.promise;
        }
      },
    });
    const load = createCatalogLoad(f.client, f.selected, { now: () => clock });
    const pending = load.next();
    const rejected = assert.rejects(pending, authentication
      ? expectError('BEEFWEB_AUTHENTICATION_FAILED', 401, [hidden], BeefwebError)
      : expectError('CATALOG_CANCELLED', 409, [hidden]));
    await started.promise;
    load.cancel();
    clock = 305000;
    const error = authentication ? new BeefwebError('BEEFWEB_AUTHENTICATION_FAILED') : new Error(hidden);
    error.message = hidden;
    error.cause = hidden;
    gate.reject(error);
    await rejected;
    await assert.rejects(load.next(), expectError('CATALOG_CANCELLED', 409));
    assert.equal(f.calls.length, 2);
  }
});

test('the 32 MiB cap charges UTF-8 bytes, hashes and fixed overhead for every raw row before trimming or deduplication', async () => {
  const item = track(0, {
    artist: '\u3000'.repeat(1000), title: '\u3000'.repeat(1000), genre: '\u00a0'.repeat(1000), pathHash: 'a'.repeat(64),
  });
  const rowBytes = 128 + Buffer.byteLength(item.artist) + Buffer.byteLength(item.title)
    + Buffer.byteLength(item.genre) + Buffer.byteLength(item.pathHash);
  assert.equal(rowBytes, 8192);
  assert.equal(rowBytes * 4096, 32 * 1024 * 1024);
  const exact = fixture(Array(4096).fill(item));
  const result = await loadCatalog(exact.client, exact.selected, { now: () => 0 });
  assert.equal(result.summary.sourceEntries, 4096);
  assert.equal(result.summary.trackCount, 1);
  assert.equal(result.summary.duplicateCount, 4095);
  assert.deepEqual(result.tracks[0], { id: 'track-0', artist: '', title: '', genre: '', durationSeconds: 180 });
  assert.equal(result.summary.playbackEligibleCount, 0);

  const over = fixture(Array(4097).fill(item));
  const load = createCatalogLoad(over.client, over.selected, { now: () => 0 });
  for (let offset = 100; offset <= 4000; offset += 100) {
    assert.deepEqual(await load.next(), { done: false, progress: { loadedEntries: offset, totalEntries: 4097 } });
  }
  await assert.rejects(load.next(), expectError('CATALOG_TOO_LARGE', 413));
  await assert.rejects(load.next(), expectError('CATALOG_TOO_LARGE', 413));
  assert.equal(over.calls.length, 42, 'Do not perform the final source read or retry an over-budget page');
  assert.match(new CatalogError('CATALOG_TOO_LARGE').message, /100000.*32 MiB.*smaller/u);
});

test('known paths preserve distinct recordings, missing paths use metadata fallback, and every shared raw path is unplayable', async () => {
  const same = track(0);
  const incomplete = { artist: '', title: '', genre: '', durationSeconds: null };
  const items = [
    { ...same, pathHash: 'a'.repeat(64) },
    { ...same, pathHash: 'b'.repeat(64) },
    { ...same, pathHash: 'a'.repeat(64) },
    { ...track(1), pathHash: 'a'.repeat(64) },
    { ...same, pathHash: null },
    { ...same, artist: same.artist.toUpperCase(), title: same.title.toLowerCase() },
    { ...incomplete },
    { ...incomplete, pathHash: null },
    { ...incomplete, pathHash: 'c'.repeat(64) },
    { ...incomplete, pathHash: 'c'.repeat(64) },
    { ...incomplete, pathHash: 'd'.repeat(64) },
  ];
  const f = fixture(items);
  const result = await loadCatalog(f.client, f.selected);
  const retained = [0, 1, 3, 4, 6, 7, 8, 10];
  assert.deepEqual(result.tracks.map((item) => item.id), retained.map((index) => `track-${index}`));
  assert.deepEqual(result.references, new Map(retained.map((index) => [
    `track-${index}`, reference(items[index], index, index === 1 || index === 10),
  ])));
  assert.equal(result.summary.duplicateCount, 3);
  assert.equal(result.summary.playbackEligibleCount, 2);
  assert.equal(result.references.get('track-0').playable, false, 'An identical duplicate cannot make its retained row safe');
  assert.equal(result.references.get('track-3').playable, false, 'Unique metadata cannot prove subsong identity');
  assert.equal(result.references.get('track-10').playable, true, 'Playback eligibility depends on path identity, not complete tags');
});

test('shared raw paths across pages remain unplayable after deduplication while distinct identical-tag paths survive', async () => {
  const items = Array.from({ length: 102 }, (_, index) => track(index));
  items[0] = track(0, { pathHash: 'e'.repeat(64) });
  items[100] = { ...items[0] };
  items[101] = { ...items[0], pathHash: 'f'.repeat(64) };
  const f = fixture(items);
  const result = await loadCatalog(f.client, f.selected);
  assert.equal(result.tracks.length, 101);
  assert.equal(result.references.has('track-100'), false);
  assert.equal(result.references.get('track-0').playable, false);
  assert.deepEqual(result.references.get('track-101'), reference(items[101], 101, true));
  assert.equal(result.summary.playbackEligibleCount, 1);
});

test('fingerprints hash the exact projected row tuple, treating absent hashes as null and ignoring extra identity', () => {
  const item = track(0, { pathHash: 'a'.repeat(64), artist: '  Ensemble; Guest, Other  ', genre: ' Jazz / Soul ' });
  assert.equal(trackFingerprint(item), reference(item, 0).fingerprint);
  assert.match(trackFingerprint(item), /^[a-f0-9]{64}$/u);
  assert.equal(trackFingerprint(track(0)), trackFingerprint(track(0, { pathHash: null })));
  assert.equal(trackFingerprint(track(0, { pathHash: undefined })), trackFingerprint(track(0)));
  assert.equal(trackFingerprint({ ...item, sourceIndex: 10, filename: 'not part of the tuple' }), trackFingerprint(item));
  for (const overrides of [
    { pathHash: 'b'.repeat(64) }, { artist: item.artist.trim() }, { title: 'Other title' },
    { genre: item.genre.toLowerCase() }, { durationSeconds: 181 },
  ]) {
    assert.notEqual(trackFingerprint({ ...item, ...overrides }), trackFingerprint(item));
  }
});

test('references contain only hashes and source indices; public tracks, source and summary have no identity extras', async () => {
  const item = Object.freeze({
    ...track(0), pathHash: 'a'.repeat(64), artist: '  Artist  ', title: ' ? ', genre: ' Jazz ',
    get path() { assert.fail('Raw paths must never be read'); },
    get filename() { assert.fail('Filenames must never be read'); },
    sourceIndex: 999, fingerprint: 'fictional-private-extra', playable: false,
  });
  const f = fixture([item]);
  const result = await loadCatalog(f.client, f.selected);
  assert.deepEqual(result.tracks, [{ id: 'track-0', artist: 'Artist', title: '', genre: 'Jazz', durationSeconds: 180 }]);
  assert.deepEqual(result.references, new Map([['track-0', reference(item, 0, true)]]));
  assert.deepEqual(Object.keys(result).sort(), ['references', 'source', 'summary', 'tracks']);
  assert.deepEqual(Object.keys(result.references.get('track-0')).sort(), ['fingerprint', 'pathHash', 'playable', 'sourceIndex']);
  const publicJson = JSON.stringify({ source: result.source, tracks: result.tracks, summary: result.summary });
  for (const forbidden of [item.pathHash, 'pathHash', 'fingerprint', 'sourceIndex', 'fictional-private-extra']) {
    assert.ok(!publicJson.includes(forbidden));
  }
  assert.equal(result.references.get('track-0').fingerprint, trackFingerprint(item), 'Verification hashes raw projected tags, not display normalization');
});

test('choice lists cap at the first 1000 sorted whole values while counts and the complete track pool remain available', async () => {
  const items = Array.from({ length: 1003 }, (_, index) => {
    const label = String(1002 - index).padStart(4, '0');
    return track(index, { artist: `Artist ${label}; Guest, Other`, genre: `Genre ${label} / Fusion` });
  });
  items.push(track(1003, { artist: items[0].artist.toLowerCase(), genre: items[0].genre.toLowerCase() }));
  const f = fixture(items);
  const { tracks, summary } = await loadCatalog(f.client, f.selected);
  assert.equal(tracks.length, 1004);
  assert.deepEqual(summary.choiceCounts, { artists: 1003, genres: 1003 });
  assert.equal(summary.choicesLimited, true);
  assert.deepEqual(summary.artists, Array.from({ length: 1000 }, (_, index) => `Artist ${String(index).padStart(4, '0')}; Guest, Other`));
  assert.deepEqual(summary.genres, Array.from({ length: 1000 }, (_, index) => `Genre ${String(index).padStart(4, '0')} / Fusion`));
  assert.equal(tracks[0].artist, 'Artist 1002; Guest, Other');
  assert.equal(summary.artists.includes(tracks[0].artist), false);
});

test('choice limiting is false at exactly 1000 and true when either individual list exceeds the limit', async () => {
  for (const field of ['artist', 'genre']) {
    const items = Array.from({ length: 1001 }, (_, index) => track(index, { [field]: `Value ${String(index).padStart(4, '0')}` }));
    const exact = fixture(items.slice(0, 1000));
    const limited = fixture(items);
    const exactResult = await loadCatalog(exact.client, exact.selected);
    const limitedResult = await loadCatalog(limited.client, limited.selected);
    const dimension = field === 'artist' ? 'artists' : 'genres';
    assert.equal(exactResult.summary.choicesLimited, false);
    assert.equal(limitedResult.summary.choicesLimited, true);
    assert.equal(exactResult.summary.choiceCounts[dimension], 1000);
    assert.equal(limitedResult.summary.choiceCounts[dimension], 1001);
    assert.deepEqual(limitedResult.summary[dimension], exactResult.summary[dimension]);
  }
});
