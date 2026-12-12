import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { createApp } from '../src/server.js';

const player = { name: 'foobar2000', version: '1.6.18', pluginVersion: '0.10' };
const metadataColumns = new URLSearchParams({ columns: ['$meta(artist)', '$meta(title)', '$meta(genre)', '%length_seconds%', '%path%'].join(',') }).toString();
const playlistItems = {
  p1: [
    { columns: ['Aurora', 'First light', 'Chill', '180', 'C:\\Fictional\\one.flac'] },
    { columns: ['Pulse', 'Night drive', 'Dance', '200', 'C:\\Fictional\\two.flac'] },
    { columns: ['Aurora', '<img src=x onerror=alert(1)>', 'Rock', '220', 'C:\\Fictional\\three.flac'] },
  ],
  p2: [{ columns: ['Other artist', 'Other song', '', '180', 'C:\\Fictional\\other.flac'] }],
};
const playlists = [
  { id: 'p1', index: 0, title: 'Fictional source', itemCount: 3, totalTime: 600, isCurrent: true },
  { id: 'empty', index: 1, title: 'Empty source', itemCount: 0, totalTime: 0, isCurrent: false },
  { id: 'p2', index: 2, title: '<img src=x onerror=alert(1)>', itemCount: 1, totalTime: 180, isCurrent: false },
];

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
}

async function fixture(t, options = {}) {
  const username = `fixture-${randomBytes(8).toString('hex')}`;
  const password = randomBytes(24).toString('hex');
  const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  const state = { requests: [], playlists: structuredClone(playlists), items: structuredClone(playlistItems), status: 200, itemStatus: 200 };
  state.playback = { playbackState: 'stopped', activeItem: null, permissions: { changePlaylists: true }, options: [
    { id: 'playbackOrder', type: 'enum', value: 0, enumNames: ['Default', 'Shuffle (tracks)'] },
    { id: 'stopAfterCurrentTrack', type: 'bool', value: false },
  ] };
  state.queue = [];
  state.outputCount = 0;
  const upstream = http.createServer(async (request, response) => {
    state.requests.push({ method: request.method, path: request.url });
    if (request.headers.authorization !== authorization) {
      response.writeHead(401); response.end('Do not relay upstream error details'); return;
    }
    if (state.status !== 200) {
      response.writeHead(state.status); response.end('Do not relay upstream error details'); return;
    }
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'POST') {
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const text = Buffer.concat(chunks).toString();
        const body = text ? JSON.parse(text) : null;
        state.requests.at(-1).body = body;
        if (request.url === '/api/playlists/add') {
          assert.match(body.title, /^MobMentality - [a-f0-9]{16}$/u);
          assert.deepEqual(Object.keys(body).sort(), ['setCurrent', 'title']);
          assert.equal(body.setCurrent, false);
          const id = `out-${++state.outputCount}`;
          const output = { id, index: state.playlists.length, title: body.title, itemCount: 0, totalTime: 0, isCurrent: false };
          state.playlists.push(output);
          state.items[id] = [];
          response.end(JSON.stringify(output));
        } else {
          const copy = /^\/api\/playlists\/(p1|p2)\/(out-\d+)\/items\/copy$/u.exec(request.url);
          const start = /^\/api\/player\/play\/(out-\d+)\/0$/u.exec(request.url);
          if (copy && state.items[copy[2]]) {
            assert.equal(body.targetIndex, -1);
            assert.equal(body.items.length, 1);
            const item = state.items[copy[1]][body.items[0]];
            assert.ok(item);
            await state.beforeCopy?.();
            state.items[copy[2]].push(structuredClone(item));
            state.playlists.find((list) => list.id === copy[2]).itemCount += 1;
          } else if (start && state.items[start[1]]?.length) {
            assert.equal(body, null);
            state.playback.playbackState = 'playing';
            state.playback.activeItem = { playlistId: start[1], index: 0 };
          } else throw new Error('Unexpected fixture write');
          if (state.loseWriteResponse) return response.destroy();
          response.writeHead(204).end();
        }
      } catch { response.writeHead(500).end('{}'); }
    } else if (request.method !== 'GET') {
      response.writeHead(405).end();
    } else if (request.url === '/api/player') {
      const reading = state.playback.playbackState === 'playing' ? state.transition?.shift() : null;
      response.end(JSON.stringify({ player: { info: player, ...state.playback, ...reading } }));
    } else if (request.url === '/api/playqueue') {
      response.end(JSON.stringify({ playQueue: state.queue }));
    } else if (request.url === '/api/playlists') {
      response.end(JSON.stringify({ playlists: state.playlists }));
    } else {
      const [path, query] = request.url.split('?');
      const match = /^\/api\/playlists\/(p1|p2|out-\d+)\/items\/(\d+):(\d+)$/u.exec(path);
      if (!match || query !== metadataColumns) { response.writeHead(404); response.end(); return; }
      if (state.itemStatus !== 200) { response.writeHead(state.itemStatus); response.end('Private item failure'); return; }
      const [, id, start, size] = match;
      const offset = Number(start);
      const items = state.items[id];
      await state.beforeItems?.(id, offset);
      response.end(JSON.stringify({ playlistItems: { offset, totalCount: items.length, items: items.slice(offset, offset + Number(size)) } }));
    }
  });
  const address = await listen(upstream);
  const app = await createApp(options);
  const origin = await listen(app);
  t.after(async () => { await close(app); await close(upstream); });

  async function request(path, { method = 'GET', token, body, headers = {}, includeOrigin = true, includeClient = true } = {}) {
    const allHeaders = { ...headers };
    if (includeClient) allHeaders['X-MobMentality-Client'] = '1';
    if (includeOrigin && method !== 'GET' && !Object.hasOwn(allHeaders, 'Origin')) allHeaders.Origin = origin;
    if (token) allHeaders['X-MobMentality-Session'] = token;
    if (body !== undefined && !Object.hasOwn(allHeaders, 'Content-Type')) allHeaders['Content-Type'] = 'application/json';
    return fetch(origin + path, {
      method, headers: allHeaders,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  }

  async function connect(extra = {}) {
    const response = await request('/api/connect', { method: 'POST', body: { address, username, password, ...extra } });
    return { response, data: await response.json() };
  }
  return { request, connect, state, username, password, address, origin, app };
}

async function loadedFixture(t, options) {
  const f = await fixture(t, options);
  const { data } = await f.connect();
  const token = data.sessionToken;
  const post = (path, body = {}) => f.request(path, { method: 'POST', token, body });
  assert.equal((await post('/api/source', { playlistId: 'p1' })).status, 200);
  const response = await post('/api/catalog');
  assert.equal(response.status, 200);
  return { ...f, token, post, loaded: await response.json() };
}

const scenario = {
  groups: [
    { id: 'rock', name: 'Rock friends', count: 10, artists: [], genres: ['Rock'] },
    { id: 'dance', name: 'Dance friends', count: 2, artists: [], genres: ['Dance'] },
  ],
  host: { artists: [], genres: [] },
  settings: { policy: 'democracy', hostInfluence: 20, variety: 50 },
};

test('Quick Party samples only the session catalog; attendance preserves history and never commands the player', async (t) => {
  const f = await loadedFixture(t);
  const route = '/api/simulation/guests';
  const other = (await f.connect()).data.sessionToken;
  assert.equal((await f.request(route)).status, 401);
  assert.equal((await f.request(route, { token: other })).status, 409);
  assert.equal((await f.request(route, { token: f.token, includeClient: false })).status, 403);
  const scenario = { groups: [{ id: 'manual', name: 'Observers', count: 2 }], host: { genres: ['Chill'] },
    settings: { policy: 'democracy', hostInfluence: 5, variety: 0 } };
  await f.post('/api/simulation', scenario);
  const current = (await (await f.post('/api/simulation/next')).json()).simulation;
  assert.equal(current.history.length, 1);
  assert.equal((await f.post('/api/playback/prepare')).status, 200);
  const upstream = f.state.requests.length;
  const { guests } = await (await f.request(route, { token: f.token })).json();
  assert.equal(guests.length, 3);
  const guest = guests.find((g) => g.artists[0] === 'Pulse');
  assert.deepEqual(guest.genres, ['Dance']);
  const status = async () => (await (await f.request('/api/playback', { token: f.token })).json()).playback.status;
  assert.equal(await status(), 'prepared', 'Generating outside guests does not revoke a prepared Start');
  const apply = async (groups) => (await (await f.post('/api/simulation', { ...current.scenario, groups })).json()).simulation;
  const present = [...current.scenario.groups, guest];
  const joined = await apply(present);
  assert.equal(joined.attendeeCount, 3);
  assert.equal(joined.queue[0].track.artist, 'Pulse');
  assert.deepEqual(joined.history, current.history);
  assert.deepEqual(joined.scenario, { ...current.scenario, groups: present });
  assert.equal(await status(), 'released', 'A changed crowd revokes the old Start without changing the output');
  assert.deepEqual(await apply(current.scenario.groups), current);
  assert.deepEqual(await apply(present), joined);
  assert.equal(f.state.requests.length, upstream);
});

test('serves a host-only console with no-cache and restrictive security headers', async (t) => {
  const f = await fixture(t);
  const response = await f.request('/', { includeClient: false });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal(response.headers.get('set-cookie'), null);
  const html = await response.text();
  assert.match(html, /type="password"/);
  assert.match(html, /id="connection-fields" disabled/);
  for (const asset of ['/app.js', '/styles.css']) assert.equal((await f.request(asset)).status, 200);
  assert.deepEqual(f.state.requests, []);
});

test('connects with supplied credentials and returns only picker metadata', async (t) => {
  const f = await fixture(t);
  const { response, data } = await f.connect();
  assert.equal(response.status, 200);
  assert.match(data.sessionToken, /^[a-f0-9]{64}$/);
  assert.deepEqual(data.connection, { address: f.address, player });
  assert.equal(data.idleTimeoutSeconds, 1800);
  assert.equal(data.selectedPlaylist, null);
  assert.deepEqual(Object.keys(data.playlists[0]).sort(), ['id', 'itemCount', 'title', 'totalTime']);
  const serialized = JSON.stringify(data);
  assert.ok(!serialized.includes(f.password));
  assert.ok(!serialized.includes(f.username));
  assert.ok(!serialized.includes('Private fixture metadata'));
  assert.deepEqual(f.state.requests.map((r) => r.path).sort(), ['/api/player', '/api/playlists']);
});

test('source selection stays in the app and only sends fixed GET requests upstream', async (t) => {
  const f = await fixture(t);
  const { data } = await f.connect();
  const response = await f.request('/api/source', { method: 'POST', token: data.sessionToken, body: { playlistId: 'p2' } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).selectedPlaylist.id, 'p2');
  const refresh = await f.request('/api/playlists', { token: data.sessionToken });
  assert.equal((await refresh.json()).selectedPlaylist.id, 'p2');
  assert.deepEqual(f.state.playlists, playlists);
  assert.ok(f.state.requests.every((r) => r.method === 'GET' && ['/api/player', '/api/playlists'].includes(r.path)));
});

test('refresh clears a removed or newly empty selected source', async (t) => {
  const f = await fixture(t);
  const { data } = await f.connect();
  const token = data.sessionToken;
  await f.request('/api/source', { method: 'POST', token, body: { playlistId: 'p1' } });
  f.state.playlists[0].itemCount = 0;
  let response = await f.request('/api/playlists', { token });
  let result = await response.json();
  assert.equal(result.selectionCleared, true);
  assert.equal(result.selectedPlaylist, null);
  await f.request('/api/source', { method: 'POST', token, body: { playlistId: 'p2' } });
  f.state.playlists = [];
  response = await f.request('/api/playlists', { token });
  result = await response.json();
  assert.equal(result.selectionCleared, true);
  assert.deepEqual(result.playlists, []);
});

test('rejects missing, empty and invalid source IDs without mutating the player', async (t) => {
  const f = await fixture(t);
  const { data } = await f.connect();
  for (const [playlistId, status, code] of [
    ['missing', 409, 'PLAYLIST_MISSING'], ['empty', 409, 'EMPTY_PLAYLIST'], [{ id: 'p1' }, 400, 'INVALID_REQUEST'],
  ]) {
    const response = await f.request('/api/source', { method: 'POST', token: data.sessionToken, body: { playlistId } });
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
  }
  assert.deepEqual(f.state.playlists, playlists);
});

test('authentication and permission failures are distinct and sanitized', async (t) => {
  const f = await fixture(t);
  let result = await f.connect({ password: randomBytes(24).toString('hex') });
  assert.equal(result.response.status, 401);
  assert.equal(result.data.error.code, 'BEEFWEB_AUTHENTICATION_FAILED');
  assert.ok(!JSON.stringify(result.data).includes('upstream error details'));
  f.state.status = 403;
  result = await f.connect();
  assert.equal(result.response.status, 403);
  assert.equal(result.data.error.code, 'BEEFWEB_FORBIDDEN');
});

test('revoked upstream credentials dispose the app session', async (t) => {
  const f = await fixture(t);
  const { data } = await f.connect();
  f.state.status = 401;
  const first = await f.request('/api/playlists', { token: data.sessionToken });
  assert.equal((await first.json()).error.code, 'BEEFWEB_AUTHENTICATION_FAILED');
  const count = f.state.requests.length;
  const second = await f.request('/api/playlists', { token: data.sessionToken });
  assert.equal((await second.json()).error.code, 'SESSION_EXPIRED');
  assert.equal(f.state.requests.length, count);
});

test('disconnect is idempotent, destroys access, and sends no upstream command', async (t) => {
  const f = await fixture(t);
  const { data } = await f.connect();
  const count = f.state.requests.length;
  for (let i = 0; i < 2; i += 1) {
    const response = await f.request('/api/disconnect', { method: 'POST', token: data.sessionToken, body: {} });
    assert.deepEqual(await response.json(), { disconnected: true });
  }
  const response = await f.request('/api/playlists', { token: data.sessionToken });
  assert.equal(response.status, 401);
  assert.equal(f.state.requests.length, count);
});

test('idle expiry rejects access without contacting Beefweb again', async (t) => {
  let time = 100;
  const f = await fixture(t, { now: () => time });
  const { data } = await f.connect();
  time += 30 * 60 * 1000;
  const count = f.state.requests.length;
  const response = await f.request('/api/playlists', { token: data.sessionToken });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, 'SESSION_EXPIRED');
  assert.equal(f.state.requests.length, count);
});

test('source choices are isolated between in-memory sessions', async (t) => {
  const f = await fixture(t);
  const first = await f.connect();
  const second = await f.connect();
  assert.notEqual(first.data.sessionToken, second.data.sessionToken);
  await f.request('/api/source', { method: 'POST', token: first.data.sessionToken, body: { playlistId: 'p1' } });
  const response = await f.request('/api/playlists', { token: second.data.sessionToken });
  assert.equal((await response.json()).selectedPlaylist, null);
});

test('rejects cross-origin, missing-origin and simple requests before connecting', async (t) => {
  const f = await fixture(t);
  const cases = [
    { headers: { Origin: 'https://untrusted.invalid' } },
    { includeOrigin: false },
    { includeClient: false },
    { headers: { Origin: 'null' } },
  ];
  for (const extra of cases) {
    const response = await f.request('/api/connect', { method: 'POST', body: {}, ...extra });
    assert.equal(response.status, 403);
  }
  assert.deepEqual(f.state.requests, []);
});

test('rejects DNS-rebinding Host headers even for the static console', async (t) => {
  const f = await fixture(t);
  const status = await new Promise((resolve, reject) => {
    const request = http.get(f.origin, { headers: { Host: 'untrusted.invalid' } }, (response) => {
      response.resume(); response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
  });
  assert.equal(status, 403);
  assert.deepEqual(f.state.requests, []);
});

test('rejects invalid, non-JSON and oversized bodies without relaying input', async (t) => {
  const f = await fixture(t);
  for (const [body, headers, status] of [
    ['not-json', {}, 400], [[], {}, 400], [{}, { 'Content-Type': 'text/plain' }, 415],
    [{ padding: 'x'.repeat(9000) }, {}, 413],
  ]) {
    const response = await f.request('/api/connect', { method: 'POST', body, headers });
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, 'INVALID_REQUEST');
  }
  assert.deepEqual(f.state.requests, []);
});

test('has no playback, arbitrary proxy, configuration or filesystem routes', async (t) => {
  const f = await fixture(t);
  for (const path of ['/api/player/stop', '/api/proxy', '/api/config', '/api/browser/roots', '/api/connect?address=secret']) {
    assert.equal((await f.request(path, { method: 'POST', body: {} })).status, 404);
  }
  assert.equal((await f.request('/src/server.js')).status, 404);
  assert.equal((await f.request('/api/playlists')).status, 401);
  assert.deepEqual(f.state.requests, []);
});

test('bounds abandoned sessions and sanitizes unexpected local failures', async (t) => {
  const f = await fixture(t, { maxSessions: 1 });
  await f.connect();
  const count = f.state.requests.length;
  const result = await f.connect();
  assert.equal(result.response.status, 429);
  assert.equal(result.data.error.code, 'SESSION_LIMIT');
  assert.equal(f.state.requests.length, count);
  const broken = await fixture(t, { createClient: async () => { throw new Error('private internal details'); } });
  const failed = await broken.connect();
  assert.equal(failed.response.status, 500);
  assert.ok(!JSON.stringify(failed.data).includes('private internal details'));
});

test('disconnect during refresh cannot resurrect a session; competing reads are bounded', async (t) => {
  let calls = 0;
  let disposed = 0;
  let release;
  let started;
  const pending = new Promise((resolve) => { release = resolve; });
  const reading = new Promise((resolve) => { started = resolve; });
  const f = await fixture(t, {
    createClient: async () => ({
      address: 'http://127.0.0.1',
      getPlayer: async () => player,
      getPlaylists: async () => { calls += 1; if (calls === 2) { started(); await pending; } return playlists; },
      dispose: () => { disposed += 1; },
    }),
  });
  const { data } = await f.connect();
  const refresh = f.request('/api/playlists', { token: data.sessionToken });
  await reading;
  const competing = await f.request('/api/playlists', { token: data.sessionToken });
  assert.equal(competing.status, 409);
  const disconnect = await f.request('/api/disconnect', { method: 'POST', token: data.sessionToken, body: {} });
  assert.equal(disconnect.status, 200);
  release();
  const response = await refresh;
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, 'SESSION_EXPIRED');
  assert.equal(disposed, 1);
});

test('a slow source request cannot renew a session after its idle deadline', async (t) => {
  let time = 100;
  let reads = 0;
  let disposed = 0;
  const f = await fixture(t, {
    now: () => time,
    createClient: async () => ({
      address: 'http://127.0.0.1',
      getPlayer: async () => player,
      getPlaylists: async () => { reads += 1; return playlists; },
      dispose: () => { disposed += 1; },
    }),
  });
  const { data } = await f.connect();
  const deadline = time + 30 * 60 * 1000;
  time = deadline - 1;
  const body = JSON.stringify({ playlistId: 'p1' });
  const arrived = new Promise((resolve) => f.app.once('request', resolve));
  let outgoing;
  const result = new Promise((resolve, reject) => {
    outgoing = http.request(f.origin + '/api/source', {
      method: 'POST',
      headers: {
        Origin: f.origin, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        'X-MobMentality-Client': '1', 'X-MobMentality-Session': data.sessionToken,
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, data: JSON.parse(Buffer.concat(chunks)) }));
    });
    outgoing.on('error', reject);
    outgoing.setTimeout(5000, () => outgoing.destroy(new Error('Fixture request timed out')));
    outgoing.flushHeaders();
  });
  await arrived;
  time = deadline + 1;
  outgoing.end(body);
  const response = await result;
  assert.equal(response.status, 401);
  assert.equal(response.data.error.code, 'SESSION_EXPIRED');
  assert.equal(reads, 1);
  assert.equal(disposed, 1);
});

test('catalog loading is explicit, bounded, and projects only safe metadata', async (t) => {
  const f = await loadedFixture(t);
  assert.equal(f.loaded.selectedPlaylist.id, 'p1');
  assert.deepEqual(f.loaded.catalog, {
    sourceId: 'p1', sourceTitle: 'Fictional source', sourceEntries: 3, trackCount: 3,
    duplicateCount: 0, missing: { artist: 0, title: 0, genre: 0, duration: 0 },
    artists: ['Aurora', 'Pulse'], genres: ['Chill', 'Dance', 'Rock'],
    choiceCounts: { artists: 2, genres: 3 }, choicesLimited: false, playbackEligibleCount: 3,
  });
  assert.equal(f.loaded.simulation.queue.length, 3);
  assert.deepEqual(f.loaded.simulation.history, []);
  assert.deepEqual(Object.keys(f.loaded.simulation.queue[0].track).sort(), ['artist', 'durationSeconds', 'genre', 'id', 'title']);
  assert.equal(f.state.requests.filter((r) => r.path.includes('/items/')).length, 1);
  assert.equal(f.state.requests.at(-2).path, `/api/playlists/p1/items/0:3?${metadataColumns}`);
  assert.ok(f.state.requests.every((r) => r.method === 'GET'));
  assert.deepEqual(f.state.playlists, playlists);
  assert.deepEqual(f.state.items, playlistItems);
  const serialized = JSON.stringify(f.loaded);
  for (const secret of [f.username, f.password, 'Private fixture metadata']) assert.ok(!serialized.includes(secret));
});

test('scenario changes, advances and resets use only memory and preserve explicit history', async (t) => {
  const f = await loadedFixture(t);
  const upstreamCount = f.state.requests.length;
  let response = await f.post('/api/simulation', scenario);
  assert.equal(response.status, 200);
  let { simulation } = await response.json();
  assert.equal(simulation.attendeeCount, 12);
  assert.equal(simulation.queue[0].track.id, 'track-2');
  assert.equal(simulation.queue[0].matchedAttendees, 10);
  assert.match(simulation.queue[0].reason, /Democracy/);
  assert.deepEqual(simulation.history, []);
  response = await f.post('/api/simulation/next');
  simulation = (await response.json()).simulation;
  assert.deepEqual(simulation.history.map((track) => track.id), ['track-2']);
  const changed = { ...scenario, groups: [scenario.groups[1]], settings: { ...scenario.settings, policy: 'diplomacy' } };
  simulation = (await (await f.post('/api/simulation', changed)).json()).simulation;
  assert.equal(simulation.attendeeCount, 2);
  assert.equal(simulation.queue[0].track.id, 'track-1');
  assert.deepEqual(simulation.history.map((track) => track.id), ['track-2']);
  simulation = (await (await f.post('/api/simulation/reset')).json()).simulation;
  assert.deepEqual(simulation.history, []);
  assert.deepEqual(simulation.scenario, changed);
  assert.equal(f.state.requests.length, upstreamCount);
});

test('simulation validation is bounded, preserves applied state, and has a separate body limit', async (t) => {
  const f = await loadedFixture(t);
  await f.post('/api/simulation', scenario);
  await f.post('/api/simulation/next');
  for (const body of [
    { ...scenario, groups: [{ ...scenario.groups[0], count: -1 }] },
    { ...scenario, settings: { policy: 'unknown' } },
    { ...scenario, host: null },
  ]) {
    const response = await f.post('/api/simulation', body);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'INVALID_SCENARIO');
  }
  const current = (await (await f.post('/api/simulation/reset')).json()).simulation;
  assert.deepEqual(current.scenario, scenario);
  const large = { ...scenario, host: { artists: Array.from({ length: 12 }, (_, i) => `${i}-${'x'.repeat(800)}`), genres: [] } };
  assert.ok(Buffer.byteLength(JSON.stringify(large)) > 8192);
  assert.equal((await f.post('/api/simulation', large)).status, 200);
  const oversized = await f.post('/api/simulation', { padding: 'x'.repeat(65536) });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error.code, 'INVALID_REQUEST');
});

test('catalog and simulation require a source and an explicitly loaded snapshot', async (t) => {
  const f = await fixture(t);
  const { data } = await f.connect();
  const post = (path) => f.request(path, { method: 'POST', token: data.sessionToken, body: {} });
  assert.equal((await (await post('/api/catalog')).json()).error.code, 'SOURCE_REQUIRED');
  const count = f.state.requests.length;
  for (const path of ['/api/simulation', '/api/simulation/next', '/api/simulation/reset']) {
    assert.equal((await (await post(path)).json()).error.code, 'CATALOG_REQUIRED');
  }
  assert.equal(f.state.requests.length, count);
});

test('an unchanged refresh retains the simulation; changed count, duration or removal invalidates it', async (t) => {
  for (const change of ['count', 'duration', 'empty', 'removed']) {
    await t.test(change, async (t) => {
      const f = await loadedFixture(t);
      await f.post('/api/simulation', scenario);
      await f.post('/api/simulation/next');
      let result = await (await f.request('/api/playlists', { token: f.token })).json();
      assert.equal(result.catalogInvalidated, false);
      result = await (await f.post('/api/source', { playlistId: 'p1' })).json();
      assert.equal(result.catalogInvalidated, false);
      if (change === 'count') f.state.playlists[0].itemCount += 1;
      if (change === 'duration') f.state.playlists[0].totalTime += 1;
      if (change === 'empty') f.state.playlists[0].itemCount = 0;
      if (change === 'removed') f.state.playlists.shift();
      result = await (await f.request('/api/playlists', { token: f.token })).json();
      assert.equal(result.catalogInvalidated, true);
      assert.equal(result.selectionCleared, ['empty', 'removed'].includes(change));
      assert.equal((await (await f.post('/api/simulation/next')).json()).error.code, 'CATALOG_REQUIRED');
    });
  }
});

test('changing sources or explicitly reloading resets catalog, scenario and history', async (t) => {
  const f = await loadedFixture(t);
  await f.post('/api/simulation', scenario);
  await f.post('/api/simulation/next');
  const reloaded = await (await f.post('/api/catalog')).json();
  assert.deepEqual(reloaded.simulation.scenario.groups, []);
  assert.deepEqual(reloaded.simulation.history, []);
  const changed = await (await f.post('/api/source', { playlistId: 'p2' })).json();
  assert.equal(changed.catalogInvalidated, true);
  assert.equal((await (await f.post('/api/simulation/next')).json()).error.code, 'CATALOG_REQUIRED');
  const other = await (await f.post('/api/catalog')).json();
  assert.equal(other.catalog.trackCount, 1);
  assert.equal(other.simulation.queue[0].track.artist, 'Other artist');
});

test('failed catalog reloads never leave a usable stale simulation', async (t) => {
  const f = await loadedFixture(t);
  f.state.itemStatus = 500;
  const response = await f.post('/api/catalog');
  assert.equal(response.status, 502);
  const error = await response.json();
  assert.equal(error.error.code, 'BEEFWEB_ERROR');
  assert.ok(!JSON.stringify(error).includes('Private item failure'));
  assert.equal((await (await f.post('/api/simulation/next')).json()).error.code, 'CATALOG_REQUIRED');
  f.state.itemStatus = 200;
  f.state.items.p1.pop();
  assert.equal((await (await f.post('/api/catalog')).json()).error.code, 'SOURCE_CHANGED');
  assert.equal((await (await f.post('/api/simulation')).json()).error.code, 'CATALOG_REQUIRED');
});

test('catalog and scenario state stay isolated between tabs and expire with the session', async (t) => {
  let time = 100;
  const f = await loadedFixture(t, { now: () => time });
  const other = await f.connect();
  const count = f.state.requests.length;
  const second = await f.request('/api/simulation', { method: 'POST', token: other.data.sessionToken, body: scenario });
  assert.equal((await second.json()).error.code, 'CATALOG_REQUIRED');
  time += 30 * 60 * 1000;
  assert.equal((await (await f.post('/api/simulation/next')).json()).error.code, 'SESSION_EXPIRED');
  assert.equal(f.state.requests.length, count);
});

test('authentication rejection during metadata reads clears the entire session', async (t) => {
  const f = await loadedFixture(t);
  f.state.itemStatus = 401;
  assert.equal((await (await f.post('/api/catalog')).json()).error.code, 'BEEFWEB_AUTHENTICATION_FAILED');
  const count = f.state.requests.length;
  assert.equal((await (await f.post('/api/simulation/next')).json()).error.code, 'SESSION_EXPIRED');
  assert.equal(f.state.requests.length, count);
});

test('new routes retain Origin, custom-header, session and method boundaries', async (t) => {
  const f = await loadedFixture(t);
  const count = f.state.requests.length;
  for (const path of ['/api/catalog', '/api/simulation', '/api/simulation/next', '/api/simulation/reset']) {
    for (const extra of [{ includeOrigin: false }, { includeClient: false }, { headers: { Origin: 'null' } }]) {
      assert.equal((await f.request(path, { method: 'POST', token: f.token, body: {}, ...extra })).status, 403);
    }
    assert.equal((await f.request(path, { method: 'POST', body: {} })).status, 401);
    assert.equal((await f.request(path, { token: f.token })).status, 404);
  }
  assert.equal(f.state.requests.length, count);
});

test('a pending catalog cannot resurrect a disconnected session or admit competing simulation requests', async (t) => {
  let start;
  let release;
  let disposed = 0;
  const started = new Promise((resolve) => { start = resolve; });
  const pending = new Promise((resolve) => { release = resolve; });
  const f = await fixture(t, { createClient: async () => ({
    address: 'http://127.0.0.1',
    getPlayer: async () => player,
    getPlaylists: async () => playlists,
    getPlaylistItems: async () => {
      start();
      await pending;
      return { offset: 0, totalCount: 3, items: playlistItems.p1.map(({ columns }) => ({
        artist: columns[0], title: columns[1], genre: columns[2], durationSeconds: Number(columns[3]),
      })) };
    },
    dispose: () => { disposed += 1; },
  }) });
  const { data } = await f.connect();
  const post = (path, body = {}) => f.request(path, { method: 'POST', token: data.sessionToken, body });
  await post('/api/source', { playlistId: 'p1' });
  const loading = post('/api/catalog');
  await started;
  assert.equal((await post('/api/simulation', scenario)).status, 409);
  await post('/api/disconnect');
  release();
  assert.equal((await (await loading).json()).error.code, 'SESSION_EXPIRED');
  assert.equal((await (await post('/api/simulation/next')).json()).error.code, 'SESSION_EXPIRED');
  assert.equal(disposed, 1);
});

test('simulated history is bounded to the latest 50 selections with no upstream reads', async (t) => {
  const f = await loadedFixture(t);
  const count = f.state.requests.length;
  let simulation;
  for (let i = 0; i < 52; i += 1) {
    simulation = (await (await f.post('/api/simulation/next')).json()).simulation;
  }
  assert.equal(simulation.history.length, 50);
  assert.equal(new Set(simulation.queue.map((item) => item.track.id)).size, 3);
  assert.equal(f.state.requests.length, count);
});

test('large catalogs progress by explicit pages and cancellation drops completed or partial results', async (t) => {
  const f = await loadedFixture(t);
  f.state.items.p1 = Array.from({ length: 205 }, (_, index) => ({ columns: ['Artist', `Song ${index}`, 'Rock', '180', `C:\\Fictional\\${index}.flac`] }));
  f.state.playlists[0].itemCount = 205;
  await f.request('/api/playlists', { token: f.token });
  let data = await (await f.post('/api/catalog')).json();
  assert.deepEqual(data.loading, { id: data.loading.id, loadedEntries: 100, totalEntries: 205, maxEntries: 100000 });
  assert.equal(data.catalog, undefined);
  const loadId = data.loading.id;
  assert.equal((await (await f.post('/api/simulation')).json()).error.code, 'CATALOG_REQUIRED');
  data = await (await f.post('/api/catalog/step', { loadId })).json();
  assert.equal(data.loading.loadedEntries, 200);
  await f.post('/api/catalog/cancel', { loadId });
  assert.equal((await (await f.post('/api/catalog/step', { loadId })).json()).error.code, 'CATALOG_CANCELLED');
  data = await (await f.post('/api/catalog')).json();
  const newId = data.loading.id;
  while (data.loading) data = await (await f.post('/api/catalog/step', { loadId: newId })).json();
  assert.equal(data.catalog.trackCount, 205);
  assert.equal(data.loadId, newId);
  await f.post('/api/catalog/cancel', { loadId: newId });
  assert.equal((await (await f.post('/api/simulation')).json()).error.code, 'CATALOG_REQUIRED');
});

test('explicit preparation/start affects only new output and requires confirmation', async (t) => {
  const f = await loadedFixture(t);
  await f.post('/api/simulation', scenario);
  const simulation = structuredClone(f.loaded.simulation);
  let response = await f.post('/api/playback/prepare');
  assert.equal(response.status, 200);
  const { playback } = await response.json();
  assert.equal(playback.status, 'prepared');
  assert.equal(playback.tracks[0].id, 'track-2');
  assert.equal(f.state.playback.playbackState, 'stopped');
  assert.deepEqual(f.state.playlists.slice(0, 3), playlists);
  assert.deepEqual(f.state.items.p1, playlistItems.p1);
  assert.equal(f.state.playlists.at(-1).isCurrent, false);
  const serialized = JSON.stringify(playback);
  for (const secret of ['pathHash', 'fingerprint', 'sourceIndex', 'C:\\Fictional', f.password, f.username]) assert.ok(!serialized.includes(secret));
  response = await f.post('/api/playback/start');
  assert.equal(response.status, 400);
  response = await f.post('/api/playback/start', { confirm: true });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).playback.status, 'started');
  assert.equal(f.state.requests.filter((r) => r.method === 'POST' && r.path.startsWith('/api/player/play/')).length, 1);
  assert.equal((await f.post('/api/playback/start', { confirm: true })).status, 409);
  assert.equal((await (await f.request('/api/playback', { token: f.token })).json()).playback.status, 'started');
  const count = f.state.requests.length;
  assert.equal((await (await f.post('/api/playback/release')).json()).playback.status, 'released');
  assert.equal(f.state.requests.length, count);
  assert.equal(f.state.playback.playbackState, 'playing');
  assert.deepEqual(simulation.history, []);
});

test('one session owns playback and applying a scenario revokes prepared Start without deleting output', async (t) => {
  const f = await loadedFixture(t);
  assert.equal((await f.post('/api/playback/prepare')).status, 200);
  const other = await f.connect();
  const secondPost = (path, body = {}) => f.request(path, { method: 'POST', token: other.data.sessionToken, body });
  await secondPost('/api/source', { playlistId: 'p1' });
  await secondPost('/api/catalog');
  assert.equal((await (await secondPost('/api/playback/prepare')).json()).error.code, 'PLAYBACK_OWNED');
  assert.equal((await f.post('/api/simulation', { groups: null })).status, 400);
  assert.equal((await (await f.request('/api/playback', { token: f.token })).json()).playback.status, 'prepared');
  await f.post('/api/simulation', scenario);
  assert.equal((await f.post('/api/playback/start', { confirm: true })).status, 409);
  assert.equal(f.state.items['out-1'].length, 3);
  assert.equal((await secondPost('/api/playback/prepare')).status, 200);
  await secondPost('/api/disconnect');
  assert.equal((await f.post('/api/playback/prepare')).status, 200);
});

test('release holds the service lease until an in-flight write settles and prevents later writes', async (t) => {
  const f = await loadedFixture(t);
  let release;
  let signal;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { signal = resolve; });
  f.state.beforeCopy = async () => { signal(); await gate; };
  const preparing = f.post('/api/playback/prepare');
  await started;
  const released = await (await f.post('/api/playback/release')).json();
  assert.equal(released.playback.status, 'released');
  const other = await f.connect();
  const post = (path, body = {}) => f.request(path, { method: 'POST', token: other.data.sessionToken, body });
  await post('/api/source', { playlistId: 'p1' });
  await post('/api/catalog');
  assert.equal((await (await post('/api/playback/prepare')).json()).error.code, 'PLAYBACK_OWNED');
  release();
  assert.equal((await (await preparing).json()).error.code, 'PLAYBACK_CANCELLED');
  assert.equal(f.state.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/items/copy')).length, 1);
  assert.equal(f.state.items['out-1'].length, 1);
  f.state.beforeCopy = null;
  assert.equal((await post('/api/playback/prepare')).status, 200);
});

test('cancel during a final catalog read cannot publish a completed snapshot', async (t) => {
  const f = await loadedFixture(t);
  f.state.items.p1 = Array.from({ length: 101 }, (_, i) => ({ columns: ['Artist', `Song ${i}`, 'Rock', '180', `C:\\Fictional\\${i}.flac`] }));
  f.state.playlists[0].itemCount = 101;
  await f.request('/api/playlists', { token: f.token });
  const { loading } = await (await f.post('/api/catalog')).json();
  let release;
  let signal;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { signal = resolve; });
  f.state.beforeItems = async (_id, offset) => { if (offset === 100) { signal(); await gate; } };
  const step = f.post('/api/catalog/step', { loadId: loading.id });
  await started;
  assert.equal((await f.post('/api/catalog/cancel', { loadId: loading.id })).status, 200);
  release();
  assert.equal((await (await step).json()).error.code, 'CATALOG_CANCELLED');
  assert.equal((await (await f.post('/api/simulation')).json()).error.code, 'CATALOG_REQUIRED');
});

test('idle expiry revokes prepared playback without sending a Start command', async (t) => {
  let time = 100;
  const f = await loadedFixture(t, { now: () => time });
  await f.post('/api/playback/prepare');
  time += 30 * 60 * 1000;
  const count = f.state.requests.length;
  assert.equal((await (await f.post('/api/playback/start', { confirm: true })).json()).error.code, 'SESSION_EXPIRED');
  assert.equal(f.state.requests.length, count);
  assert.equal(f.state.items['out-1'].length, 3);
});

async function liveFixture(t, options = {}) {
  let pending;
  const scheduleLive = (fn) => {
    assert.ok(!pending, 'only one outstanding check');
    pending = fn;
    return () => { if (pending === fn) pending = null; };
  };
  const f = await loadedFixture(t, { ...options, scheduleLive });
  return {
    ...f,
    start: () => f.post('/api/live/start', { confirm: true }),
    status: async () => (await (await f.request('/api/live', { token: f.token })).json()).live,
    scheduled: () => Boolean(pending),
    tick() {
      const check = pending;
      pending = null;
      assert.ok(check, 'expected a scheduled check');
      return check();
    },
    writes: () => f.state.requests.filter((r) => r.method === 'POST').map((r) => r.path),
  };
}

test('Live starts with no guests, buffers one track and uses applied attendance only for the next open slot', async (t) => {
  const f = await liveFixture(t);
  const before = f.state.requests.length;
  assert.equal((await f.status()).status, 'none');
  for (const confirm of [undefined, false, 'true']) assert.equal((await f.post('/api/live/start', { confirm })).status, 400);
  assert.equal(f.state.requests.length, before);
  const { live } = await (await f.start()).json();
  assert.equal(live.status, 'running');
  assert.deepEqual([live.current.id, live.next.id, live.playedCount], ['track-0', 'track-1', 1]);
  const copy = '/api/playlists/p1/out-1/items/copy';
  const initial = ['/api/playlists/add', copy, copy, '/api/player/play/out-1/0'];
  assert.deepEqual(f.writes(), initial);
  assert.deepEqual(f.state.items['out-1'], playlistItems.p1.slice(0, 2));
  const count = f.state.requests.length;
  const { guests } = await (await f.request('/api/simulation/guests', { token: f.token })).json();
  const guest = guests.find((g) => g.genres.includes('Chill'));
  const apply = async (groups) => (await (await f.post('/api/simulation', { groups, settings: { variety: 0 } })).json()).simulation;
  assert.deepEqual((await apply([guest])).history, []);
  assert.deepEqual(await f.status(), live);
  assert.equal(f.state.requests.length, count, 'attendance and snapshot are memory-only');
  await f.tick();
  assert.deepEqual(f.writes(), initial, 'no extra buffering while the same song plays');
  f.state.playback.activeItem.index = 1;
  await f.tick();
  const after = await f.status();
  assert.deepEqual([after.current.id, after.next.id, after.playedCount], ['track-1', 'track-0', 2]);
  assert.deepEqual(f.writes(), [...initial, copy]);
  assert.deepEqual((await apply([])).history, []);
  assert.equal((await (await f.post('/api/simulation/next')).json()).simulation.history.length, 1);
  assert.deepEqual((await (await f.post('/api/simulation/reset')).json()).simulation.history, []);
  assert.deepEqual(await f.status(), after, 'simulated steps never change observed playback');
  f.state.playback.activeItem.index = 2;
  await f.tick();
  assert.equal((await f.status()).next.id, 'track-2');
  assert.deepEqual(f.writes(), [...initial, copy, copy]);
  assert.deepEqual(f.state.items.p1, playlistItems.p1);
  assert.doesNotMatch(JSON.stringify([live, after]), /path|fingerprint|sourceIndex|references|\.flac|[a-f0-9]{64}/iu);
  const requests = f.state.requests.length;
  assert.equal((await (await f.post('/api/live/release')).json()).live.status, 'released');
  assert.ok(!f.scheduled());
  assert.equal(f.state.requests.length, requests);
  assert.equal(f.state.playback.playbackState, 'playing');
  assert.equal(f.state.items['out-1'].length, 4);
});

test('Live waits for Beefweb to locate the first playing item, then refills beyond the initial two', async (t) => {
  const f = await liveFixture(t);
  const locating = { activeItem: { playlistId: '', playlistIndex: -1, index: -1 } };
  f.state.transition = [locating];
  const response = await f.start();
  const { live, error } = await response.json();
  assert.equal(response.status, 200, error?.message);
  assert.equal(live.playedCount, 1);
  assert.equal(live.status, 'running');
  assert.equal(f.state.items['out-1'].length, 2);
  f.state.transition = [locating];
  f.state.playback.activeItem.index = 1;
  await f.tick();
  assert.equal((await f.status()).playedCount, 2);
  assert.equal(f.state.items['out-1'].length, 3);
  assert.equal(f.writes().filter((path) => path.startsWith('/api/player/play/')).length, 1);
  assert.ok(f.scheduled());
});

test('unresolved or invalid playback locations stop Live with a specific snapshot and no repeat Play', async (t) => {
  for (const locating of [false, true]) {
    const f = await liveFixture(t);
    const activeItem = locating ? { playlistId: '', playlistIndex: -1, index: -1 } : { playlistId: 'private', index: -1 };
    f.state.transition = Array(6).fill({ activeItem });
    const response = await f.start();
    const { live, error } = await response.json();
    assert.equal(error.code, locating ? 'PLAYBACK_NO_LOCATION' : 'BEEFWEB_INVALID_RESPONSE');
    assert.deepEqual(await f.status(), live);
    assert.equal(live.status, 'uncertain');
    assert.match(live.message, locating ? /cannot identify/ : /Reading playback state/);
    assert.doesNotMatch(live.message, /private/);
    assert.equal(f.state.transition.length, locating ? 1 : 5);
    assert.equal(f.writes().length, 4);
    assert.equal(live.playedCount, 0);
    assert.ok(!f.scheduled());
  }
});

test('Live and fixed playback share one lease through an in-flight release, including across sessions', async (t) => {
  const f = await liveFixture(t);
  const token = (await f.connect()).data.sessionToken;
  const other = (path, body = {}) => f.request(path, { method: 'POST', token, body });
  const code = async (pending) => (await (await pending).json()).error.code;
  const otherStart = () => other('/api/live/start', { confirm: true });
  assert.equal(await code(otherStart()), 'CATALOG_REQUIRED');
  await other('/api/source', { playlistId: 'p1' });
  await other('/api/catalog');
  assert.equal((await f.post('/api/playback/prepare')).status, 200);
  assert.equal(await code(f.start()), 'PLAYBACK_RELEASE_REQUIRED');
  assert.equal(await code(otherStart()), 'PLAYBACK_OWNED');
  await f.post('/api/playback/release');
  assert.equal((await f.start()).status, 200);
  await f.post('/api/playback/release'); // A stale fixed release cannot revoke Live.
  assert.equal(await code(f.start()), 'PLAYBACK_RELEASE_REQUIRED');
  assert.equal(await code(f.post('/api/playback/prepare')), 'PLAYBACK_RELEASE_REQUIRED');
  assert.equal((await f.post('/api/playback/start', { confirm: true })).status, 409);
  assert.equal(await code(other('/api/playback/prepare')), 'PLAYBACK_OWNED');
  const gate = Promise.withResolvers();
  const copying = Promise.withResolvers();
  f.state.beforeCopy = () => { copying.resolve(); return gate.promise; };
  f.state.playback.activeItem.index = 1;
  const inFlight = f.tick();
  await copying.promise;
  const count = f.state.requests.length;
  try {
    assert.equal((await (await f.post('/api/live/release')).json()).live.status, 'released');
    assert.equal(await code(otherStart()), 'PLAYBACK_OWNED');
    assert.equal(await code(f.start()), 'PLAYBACK_RELEASE_REQUIRED');
  } finally {
    gate.resolve();
    await inFlight;
  }
  assert.equal(f.state.requests.length, count, 'no later commands after an already-sent copy');
  assert.equal(f.state.items['out-2'].length, 3);
  assert.ok(!f.scheduled());
  assert.equal((await other('/api/playback/prepare')).status, 200);
});

test('Live stops scheduling checks on manual intervention, source invalidation, disconnect and rejected credentials', async (t) => {
  for (const reason of ['pause', 'source', 'disconnect', 'auth']) {
    const f = await liveFixture(t);
    assert.equal((await f.start()).status, 200);
    const writes = f.writes();
    if (reason === 'pause') {
      f.state.playback.playbackState = 'paused';
      await f.tick();
      assert.equal((await f.status()).status, 'yielded');
    } else if (reason === 'source') {
      f.state.playlists[0].itemCount += 1;
      await f.request('/api/playlists', { token: f.token });
      assert.equal((await f.status()).status, 'released');
    } else {
      if (reason === 'auth') { f.state.status = 401; await f.tick(); }
      else await f.post('/api/disconnect');
      assert.equal((await f.request('/api/live', { token: f.token })).status, 401);
    }
    assert.ok(!f.scheduled(), reason);
    assert.deepEqual(f.writes(), writes);
  }
});

test('only a browser status read renews idle expiry, not the service monitor', async (t) => {
  let time = 0;
  const f = await liveFixture(t, { now: () => time });
  const minute = 60_000;
  await f.start();
  time += 20 * minute;
  assert.equal((await f.status()).status, 'running');
  time += 20 * minute;
  await f.tick();
  assert.ok(f.scheduled());
  const count = f.state.requests.length;
  time += 10 * minute;
  await f.tick();
  assert.ok(!f.scheduled());
  assert.equal((await f.request('/api/live', { token: f.token })).status, 401);
  assert.equal(f.state.requests.length, count);
});

test('a lost refill acknowledgement blocks both modes without rescheduling or retrying', async (t) => {
  const f = await liveFixture(t);
  await f.start();
  f.state.playback.activeItem.index = 1;
  f.state.loseWriteResponse = true;
  await f.tick();
  assert.equal((await f.status()).status, 'uncertain');
  assert.ok(!f.scheduled());
  assert.equal(f.state.items['out-1'].length, 3);
  assert.equal((await f.start()).status, 409);
  assert.equal((await f.post('/api/playback/prepare')).status, 409);
  assert.equal(f.writes().length, 5);
  await f.post('/api/live/release');
  assert.equal((await f.status()).status, 'released');
});

test('new playback and catalog routes keep the existing request-security boundaries', async (t) => {
  const f = await loadedFixture(t);
  const count = f.state.requests.length;
  for (const path of ['/api/playback/prepare', '/api/playback/start', '/api/playback/release', '/api/catalog/step', '/api/catalog/cancel',
    '/api/live/start', '/api/live/release']) {
    for (const extra of [{ includeOrigin: false }, { includeClient: false }, { headers: { Origin: 'null' } }]) {
      assert.equal((await f.request(path, { method: 'POST', token: f.token, body: {}, ...extra })).status, 403);
    }
  }
  assert.equal((await f.request('/api/playback', { token: f.token, includeClient: false })).status, 403);
  assert.equal((await f.request('/api/playback')).status, 401);
  assert.equal((await f.request('/api/live', { token: f.token, includeClient: false })).status, 403);
  assert.equal((await f.request('/api/live')).status, 401);
  assert.equal((await f.request('/api/live/start', { method: 'POST', body: { confirm: true } })).status, 401);
  assert.equal((await f.request('/api/live/release', { method: 'POST', body: {} })).status, 401);
  assert.equal((await f.request('/api/live/start', { token: f.token })).status, 404);
  assert.equal(f.state.requests.length, count);
});
