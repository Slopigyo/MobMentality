import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { BeefwebError, createBeefwebClient } from '../src/beefweb.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const PLAYER = { name: 'foobar2000', version: '1.6.18', pluginVersion: '0.10' };
const PLAYLIST = {
  id: 'fictional-playlist-1',
  index: 0,
  title: 'Fictional source playlist',
  itemCount: 3,
  totalTime: 123.5,
  isCurrent: true,
};
const OUTPUT_TITLE = 'MobMentality - 0123456789abcdef';

function playbackPlayer(overrides = {}) {
  return {
    info: PLAYER,
    playbackState: 'stopped',
    activeItem: { playlistId: '', playlistIndex: -1, index: -1 },
    options: [
      { id: 'playbackOrder', type: 'enum', value: 0, enumNames: ['Default', 'Repeat (playlist)', 'Shuffle (tracks)'] },
      { id: 'stopAfterCurrentTrack', type: 'bool', value: false },
    ],
    permissions: { changePlaylists: true },
    ...overrides,
  };
}

function fictionalCredentials() {
  return {
    username: `fictional-user-${randomBytes(12).toString('hex')}`,
    password: ` fictional-password-${randomBytes(24).toString('hex')}:! `,
  };
}

function expectError(code, status, forbidden = []) {
  return (error) => {
    assert.ok(error instanceof BeefwebError, 'Expected a sanitized BeefwebError');
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    assert.equal(error.name, 'BeefwebError');
    assert.equal(error.cause, undefined);
    const rendered = `${inspect(error)}\n${JSON.stringify(error)}`;
    for (const value of forbidden) {
      assert.ok(!rendered.includes(value), 'Errors must not disclose supplied or upstream data');
    }
    return true;
  };
}

async function fakeServer(t, handler) {
  const server = http.createServer(handler);
  server.on('clientError', (_error, socket) => socket.destroy());
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  t.after(async () => {
    const stopped = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await stopped;
  });
  return { server, address: `http://127.0.0.1:${server.address().port}` };
}

async function clientFor(t, address, overrides = {}) {
  const client = await createBeefwebClient({ address, ...fictionalCredentials(), ...overrides });
  t.after(() => client.dispose());
  return client;
}

function json(response, value) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

function stubRequest(onEnd = () => {}) {
  const request = new EventEmitter();
  request.destroyed = false;
  request.end = () => onEnd(request);
  request.destroy = () => {
    request.destroyed = true;
    return request;
  };
  return request;
}

test('identity and playlist GETs retain Basic auth and metadata-only projections', { timeout: 5000 }, async (t) => {
  const credentials = fictionalCredentials();
  const authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
  const hidden = `fictional-hidden-${randomBytes(12).toString('hex')}`;
  const seen = [];
  let authenticated = true;
  let requestBytes = 0;
  const { address } = await fakeServer(t, (request, response) => {
    authenticated &&= request.headers.authorization === authorization;
    request.on('data', (chunk) => { requestBytes += chunk.length; });
    seen.push({ method: request.method, path: request.url });
    if (request.url === '/api/player') {
      json(response, { player: { info: { ...PLAYER, title: hidden }, activeItem: { path: hidden } }, extra: hidden });
    } else {
      json(response, { playlists: [{ ...PLAYLIST, path: hidden }], extra: hidden });
    }
  });
  const client = await clientFor(t, `${address}/api/`, credentials);
  assert.equal(client.address, address);
  assert.deepEqual(Object.keys(client).sort(), [
    'address', 'copyPlaylistItem', 'createOutputPlaylist', 'dispose', 'getPlayQueue',
    'getPlaybackState', 'getPlayer', 'getPlaylistItems', 'getPlaylists', 'startPlaylist',
  ].sort());
  assert.deepEqual(await client.getPlayer('/api/player/stop'), PLAYER);
  assert.deepEqual(await client.getPlaylists('/api/playlists/remove/1'), [{
    id: PLAYLIST.id, title: PLAYLIST.title, itemCount: 3, totalTime: 123.5,
  }]);
  assert.deepEqual(seen, [
    { method: 'GET', path: '/api/player' },
    { method: 'GET', path: '/api/playlists' },
  ]);
  assert.ok(authenticated, 'Both requests must use exactly the fictional Basic credentials');
  assert.equal(requestBytes, 0);
  const publicClient = `${JSON.stringify(client)}\n${inspect(client)}`;
  for (const value of [credentials.username, credentials.password, authorization, hidden]) {
    assert.ok(!publicClient.includes(value), 'Client inspection must not expose credentials or upstream metadata');
  }
});

test('normalizes permitted root/API addresses without contacting numeric hosts', async (t) => {
  let lookups = 0;
  t.mock.method(dns, 'lookup', () => { lookups += 1; });
  const roots = [
    'http://127.0.0.1:8880', 'http://127.255.255.254', 'http://10.0.0.1',
    'http://172.16.0.1', 'https://172.31.255.254', 'http://192.168.1.2',
    'http://[::1]:8880', 'http://[fc00::1]', 'https://[fdff:ffff::1]',
  ];
  for (const root of roots) {
    for (const suffix of ['', '/', '/api', '/api/']) {
      const client = await clientFor(t, `${root}${suffix}`);
      assert.equal(client.address, root);
    }
  }
  const canonical = await clientFor(t, 'HTTP://127.0.0.1:80/api/');
  assert.equal(canonical.address, 'http://127.0.0.1');
  assert.equal(lookups, 0);
});

test('rejects disallowed addresses and URL normalization tricks without DNS or HTTP', async (t) => {
  let lookups = 0;
  let requests = 0;
  t.mock.method(dns, 'lookup', () => { lookups += 1; });
  t.mock.method(http, 'request', () => { requests += 1; });
  const addresses = [
    undefined, null, {}, 12, '', '127.0.0.1:8880', '//127.0.0.1',
    'ftp://127.0.0.1', 'file:///api', 'http:127.0.0.1', 'http:///127.0.0.1',
    ' http://127.0.0.1', 'http://127.0.0.1 ', 'http://127.0.0.1\n',
    'http://fictional-user:fictional-password@127.0.0.1', 'http://@127.0.0.1',
    'http://127.0.0.1?', 'http://127.0.0.1#', 'http://127.0.0.1/api?x=1',
    'http://127.0.0.1/api#x', 'http://127.0.0.1/other', 'http://127.0.0.1/api/player',
    'http://127.0.0.1/API', 'http://127.0.0.1/Api/',
    'http://127.0.0.1/other/../api', 'http://127.0.0.1/%61pi',
    'http://127.0.0.1/./api', 'http://127.0.0.1/api//', 'http://127.0.0.1\\api',
    'http://%6cocalhost', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
    'http://999.1.1.1', 'http://-fictional.lan', 'http://fictional..lan',
    `http://${'a'.repeat(64)}.lan`, `http://${'a'.repeat(2049)}`,
    'http://8.8.8.8', 'http://0.0.0.0', 'http://169.254.169.254',
    'http://224.0.0.1', 'http://255.255.255.255', 'http://100.64.0.1',
    'http://172.15.255.255', 'http://172.32.0.1', 'http://192.169.0.1',
    'http://192.0.0.1', 'http://0x08080808', 'http://134744072',
    'http://[::]', 'http://[fe80::1]', 'http://[fe80::1%25eth0]',
    'http://[ff02::1]', 'http://[2001:db8::1]', 'http://[fec0::1]',
    'http://[::ffff:127.0.0.1]', 'http://[::ffff:7f00:1]',
    'http://[::127.0.0.1]', 'http://[64:ff9b::a00:1]',
  ];
  for (const address of addresses) {
    await assert.rejects(
      createBeefwebClient({ address, ...fictionalCredentials() }),
      expectError('INVALID_ADDRESS', 400, typeof address === 'string' && address ? [address] : []),
    );
  }
  for (const options of [undefined, null, [], 'not an options object']) {
    await assert.rejects(createBeefwebClient(options), expectError('INVALID_ADDRESS', 400));
  }
  assert.equal(lookups, 0);
  assert.equal(requests, 0);
});

test('resolves LAN names once, pins requests, preserves Host and prefers IPv4 for localhost', { timeout: 5000 }, async (t) => {
  const hosts = [];
  const { server } = await fakeServer(t, (request, response) => {
    hosts.push(request.headers.host);
    if (request.method === 'POST') {
      response.writeHead(204);
      response.end();
    } else {
      json(response, request.url === '/api/player' ? { player: { info: PLAYER } } : { playlists: [] });
    }
  });
  let lookups = 0;
  const resolvedNames = new Set();
  t.mock.method(dns, 'lookup', (hostname, options, callback) => {
    lookups += 1;
    assert.deepEqual(options, { all: true, verbatim: true });
    if (resolvedNames.has(hostname)) {
      // Fail locally rather than letting a broken implementation make an external connection.
      callback(new Error('Fictional DNS rebinding attempt'));
      return;
    }
    resolvedNames.add(hostname);
    callback(null, [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]);
  });
  for (const hostname of ['LOCALHOST', 'fictional-beefweb.lan', 'fictional-player', 'fictional-player.lan.']) {
    const client = await clientFor(t, `http://${hostname}:${server.address().port}/api`);
    assert.deepEqual(await client.getPlayer(), PLAYER);
    assert.deepEqual(await client.getPlaylists(), []);
    assert.equal(await client.startPlaylist(PLAYLIST.id), undefined);
    assert.equal(client.address, `http://${hostname.toLowerCase()}:${server.address().port}`);
  }
  assert.equal(lookups, 4);
  assert.equal(hosts.length, 12);
  assert.ok(hosts.every((host) => !host.startsWith('127.0.0.1')), 'Host must remain the original hostname');
});

test('rejects hostname resolution if any result is unsafe, malformed or absent', async (t) => {
  const invalidResults = [
    [], null, {}, [null], [{ address: '127.0.0.1', family: 6 }],
    [{ address: 'not-an-IP', family: 4 }], [{ address: '8.8.8.8', family: 4 }],
    [{ address: '127.0.0.1', family: 4 }, { address: '8.8.8.8', family: 4 }],
    [{ address: '127.0.0.1', family: 4 }, { address: 'fe80::1', family: 6 }],
    [{ address: '::ffff:127.0.0.1', family: 6 }],
    [{ address: 'fd00::1%eth0', family: 6 }],
  ];
  let result;
  t.mock.method(dns, 'lookup', (_hostname, _options, callback) => callback(null, result));
  for (result of invalidResults) {
    await assert.rejects(
      createBeefwebClient({ address: 'http://fictional-beefweb.lan', ...fictionalCredentials() }),
      expectError('INVALID_ADDRESS', 400, ['fictional-beefweb.lan']),
    );
  }
});

test('DNS failures and deadlines are sanitized; late resolution makes no request', { timeout: 5000 }, async (t) => {
  const hidden = 'fictional-sensitive-DNS-detail';
  const lookup = t.mock.method(dns, 'lookup', (_hostname, _options, callback) => callback(new Error(hidden)));
  await assert.rejects(
    createBeefwebClient({ address: 'http://fictional-beefweb.lan', ...fictionalCredentials() }),
    expectError('BEEFWEB_UNREACHABLE', 502, [hidden, 'fictional-beefweb.lan']),
  );
  let lateCallback;
  let requests = 0;
  lookup.mock.mockImplementation((_hostname, _options, callback) => { lateCallback = callback; });
  t.mock.method(http, 'request', () => { requests += 1; });
  await assert.rejects(
    createBeefwebClient({ address: 'http://fictional-beefweb.lan', ...fictionalCredentials(), timeoutMs: 30 }),
    expectError('BEEFWEB_TIMEOUT', 504),
  );
  lateCallback(null, [{ address: '127.0.0.1', family: 4 }]);
  assert.equal(requests, 0);
});

test('validates credential types, length, colon and username controls before DNS', async (t) => {
  let lookups = 0;
  t.mock.method(dns, 'lookup', () => { lookups += 1; });
  const valid = fictionalCredentials();
  const invalid = [
    ...[undefined, null, 3, '', 'u'.repeat(257), 'fictional:user', 'fictional\nuser',
      'fictional\ruser', 'fictional\tuser', 'fictional\0user', 'fictional\u007fuser',
      'fictional\u0085user'].map((username) => ({ ...valid, username })),
    ...[undefined, null, 3, '', 'p'.repeat(1025)].map((password) => ({ ...valid, password })),
  ];
  for (const credentials of invalid) {
    await assert.rejects(
      createBeefwebClient({ address: 'http://fictional-beefweb.lan', ...credentials }),
      expectError('INVALID_CREDENTIALS', 400, [valid.username, valid.password]),
    );
  }
  assert.equal(lookups, 0);
});

test('preserves password whitespace and colon and accepts boundary credential lengths', { timeout: 5000 }, async (t) => {
  let expected;
  let matched = true;
  const { address } = await fakeServer(t, (request, response) => {
    matched &&= request.headers.authorization === expected;
    json(response, { player: { info: PLAYER } });
  });
  const credentials = [
    fictionalCredentials(),
    { username: 'fictional-user'.padEnd(256, 'x'), password: ' fictional-password'.padEnd(1023, 'x') + ' ' },
    { username: 'fictional-üser', password: ' : fictional-pässword\0\r\n ' },
    { username: 'fictional-user', password: ' ' },
  ];
  for (const value of credentials) {
    expected = `Basic ${Buffer.from(`${value.username}:${value.password}`, 'utf8').toString('base64')}`;
    const client = await clientFor(t, address, value);
    await client.getPlayer();
  }
  assert.ok(matched, 'Credentials must be encoded unchanged');
});

test('requires foobar2000 identity and bounded version strings, allowing newer plugins', { timeout: 5000 }, async (t) => {
  let payload;
  const { address } = await fakeServer(t, (_request, response) => json(response, payload));
  const client = await clientFor(t, address);
  for (const pluginVersion of ['0.10', '0.11', '1.0.0', '1.1-beta']) {
    payload = { player: { info: { ...PLAYER, pluginVersion } } };
    assert.deepEqual(await client.getPlayer(), { ...PLAYER, pluginVersion });
  }
  const invalid = [
    null, [], {}, { player: [] }, { player: null }, { player: {} },
    { player: { info: [] } }, { player: { info: PLAYER.name } },
    ...[
      { name: 'DeaDBeeF' }, { name: 'Foobar2000' }, { name: null },
      { version: '' }, { version: ' ' }, { version: 1.6 }, { version: 'x'.repeat(129) },
      { version: 'fictional\nversion' }, { pluginVersion: undefined }, { pluginVersion: '' },
      { pluginVersion: null }, { pluginVersion: 0.10 }, { pluginVersion: 'x'.repeat(129) },
    ].map((info) => ({ player: { info: { ...PLAYER, ...info } } })),
  ];
  for (payload of invalid) {
    await assert.rejects(client.getPlayer(), expectError('BEEFWEB_INVALID_RESPONSE', 502));
  }
});

test('validates playlist shapes, lengths, finite nonnegative counts and unique IDs', { timeout: 5000 }, async (t) => {
  let payload;
  const { address } = await fakeServer(t, (_request, response) => json(response, payload));
  const client = await clientFor(t, address);
  payload = { playlists: [] };
  assert.deepEqual(await client.getPlaylists(), []);
  payload = { playlists: [{ ...PLAYLIST, title: '', itemCount: 0, totalTime: 0 }] };
  assert.deepEqual(await client.getPlaylists(), [{ id: PLAYLIST.id, title: '', itemCount: 0, totalTime: 0 }]);
  payload = { playlists: [{ ...PLAYLIST, id: 'i'.repeat(256), title: 't'.repeat(4096) }] };
  assert.equal((await client.getPlaylists()).length, 1);
  const invalid = [
    null, [], {}, { playlists: null }, { playlists: {} }, { playlists: [null] }, { playlists: [[]] },
    { playlists: [PLAYLIST, { ...PLAYLIST, index: 1 }] },
    { playlists: Array.from({ length: 10_001 }, (_value, index) => ({ ...PLAYLIST, id: `fixture-${index}`, index })) },
    ...[
      { id: '' }, { id: ' ' }, { id: 1 }, { id: 'i'.repeat(257) }, { id: 'fictional\0id' },
      { title: undefined }, { title: null }, { title: 't'.repeat(4097) }, { title: 'fictional\0title' },
      { index: undefined }, { index: -1 }, { index: 1.5 }, { index: '0' },
      { isCurrent: undefined }, { isCurrent: 'true' },
      { itemCount: undefined }, { itemCount: -1 }, { itemCount: 1.5 }, { itemCount: '3' },
      { itemCount: Number.MAX_SAFE_INTEGER + 1 }, { itemCount: NaN }, { itemCount: Infinity },
      { totalTime: undefined }, { totalTime: -1 }, { totalTime: '123' }, { totalTime: NaN },
      { totalTime: Infinity },
    ].map((playlist) => ({ playlists: [{ ...PLAYLIST, ...playlist }] })),
  ];
  for (payload of invalid) {
    await assert.rejects(client.getPlaylists(), expectError('BEEFWEB_INVALID_RESPONSE', 502));
  }
});

test('authentication, permission, redirect and other HTTP failures use safe local statuses', { timeout: 5000 }, async (t) => {
  const hidden = 'fictional-private-response-detail';
  let upstreamStatus;
  let requests = 0;
  const { address } = await fakeServer(t, (_request, response) => {
    requests += 1;
    response.writeHead(upstreamStatus, { 'X-Fixture-Private': hidden });
    response.end(hidden);
  });
  const credentials = fictionalCredentials();
  const client = await clientFor(t, address, credentials);
  const cases = [
    [401, 'BEEFWEB_AUTHENTICATION_FAILED', 401], [403, 'BEEFWEB_FORBIDDEN', 403],
    ...[300, 301, 302, 303, 304, 305, 307, 308].map((status) => [status, 'BEEFWEB_REDIRECT', 502]),
    ...[204, 400, 404, 429, 500, 503].map((status) => [status, 'BEEFWEB_ERROR', 502]),
  ];
  for (const [status, code, localStatus] of cases) {
    upstreamStatus = status;
    await assert.rejects(client.getPlayer(), expectError(code, localStatus, [
      hidden, address, credentials.username, credentials.password,
    ]));
  }
  assert.equal(requests, cases.length, 'Failures must not trigger retries');
});

test('never follows redirects or sends credentials to the redirect destination', { timeout: 5000 }, async (t) => {
  let destinationRequests = 0;
  const destination = await fakeServer(t, (_request, response) => {
    destinationRequests += 1;
    response.end();
  });
  let sourceRequests = 0;
  const source = await fakeServer(t, (_request, response) => {
    sourceRequests += 1;
    response.writeHead(302, { Location: `${destination.address}/fictional-credential-capture` });
    response.end();
  });
  const client = await clientFor(t, source.address);
  const operations = [
    () => client.getPlayer(), () => client.getPlaybackState(), () => client.getPlayQueue(),
    () => client.createOutputPlaylist(OUTPUT_TITLE),
    () => client.copyPlaylistItem(PLAYLIST.id, 'fictional-output', 0),
    () => client.startPlaylist('fictional-output'),
  ];
  for (const operation of operations) {
    await assert.rejects(operation(), expectError('BEEFWEB_REDIRECT', 502, [destination.address]));
  }
  assert.equal(sourceRequests, operations.length);
  assert.equal(destinationRequests, 0);
});

test('rejects malformed JSON, invalid UTF-8, unsupported encoding and nonfinite JSON numbers', { timeout: 5000 }, async (t) => {
  let body;
  let encoding;
  const { address } = await fakeServer(t, (_request, response) => {
    if (encoding) response.setHeader('Content-Encoding', encoding);
    response.end(body);
  });
  const client = await clientFor(t, address);
  for (body of ['', '{fictional-invalid-json', 'null', '[]', Buffer.from([0xc3, 0x28])]) {
    await assert.rejects(client.getPlayer(), expectError('BEEFWEB_INVALID_RESPONSE', 502, ['fictional-invalid-json']));
  }
  body = JSON.stringify({ playlists: [PLAYLIST] }).replace('123.5', '1e400');
  await assert.rejects(client.getPlaylists(), expectError('BEEFWEB_INVALID_RESPONSE', 502));
  body = JSON.stringify({ player: { info: PLAYER } });
  encoding = 'gzip';
  await assert.rejects(client.getPlayer(), expectError('BEEFWEB_INVALID_RESPONSE', 502));
});

test('rejects oversized advertised and streaming bodies; accepts exactly 2 MiB', { timeout: 5000 }, async (t) => {
  let mode = 'advertised';
  const { address } = await fakeServer(t, (_request, response) => {
    if (mode === 'advertised') {
      response.writeHead(200, { 'Content-Length': MAX_BODY_BYTES + 1 });
      response.flushHeaders();
    } else if (mode === 'streamed') {
      response.write(Buffer.alloc(MAX_BODY_BYTES / 2, ' '));
      response.write(Buffer.alloc(MAX_BODY_BYTES / 2, ' '));
      response.end(' ');
    } else {
      const body = Buffer.alloc(MAX_BODY_BYTES, ' ');
      body.write(JSON.stringify({ player: { info: PLAYER } }));
      response.end(body);
    }
  });
  const client = await clientFor(t, address);
  await assert.rejects(client.getPlayer(), expectError('BEEFWEB_INVALID_RESPONSE', 502));
  mode = 'streamed';
  await assert.rejects(client.getPlayer(), expectError('BEEFWEB_INVALID_RESPONSE', 502));
  mode = 'exact';
  assert.deepEqual(await client.getPlayer(), PLAYER);
});

test('rejects truncated and malformed HTTP responses without exposing parser errors', { timeout: 5000 }, async (t) => {
  let mode = 'truncated';
  const { address } = await fakeServer(t, (request, response) => {
    if (mode === 'truncated') {
      response.writeHead(200, { 'Content-Length': 1000 });
      response.write('{"fictional-private-detail":');
      setImmediate(() => response.destroy());
    } else {
      request.socket.end('HTTP/1.1 200 OK\r\nContent-Length: fictional-private-detail\r\n\r\n');
    }
  });
  const client = await clientFor(t, address);
  await assert.rejects(client.getPlayer(), expectError('BEEFWEB_INVALID_RESPONSE', 502, ['fictional-private-detail']));
  mode = 'malformed';
  await assert.rejects(client.getPlayer(), expectError('BEEFWEB_INVALID_RESPONSE', 502, ['fictional-private-detail']));
});

test('connection failures are sanitized and not retried', { timeout: 5000 }, async (t) => {
  let requests = 0;
  const { address } = await fakeServer(t, (request) => {
    requests += 1;
    request.socket.destroy();
  });
  const client = await clientFor(t, address);
  await assert.rejects(client.getPlayer(), expectError('BEEFWEB_UNREACHABLE', 502, [address]));
  assert.equal(requests, 1);
});

test('HTTPS keeps certificate verification, original identity, DNS pinning and proxy isolation', async (t) => {
  t.mock.method(dns, 'lookup', (_hostname, _options, callback) => {
    callback(null, [{ address: '192.168.10.2', family: 4 }]);
  });
  let requests = 0;
  t.mock.method(https, 'request', (options) => {
    requests += 1;
    assert.equal(options.hostname, 'fictional-beefweb.lan');
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.autoSelectFamily, false);
    assert.notEqual(options.agent, https.globalAgent);
    assert.deepEqual(options.agent.options.proxyEnv, {});
    options.lookup(options.hostname, { all: true }, (error, addresses) => {
      assert.equal(error, null);
      assert.deepEqual(addresses, [{ address: '192.168.10.2', family: 4 }]);
    });
    options.lookup(options.hostname, {}, (error, address, family) => {
      assert.equal(error, null);
      assert.equal(address, '192.168.10.2');
      assert.equal(family, 4);
    });
    return stubRequest((request) => queueMicrotask(() => {
      const error = new Error('fictional-private-certificate-detail');
      error.code = 'CERT_HAS_EXPIRED';
      request.emit('error', error);
    }));
  });
  const client = await clientFor(t, 'https://fictional-beefweb.lan/api');
  const operations = [
    () => client.getPlayer(), () => client.getPlaybackState(), () => client.getPlayQueue(),
    () => client.createOutputPlaylist(OUTPUT_TITLE),
    () => client.copyPlaylistItem(PLAYLIST.id, 'fictional-output', 0),
    () => client.startPlaylist('fictional-output'),
  ];
  for (const operation of operations) {
    await assert.rejects(operation(), expectError('BEEFWEB_UNREACHABLE', 502, [
      'fictional-beefweb.lan', 'fictional-private-certificate-detail',
    ]));
  }
  assert.equal(requests, operations.length);
});

test('HTTP uses an isolated non-proxy agent and sanitizes unexpected transport failures', async (t) => {
  let agent;
  t.mock.method(http, 'request', (options) => {
    agent = options.agent;
    throw new Error('fictional-private-transport-detail');
  });
  const client = await clientFor(t, 'http://127.0.0.1');
  await assert.rejects(client.getPlayer(), expectError('BEEFWEB_ERROR', 502, ['fictional-private-transport-detail']));
  assert.notEqual(agent, http.globalAgent);
  assert.deepEqual(agent.options.proxyEnv, {});
});

test('request deadlines cover missing headers and continuous slow streaming', { timeout: 5000 }, async (t) => {
  let streaming = false;
  let requests = 0;
  const { address } = await fakeServer(t, (_request, response) => {
    requests += 1;
    if (streaming) {
      response.writeHead(200);
      response.write('{');
      const interval = setInterval(() => response.write(' '), 5);
      response.once('close', () => clearInterval(interval));
      t.after(() => clearInterval(interval));
    }
  });
  const client = await clientFor(t, address, { timeoutMs: 75 });
  await assert.rejects(client.getPlayer(), expectError('BEEFWEB_TIMEOUT', 504));
  streaming = true;
  const start = performance.now();
  await assert.rejects(client.getPlaylists(), expectError('BEEFWEB_TIMEOUT', 504));
  assert.ok(performance.now() - start < 2000, 'Streaming must not reset the total deadline');
  assert.equal(requests, 2);
});

test('defaults to a 5000 ms deadline and destroys timed-out requests', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const request = stubRequest();
  t.mock.method(http, 'request', () => request);
  const client = await clientFor(t, 'http://127.0.0.1');
  const rejected = assert.rejects(client.getPlayer(), expectError('BEEFWEB_TIMEOUT', 504));
  t.mock.timers.tick(4999);
  assert.equal(request.destroyed, false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(request.destroyed, true);
});

test('invalid timeout values cannot disable deadlines or overflow Node timers', async () => {
  for (const timeoutMs of [0, -1, 1.5, Infinity, NaN, '5000', 2_147_483_648]) {
    await assert.rejects(
      createBeefwebClient({ address: 'http://127.0.0.1', ...fictionalCredentials(), timeoutMs }),
      expectError('BEEFWEB_ERROR', 502),
    );
  }
});

test('dispose aborts concurrent requests, is idempotent and permanently closes the client', { timeout: 5000 }, async (t) => {
  let requests = 0;
  let receivedBoth;
  const both = new Promise((resolve) => { receivedBoth = resolve; });
  const { address } = await fakeServer(t, (_request, response) => {
    requests += 1;
    response.writeHead(200);
    response.write('{');
    if (requests === 2) receivedBoth();
  });
  const client = await clientFor(t, address, { timeoutMs: 2000 });
  const player = assert.rejects(client.getPlayer(), expectError('CONNECTION_CLOSED', 409));
  const playlists = assert.rejects(client.getPlaylists(), expectError('CONNECTION_CLOSED', 409));
  await both;
  assert.equal(client.dispose(), undefined);
  assert.equal(client.dispose(), undefined);
  await Promise.all([player, playlists]);
  await assert.rejects(client.getPlayer(), expectError('CONNECTION_CLOSED', 409));
  await assert.rejects(client.getPlaylists(), expectError('CONNECTION_CLOSED', 409));
  assert.equal(requests, 2);
});

test('dispose before any request sends nothing and destroys pending transport objects', async (t) => {
  let requests = 0;
  const request = stubRequest();
  t.mock.method(http, 'request', () => {
    requests += 1;
    return request;
  });
  const unused = await clientFor(t, 'http://127.0.0.1');
  unused.dispose();
  await assert.rejects(unused.getPlayer(), expectError('CONNECTION_CLOSED', 409));
  assert.equal(requests, 0);
  const active = await clientFor(t, 'http://127.0.0.1');
  const rejected = assert.rejects(active.getPlayer(), expectError('CONNECTION_CLOSED', 409));
  active.dispose();
  await rejected;
  assert.equal(request.destroyed, true);
  assert.equal(requests, 1);
});

test('transport timeout errors use the same sanitized deadline status', async (t) => {
  let errorCode;
  const failure = () => Object.assign(new Error('fictional-private-timeout-detail'), { code: errorCode });
  t.mock.method(dns, 'lookup', (_hostname, _options, callback) => callback(failure()));
  t.mock.method(http, 'request', () => stubRequest((request) => {
    queueMicrotask(() => request.emit('error', failure()));
  }));
  for (errorCode of ['ETIMEOUT', 'ETIMEDOUT']) {
    await assert.rejects(
      createBeefwebClient({ address: 'http://fictional-beefweb.lan', ...fictionalCredentials() }),
      expectError('BEEFWEB_TIMEOUT', 504, ['fictional-private-timeout-detail']),
    );
    const client = await clientFor(t, 'http://127.0.0.1');
    await assert.rejects(client.getPlayer(), expectError('BEEFWEB_TIMEOUT', 504, ['fictional-private-timeout-detail']));
  }
});

test('rejects protocol upgrades instead of leaving an upgraded socket open', { timeout: 5000 }, async (t) => {
  const { address } = await fakeServer(t, (_request, response) => {
    response.writeHead(101, { Connection: 'Upgrade', Upgrade: 'fictional-protocol' });
    response.end();
  });
  const client = await clientFor(t, address, { timeoutMs: 100 });
  await assert.rejects(client.getPlayer(), expectError('BEEFWEB_ERROR', 502));
});

test('bypasses a proxy-enabled global agent instead of forwarding credentials through it', { timeout: 5000 }, async (t) => {
  let proxyRequests = 0;
  let directRequests = 0;
  const proxy = await fakeServer(t, (_request, response) => {
    proxyRequests += 1;
    json(response, { player: { info: PLAYER } });
  });
  const direct = await fakeServer(t, (_request, response) => {
    directRequests += 1;
    json(response, { player: { info: PLAYER } });
  });
  const previousAgent = http.globalAgent;
  const proxyAgent = new http.Agent({ proxyEnv: { http_proxy: proxy.address, no_proxy: '' } });
  http.globalAgent = proxyAgent;
  t.after(() => {
    http.globalAgent = previousAgent;
    proxyAgent.destroy();
  });
  // An unauthenticated control request proves the global proxy is active, using fake servers only.
  await new Promise((resolve, reject) => {
    const request = http.get(`${direct.address}/api/player`, (response) => {
      response.on('error', reject);
      response.on('end', resolve);
      response.resume();
    });
    request.on('error', reject);
    request.setTimeout(1000, () => request.destroy(new Error('Fictional proxy probe timed out')));
  });
  assert.equal(proxyRequests, 1);
  assert.equal(directRequests, 0);
  const client = await clientFor(t, direct.address);
  assert.deepEqual(await client.getPlayer(), PLAYER);
  assert.equal(proxyRequests, 1, 'The client must bypass the global proxy');
  assert.equal(directRequests, 1);
});

test('BeefwebError never accepts arbitrary messages, codes or upstream status values', () => {
  for (const code of [undefined, 'fictional-private-error', '__proto__', 'constructor', {}, 401]) {
    const error = new BeefwebError(code);
    expectError('BEEFWEB_ERROR', 502, ['fictional-private-error'])(error);
  }
});

test('playlist items use only the encoded GET route and fixed comma-serialized metadata columns', { timeout: 5000 }, async (t) => {
  const credentials = fictionalCredentials();
  const authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
  const hidden = `C:\\Fictional music\\track-${randomBytes(12).toString('hex')}.flac`;
  const seen = [];
  let authenticated = true;
  let requestBytes = 0;
  const { address } = await fakeServer(t, (request, response) => {
    seen.push({ method: request.method, path: request.url, accept: request.headers.accept });
    authenticated &&= request.headers.authorization === authorization;
    request.on('data', (chunk) => { requestBytes += chunk.length; });
    json(response, {
      playlistItems: {
        offset: 0,
        totalCount: 3,
        items: [
          { columns: ['  First; Second, Third  ', '  Some Title  ', '  Rock, Pop; Soul / Funk  ', ' 123.75 ', hidden], path: hidden },
          { columns: ['', ' ? ', '?', '0', ''], filename: hidden },
          { columns: [' ? ', '  ', '', ' ? ', '?'] },
        ],
        path: hidden,
      },
      extra: hidden,
    });
  });
  const client = await clientFor(t, `${address}/api`, credentials);
  const result = await client.getPlaylistItems('a/b?c#d%\\ é🎵', 0, 3, ['%path%', '%filename%']);
  assert.deepEqual(seen, [{
    method: 'GET',
    path: '/api/playlists/a%2Fb%3Fc%23d%25%5C%20%C3%A9%F0%9F%8E%B5/items/0:3?columns=%24meta%28artist%29%2C%24meta%28title%29%2C%24meta%28genre%29%2C%25length_seconds%25%2C%25path%25',
    accept: 'application/json',
  }]);
  assert.ok(authenticated, 'Metadata reads must retain Basic authentication');
  assert.equal(requestBytes, 0);
  assert.deepEqual(result, {
    offset: 0,
    totalCount: 3,
    items: [
      {
        artist: 'First; Second, Third', title: 'Some Title', genre: 'Rock, Pop; Soul / Funk',
        durationSeconds: 123.75, pathHash: createHash('sha256').update(hidden, 'utf8').digest('hex'),
      },
      { artist: '', title: '', genre: '', durationSeconds: null, pathHash: null },
      { artist: '', title: '', genre: '', durationSeconds: null, pathHash: null },
    ],
  });
  for (const value of [hidden, credentials.username, credentials.password, authorization]) {
    assert.ok(!`${inspect(result)}\n${JSON.stringify(result)}\n${inspect(client)}`.includes(value),
      'Only metadata and an opaque hash may escape, never raw paths or credentials');
  }
});

test('playlist item IDs and ranges fail safely before making a request', async (t) => {
  let requests = 0;
  t.mock.method(http, 'request', () => { requests += 1; throw new Error('fictional-unexpected-request'); });
  const client = await clientFor(t, 'http://127.0.0.1:1');
  const invalidIds = [
    undefined, null, {}, [], 1, '', '  ', '.', '..', 'i'.repeat(257),
    'fictional\0id', 'fictional\nid', 'fictional\u007fid', 'fictional\u0085id', '\ud800', 'x\udc00',
  ];
  for (const id of invalidIds) {
    await assert.rejects(client.getPlaylistItems(id, 0, 1), expectError('INVALID_PLAYLIST_REQUEST', 400));
  }
  const invalidRanges = [
    ...[undefined, null, '0', false, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((offset) => [offset, 1]),
    ...[undefined, null, '1', true, -1, 0, 1.5, 101, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map((count) => [0, count]),
    [100000, 1], [99999, 2], [99901, 100], [Number.MAX_SAFE_INTEGER, 1],
  ];
  for (const [offset, count] of invalidRanges) {
    await assert.rejects(client.getPlaylistItems('fictional-private-id', offset, count),
      expectError('INVALID_PLAYLIST_REQUEST', 400, ['fictional-private-id']));
  }
  assert.equal(requests, 0);
});

test('playlist item request boundaries allow full pages and the final entry without path normalization', { timeout: 5000 }, async (t) => {
  const seen = [];
  let offset = 0;
  const { address } = await fakeServer(t, (request, response) => {
    seen.push(new URL(request.url, address));
    json(response, { playlistItems: { offset, totalCount: 100000, items: [] } });
  });
  const client = await clientFor(t, address);
  for (const [id, start, count] of [
    ['i'.repeat(256), 0, 1], [PLAYLIST.id, 5000, 100], ['../fixture', 99900, 100], ['%2e%2e', 99999, 1],
  ]) {
    offset = start;
    assert.deepEqual(await client.getPlaylistItems(id, start, count), { offset: start, totalCount: 100000, items: [] });
  }
  assert.deepEqual(seen.map((url) => url.pathname), [
    `/api/playlists/${'i'.repeat(256)}/items/0:1`,
    `/api/playlists/${PLAYLIST.id}/items/5000:100`,
    '/api/playlists/..%2Ffixture/items/99900:100',
    '/api/playlists/%252e%252e/items/99999:1',
  ]);
  for (const url of seen) {
    assert.deepEqual([...url.searchParams], [['columns', '$meta(artist),$meta(title),$meta(genre),%length_seconds%,%path%']]);
  }
});

test('playlist item responses require exact bounded columns, integer ranges and decimal durations', { timeout: 10000 }, async (t) => {
  const hidden = `fictional-private-metadata-${randomBytes(12).toString('hex')}`;
  const item = { columns: ['Fictional artist', 'Fictional title', 'Fictional genre', '120', 'C:\\Fictional\\track.flac'] };
  const page = { offset: 0, totalCount: 1, items: [item], path: hidden };
  let payload;
  const { address } = await fakeServer(t, (_request, response) => json(response, payload));
  const client = await clientFor(t, address);
  const invalid = [
    null, [], {}, { playlistItems: null }, { playlistItems: [] },
    ...[undefined, null, '0', -1, 0.5, Number.MAX_SAFE_INTEGER + 1].flatMap((value) => [
      { playlistItems: { ...page, offset: value } }, { playlistItems: { ...page, totalCount: value } },
    ]),
    ...[undefined, null, {}, [null], [[]], [{}], [{ columns: null }], [{ columns: {} }],
      [{ columns: [] }], [{ columns: ['a', 'b', 'c'] }], [{ columns: ['a', 'b', 'c', '1'] }],
      [{ columns: ['a', 'b', 'c', '1', hidden, 'extra'] }],
      Array.from({ length: 101 }, () => item),
    ].map((items) => ({ playlistItems: { ...page, items } })),
    ...[null, 1, {}, [], 'x'.repeat(1025), 'fictional\0value', '\nfictional', 'fictional\u007f', 'fictional\u009f']
      .flatMap((value) => [0, 1, 2, 3].map((index) => ({
        playlistItems: { ...page, items: [{ columns: item.columns.map((column, position) => position === index ? value : column) }] },
      }))),
    ...['-1', '-0.1', 'NaN', 'Infinity', '1e309', '0x10', '0b10', '0o10', '1:20', '120s', '1 2', '.', '+', '1e', hidden]
      .map((duration) => ({ playlistItems: { ...page, items: [{ columns: ['a', 'b', 'c', duration, hidden] }] } })),
  ];
  for (payload of invalid) {
    await assert.rejects(client.getPlaylistItems(PLAYLIST.id, 0, 100),
      expectError('BEEFWEB_INVALID_RESPONSE', 502, [hidden]));
  }
});

test('playlist item metadata and numeric boundaries normalize missing values without fallback filenames', { timeout: 5000 }, async (t) => {
  const durations = ['', ' ? ', '0', '-0', '+0', '0.000', '123', '+1', '.5', '1.25e2', '1.', '1e-3', ' '.repeat(1023) + '0'];
  const { address } = await fakeServer(t, (_request, response) => json(response, {
    playlistItems: {
      offset: Number.MAX_SAFE_INTEGER,
      totalCount: Number.MAX_SAFE_INTEGER,
      items: durations.map((duration) => ({ columns: ['a'.repeat(1024), '', '?', duration, ''], filename: 'fictional-filename' })),
    },
  }));
  const client = await clientFor(t, address);
  const result = await client.getPlaylistItems(PLAYLIST.id, 0, 100);
  assert.equal(result.offset, Number.MAX_SAFE_INTEGER);
  assert.equal(result.totalCount, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(result.items.map((item) => item.durationSeconds), [null, null, null, null, null, null, 123, 1, 0.5, 125, 1, 0.001, null]);
  for (const item of result.items) {
    assert.deepEqual(item, { artist: 'a'.repeat(1024), title: '', genre: '', durationSeconds: item.durationSeconds, pathHash: null });
  }
});

test('playlist item errors retain safe transport statuses and disposed clients make no request', { timeout: 5000 }, async (t) => {
  let status;
  let requests = 0;
  const hidden = 'fictional-private-item-response';
  const { address } = await fakeServer(t, (_request, response) => {
    requests += 1;
    response.writeHead(status, { Location: `${address}/fictional-private-destination` });
    response.end(hidden);
  });
  const client = await clientFor(t, address);
  const cases = [
    [401, 'BEEFWEB_AUTHENTICATION_FAILED', 401], [403, 'BEEFWEB_FORBIDDEN', 403],
    [302, 'BEEFWEB_REDIRECT', 502], [500, 'BEEFWEB_ERROR', 502],
  ];
  for (const [upstreamStatus, code, localStatus] of cases) {
    status = upstreamStatus;
    await assert.rejects(client.getPlaylistItems(PLAYLIST.id, 0, 1), expectError(code, localStatus, [hidden, address]));
  }
  client.dispose();
  await assert.rejects(client.getPlaylistItems(PLAYLIST.id, 0, 1), expectError('CONNECTION_CLOSED', 409));
  assert.equal(requests, cases.length);
});

test('hashes exact well-formed paths without trimming, case folding, normalization or filename fallback', { timeout: 5000 }, async (t) => {
  const paths = [
    '', '?', ' ? ', '   ',
    'C:\\Fictional\\Song.flac', 'c:\\fictional\\song.flac', 'C:/Fictional/Song.flac',
    'C:\\Fictional\\Set\\..\\Song.flac', ' C:\\Fictional\\Song.flac ',
    '/fictional/caf\u00e9.flac', '/fictional/cafe\u0301.flac', '/fictional/🎵.flac',
    'fictional://track?part=1#fragment', 'p'.repeat(32768), 'C:\\Fictional\\Song.flac',
  ];
  const { address } = await fakeServer(t, (_request, response) => json(response, {
    playlistItems: {
      offset: 99900, totalCount: 100000,
      items: paths.map((path) => ({ columns: ['artist', 'title', 'genre', '1', path], filename: 'fictional-fallback' })),
    },
  }));
  const client = await clientFor(t, address);
  const result = await client.getPlaylistItems(PLAYLIST.id, 99900, 100);
  assert.deepEqual(result.items, paths.map((path) => ({
    artist: 'artist', title: 'title', genre: 'genre', durationSeconds: 1,
    pathHash: path === '' || path === '?' ? null : createHash('sha256').update(path, 'utf8').digest('hex'),
  })));
  assert.equal(new Set(result.items.slice(2, -1).map((item) => item.pathHash)).size, paths.length - 3);
  assert.equal(result.items[4].pathHash, result.items.at(-1).pathHash);
  for (const item of result.items.slice(2)) assert.match(item.pathHash, /^[a-f0-9]{64}$/u);
  for (const rendered of [inspect(result), JSON.stringify(result), inspect(client), JSON.stringify(client)]) {
    assert.ok(!/Fictional|fictional|Song|cafe|🎵/u.test(rendered), 'No path or fallback filename may escape');
    assert.ok(!rendered.includes('p'.repeat(1024)), 'Long paths must not be retained in results');
  }
});

test('invalid or missing path columns fail safely without exposing the raw path', { timeout: 5000 }, async (t) => {
  let path;
  const hidden = `fictional-private-path-${randomBytes(12).toString('hex')}`;
  const { address } = await fakeServer(t, (_request, response) => json(response, {
    playlistItems: { offset: 0, totalCount: 1, items: [{ columns: ['a', 'b', 'c', '1', path] }] },
  }));
  const client = await clientFor(t, address);
  for (path of [
    undefined, null, 1, true, {}, [], 'p'.repeat(32769),
    `${hidden}\0`, `${hidden}\n`, `${hidden}\t`, `${hidden}\u007f`, `${hidden}\u0085`, `${hidden}\u009f`,
    `${hidden}\ud800`, `${hidden}\udc00`,
  ]) {
    await assert.rejects(client.getPlaylistItems(PLAYLIST.id, 0, 1),
      expectError('BEEFWEB_INVALID_RESPONSE', 502, [hidden, 'p'.repeat(1024)]));
  }
});

test('playback and queue reads are authenticated bodyless fixed GETs with minimal projections', { timeout: 5000 }, async (t) => {
  const credentials = fictionalCredentials();
  const authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
  const hidden = 'fictional-private-state-path';
  let player = playbackPlayer();
  let playQueue = [];
  const seen = [];
  let authenticated = true;
  let requestBytes = 0;
  const { address } = await fakeServer(t, (request, response) => {
    seen.push({ method: request.method, path: request.url, contentType: request.headers['content-type'] });
    authenticated &&= request.headers.authorization === authorization;
    request.on('data', (chunk) => { requestBytes += chunk.length; });
    if (request.url === '/api/player') json(response, { player, extra: hidden });
    else json(response, { playQueue, extra: hidden });
  });
  const client = await clientFor(t, address, credentials);
  assert.deepEqual(await client.getPlaybackState('/api/player/stop'), {
    playbackState: 'stopped', activeItem: null, playbackOrder: 'Default',
    stopAfterCurrent: false, canChangePlaylists: true,
  });
  assert.deepEqual(await client.getPlayQueue('/api/playqueue/clear'), []);
  const playlistId = 'fictional/a?b#c%\\ é🎵';
  for (const playbackState of ['playing', 'paused']) {
    player = playbackPlayer({
      playbackState,
      activeItem: { playlistId, index: 99999, playlistIndex: 1, columns: [hidden], path: hidden },
      permissions: { changePlaylists: false, other: hidden },
    });
    player.options[0].value = 2;
    player.options[1].value = true;
    player.options.unshift({ id: 'futureOption', type: 'futureType', value: { path: hidden } });
    player.options.reverse();
    assert.deepEqual(await client.getPlaybackState(), {
      playbackState, activeItem: { playlistId, index: 99999 }, playbackOrder: 'Shuffle (tracks)',
      stopAfterCurrent: true, canChangePlaylists: false,
    });
  }
  playQueue = [
    { playlistId, playlistIndex: 1, itemIndex: 0, columns: [hidden], path: hidden },
    { playlistId: PLAYLIST.id, playlistIndex: Number.MAX_SAFE_INTEGER, itemIndex: 99999, columns: { private: hidden } },
  ];
  const queue = await client.getPlayQueue();
  assert.deepEqual(queue, [{ playlistId, itemIndex: 0 }, { playlistId: PLAYLIST.id, itemIndex: 99999 }]);
  assert.ok(!inspect(queue).includes(hidden));
  assert.deepEqual(seen, [
    '/api/player', '/api/playqueue', '/api/player', '/api/player', '/api/playqueue',
  ].map((path) => ({ method: 'GET', path, contentType: undefined })));
  assert.ok(authenticated);
  assert.equal(requestBytes, 0);
});

test('playback state validates identity, state, permissions and exactly one valid named option of each kind', { timeout: 10000 }, async (t) => {
  let payload;
  const { address } = await fakeServer(t, (_request, response) => json(response, payload));
  const client = await clientFor(t, address);
  const { options } = playbackPlayer();
  const [order, stop] = options;
  const invalidOptions = [
    undefined, null, {}, [], [null, ...options], [[], ...options], [order], [stop],
    [...options, order], [...options, stop], [...options, { id: 'playbackOrder', type: 'bool', value: true }],
    [...options, { id: 'stopAfterCurrentTrack', type: 'enum', value: 0 }],
    ...[
      { type: undefined }, { type: 'Enum' }, { type: 'bool' },
      ...[undefined, null, '0', false, -1, 0.5, 3, Number.MAX_SAFE_INTEGER].map((value) => ({ value })),
      ...[undefined, null, {}, [], Array(101).fill('Default')].map((enumNames) => ({ enumNames })),
      ...[null, 0, '', ' ', 'n'.repeat(257), 'Default\n', 'Default\u0085', '\ud800'].map((name) => ({ enumNames: [name] })),
    ].map((patch) => [{ ...order, ...patch }, stop]),
    ...[
      { type: undefined }, { type: 'Bool' }, { type: 'enum' },
      ...[undefined, null, 'false', 0, 1, [], {}].map((value) => ({ value })),
    ].map((patch) => [order, { ...stop, ...patch }]),
  ];
  const invalid = [
    null, [], {}, { player: null }, { player: [] },
    ...[
      { info: undefined }, { info: [] }, { info: { ...PLAYER, name: 'DeaDBeeF' } },
      { info: { ...PLAYER, version: '' } }, { info: { ...PLAYER, pluginVersion: 'x'.repeat(129) } },
      ...[undefined, null, '', 0, 'Playing', 'buffering'].map((playbackState) => ({ playbackState })),
      ...[undefined, null, [], {}, { changePlaylists: 1 }, { changePlaylists: 'true' }].map((permissions) => ({ permissions })),
      ...invalidOptions.map((options) => ({ options })),
    ].map((patch) => ({ player: playbackPlayer(patch) })),
  ];
  for (payload of invalid) {
    await assert.rejects(client.getPlaybackState(), expectError('BEEFWEB_INVALID_RESPONSE', 502));
  }
  payload = { player: playbackPlayer() };
  payload.player.options[0].enumNames = Array(100).fill('n'.repeat(256));
  payload.player.options[0].value = 99;
  assert.equal((await client.getPlaybackState()).playbackOrder, 'n'.repeat(256));
});

test('playing and paused require bounded active references while stopped ignores inactive sentinels', { timeout: 10000 }, async (t) => {
  let player;
  const hidden = 'fictional-private-active-item';
  const { address } = await fakeServer(t, (_request, response) => json(response, { player }));
  const client = await clientFor(t, address);
  const activeItems = [
    undefined, null, [], {},
    ...[undefined, null, 1, '', ' ', '.', '..', 'i'.repeat(257), `${hidden}\0`, '\ud800']
      .map((playlistId) => ({ playlistId, index: 0 })),
    ...[undefined, null, '0', false, -1, 0.5, 100000, Number.MAX_SAFE_INTEGER]
      .map((index) => ({ playlistId: PLAYLIST.id, index })),
  ];
  for (const playbackState of ['playing', 'paused']) {
    for (const activeItem of activeItems) {
      player = playbackPlayer({ playbackState, activeItem });
      await assert.rejects(client.getPlaybackState(), expectError('BEEFWEB_INVALID_RESPONSE', 502, [hidden]));
    }
    player = playbackPlayer({ playbackState, activeItem: { playlistId: 'i'.repeat(256), index: 0 } });
    assert.deepEqual((await client.getPlaybackState()).activeItem, { playlistId: 'i'.repeat(256), index: 0 });
  }
  const locating = { playlistId: '', playlistIndex: -1, index: -1, columns: [hidden] };
  player = playbackPlayer({ playbackState: 'playing', activeItem: locating });
  assert.equal((await client.getPlaybackState()).activeItem, null);
  for (const patch of [{ playlistId: PLAYLIST.id }, { index: 0 }, { playlistIndex: 0 }, { playlistIndex: undefined }]) {
    player.activeItem = { ...locating, ...patch };
    await assert.rejects(client.getPlaybackState(), expectError('BEEFWEB_INVALID_RESPONSE', 502, [hidden]));
  }
  for (const activeItem of [...activeItems, locating]) {
    player = playbackPlayer({ activeItem });
    assert.equal((await client.getPlaybackState()).activeItem, null);
  }
});

test('playback order comes from enum names, never numeric-mode guessing or deprecated contradictions', { timeout: 5000 }, async (t) => {
  let player = playbackPlayer();
  const { address } = await fakeServer(t, (_request, response) => json(response, { player }));
  const client = await clientFor(t, address);
  const enumNames = ['Shuffle (tracks)', 'Repeat (playlist)', 'Default'];
  player.options[0].enumNames = enumNames;
  assert.equal((await client.getPlaybackState()).playbackOrder, 'Shuffle (tracks)');
  player.options[0].value = 2;
  assert.equal((await client.getPlaybackState()).playbackOrder, 'Default');
  for (const legacy of [{ playbackMode: 2 }, { playbackModes: enumNames }, { playbackMode: 2, playbackModes: enumNames }]) {
    player = { ...playbackPlayer(), ...legacy };
    player.options[0] = { ...player.options[0], value: 2, enumNames };
    assert.equal((await client.getPlaybackState()).playbackOrder, 'Default');
  }
  const invalidLegacy = [
    ...[0, '2', null, false, -1, 1.5].map((playbackMode) => ({ playbackMode })),
    ...[null, {}, [], ['Default', 'Repeat (playlist)', 'Shuffle (tracks)'], ['Shuffle (tracks)', 'Default']]
      .map((playbackModes) => ({ playbackModes })),
  ];
  for (const legacy of invalidLegacy) {
    player = { ...playbackPlayer(), ...legacy };
    player.options[0] = { ...player.options[0], value: 2, enumNames };
    await assert.rejects(client.getPlaybackState(), expectError('BEEFWEB_INVALID_RESPONSE', 502));
  }
  player = playbackPlayer({ options: undefined, playbackMode: 0, playbackModes: ['Default'] });
  await assert.rejects(client.getPlaybackState(), expectError('BEEFWEB_INVALID_RESPONSE', 502));
});

test('play queues require bounded arrays and full valid references, ignoring unrequested columns', { timeout: 10000 }, async (t) => {
  let payload;
  const hidden = 'fictional-private-queue-path';
  const item = { playlistId: PLAYLIST.id, playlistIndex: 0, itemIndex: 0, columns: [hidden] };
  const { address } = await fakeServer(t, (_request, response) => json(response, payload));
  const client = await clientFor(t, address);
  payload = { playQueue: Array(10000).fill(item) };
  assert.deepEqual(await client.getPlayQueue(), Array(10000).fill({ playlistId: PLAYLIST.id, itemIndex: 0 }));
  const invalid = [
    null, [], {}, { playQueue: null }, { playQueue: {} }, { playQueue: Array(10001).fill(item) },
    ...[null, [], {},
      ...[undefined, null, 1, '', ' ', '.', '..', 'i'.repeat(257), `${hidden}\n`, '\ud800']
        .map((playlistId) => ({ ...item, playlistId })),
      ...[undefined, null, '0', false, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]
        .map((playlistIndex) => ({ ...item, playlistIndex })),
      ...[undefined, null, '0', false, -1, 0.5, 100000, Number.MAX_SAFE_INTEGER]
        .map((itemIndex) => ({ ...item, itemIndex })),
    ].map((entry) => ({ playQueue: [entry] })),
  ];
  for (payload of invalid) {
    await assert.rejects(client.getPlayQueue(), expectError('BEEFWEB_INVALID_RESPONSE', 502, [hidden]));
  }
  payload = { playQueue: [{ playlistId: 'i'.repeat(256), playlistIndex: 0, itemIndex: 99999 }] };
  assert.deepEqual(await client.getPlayQueue(), [{ playlistId: 'i'.repeat(256), itemIndex: 99999 }]);
});

test('only the three fixed authenticated POST routes create, copy singletons in order and explicitly start at zero', { timeout: 5000 }, async (t) => {
  const credentials = fictionalCredentials();
  const authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
  const hidden = 'fictional-private-created-playlist-path';
  const sourceId = 'source/a?b#c%\\ é🎵';
  const targetId = '../fictional-output%2f';
  const sourcePath = 'source%2Fa%3Fb%23c%25%5C%20%C3%A9%F0%9F%8E%B5';
  const targetPath = '..%2Ffictional-output%252f';
  const seen = [];
  let authenticated = true;
  const { address } = await fakeServer(t, (request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      authenticated &&= request.headers.authorization === authorization;
      seen.push({
        method: request.method, path: request.url, body: Buffer.concat(chunks).toString('utf8'),
        contentType: request.headers['content-type'], contentLength: request.headers['content-length'],
        accept: request.headers.accept,
      });
      if (request.url === '/api/playlists/add') {
        json(response, {
          ...PLAYLIST, id: targetId, index: 1, title: OUTPUT_TITLE, itemCount: 0, totalTime: 0,
          isCurrent: false, path: hidden, columns: [hidden],
        });
      } else {
        response.writeHead(204);
        response.end();
      }
    });
  });
  const client = await clientFor(t, address, credentials);
  const created = await client.createOutputPlaylist(OUTPUT_TITLE, { setCurrent: true });
  assert.deepEqual(created, { id: targetId, title: OUTPUT_TITLE, itemCount: 0, totalTime: 0 });
  assert.ok(!inspect(created).includes(hidden));
  const indices = [99999, 0, 4, 1];
  for (const index of indices) assert.equal(await client.copyPlaylistItem(sourceId, targetId, index), undefined);
  assert.equal(await client.startPlaylist(targetId, 99, { volume: 0 }), undefined);
  const expected = [
    { path: '/api/playlists/add', body: JSON.stringify({ title: OUTPUT_TITLE, setCurrent: false }) },
    ...indices.map((index) => ({
      path: `/api/playlists/${sourcePath}/${targetPath}/items/copy`,
      body: JSON.stringify({ items: [index], targetIndex: -1 }),
    })),
    { path: `/api/player/play/${targetPath}/0`, body: '' },
  ];
  assert.deepEqual(seen, expected.map(({ path, body }) => ({
    method: 'POST', path, body, accept: 'application/json',
    contentType: body === '' ? undefined : 'application/json',
    contentLength: String(Buffer.byteLength(body)),
  })));
  assert.ok(authenticated, 'Every write must use the generated Basic credentials');
});

test('invalid write inputs are sanitized before transport, including arbitrary titles and multi-index copies', async (t) => {
  let requests = 0;
  t.mock.method(http, 'request', () => { requests += 1; throw new Error('fictional-unexpected-write'); });
  const client = await clientFor(t, 'http://127.0.0.1:1');
  const titles = [
    undefined, null, 1, {}, [], '', 'fictional-private-title', 'MobMentality - abcdef012345678',
    'MobMentality - abcdef01234567890', 'MobMentality - ABCDEF0123456789',
    'mobmentality - 0123456789abcdef', ` ${OUTPUT_TITLE}`, `${OUTPUT_TITLE} `,
    `${OUTPUT_TITLE}\n`, `${OUTPUT_TITLE}\0`, `${OUTPUT_TITLE}/api/player/stop`,
  ];
  for (const title of titles) {
    await assert.rejects(client.createOutputPlaylist(title),
      expectError('INVALID_WRITE_REQUEST', 400, ['fictional-private-title']));
  }
  const invalidIds = [
    undefined, null, 1, {}, [], '', ' ', '.', '..', 'i'.repeat(257),
    'fictional-private-id\n', 'fictional-private-id\0', 'fictional-private-id\u0085', '\ud800', '\udc00',
  ];
  for (const id of invalidIds) {
    await assert.rejects(client.copyPlaylistItem(id, 'fictional-output', 0), expectError('INVALID_WRITE_REQUEST', 400));
    await assert.rejects(client.copyPlaylistItem(PLAYLIST.id, id, 0), expectError('INVALID_WRITE_REQUEST', 400));
    await assert.rejects(client.startPlaylist(id), expectError('INVALID_WRITE_REQUEST', 400, ['fictional-private-id']));
  }
  await assert.rejects(client.copyPlaylistItem(PLAYLIST.id, PLAYLIST.id, 0), expectError('INVALID_WRITE_REQUEST', 400));
  for (const index of [undefined, null, '0', false, [], [0], [4, 1], {}, -1, 0.5, 100000, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(client.copyPlaylistItem(PLAYLIST.id, 'fictional-output', index), expectError('INVALID_WRITE_REQUEST', 400));
  }
  assert.equal(requests, 0);
});

test('creation accepts only a top-level PlaylistInfo with the same validation and projection as playlist reads', { timeout: 5000 }, async (t) => {
  const hidden = 'fictional-private-creation-response';
  const playlist = { ...PLAYLIST, title: OUTPUT_TITLE, itemCount: 0, totalTime: 0, isCurrent: false, path: hidden };
  let payload;
  let requests = 0;
  const { address } = await fakeServer(t, (_request, response) => {
    requests += 1;
    json(response, payload);
  });
  const client = await clientFor(t, address);
  const invalid = [
    null, [], {}, { playlist }, { playlists: [playlist] },
    ...[
      { id: undefined }, { id: '' }, { id: 'i'.repeat(257) }, { id: `${hidden}\0` },
      { index: undefined }, { index: -1 }, { index: 0.5 }, { index: Number.MAX_SAFE_INTEGER + 1 },
      { title: undefined }, { title: 't'.repeat(4097) }, { title: `${hidden}\n` },
      { itemCount: undefined }, { itemCount: -1 }, { itemCount: '0' }, { itemCount: 0.5 },
      { itemCount: Number.MAX_SAFE_INTEGER + 1 }, { totalTime: undefined }, { totalTime: -1 },
      { totalTime: '0' }, { totalTime: Infinity }, { isCurrent: undefined }, { isCurrent: 'false' },
    ].map((patch) => ({ ...playlist, ...patch })),
  ];
  for (payload of invalid) {
    await assert.rejects(client.createOutputPlaylist(OUTPUT_TITLE), expectError('BEEFWEB_INVALID_RESPONSE', 502, [hidden]));
  }
  payload = playlist;
  assert.deepEqual(await client.createOutputPlaylist(OUTPUT_TITLE), {
    id: PLAYLIST.id, title: OUTPUT_TITLE, itemCount: 0, totalTime: 0,
  });
  assert.equal(requests, invalid.length + 1, 'An invalid creation response must never trigger a retry');
});

test('writes require exact success statuses and sanitize authentication, redirects and errors without retries', { timeout: 10000 }, async (t) => {
  const hidden = 'fictional-private-write-failure';
  const credentials = fictionalCredentials();
  let status;
  let requests = 0;
  const { address } = await fakeServer(t, (_request, response) => {
    requests += 1;
    response.writeHead(status, { Location: `${address}/${hidden}` });
    response.end(hidden);
  });
  const client = await clientFor(t, address, credentials);
  const operations = [
    [() => client.createOutputPlaylist(OUTPUT_TITLE), 204],
    [() => client.copyPlaylistItem(PLAYLIST.id, 'fictional-output', 0), 200],
    [() => client.startPlaylist('fictional-output'), 200],
  ];
  let attempts = 0;
  for (const [operation, wrongSuccess] of operations) {
    const cases = [
      [401, 'BEEFWEB_AUTHENTICATION_FAILED', 401], [403, 'BEEFWEB_FORBIDDEN', 403],
      ...[301, 302, 303, 307, 308].map((value) => [value, 'BEEFWEB_REDIRECT', 502]),
      ...[202, wrongSuccess, 400, 404, 429, 500].map((value) => [value, 'BEEFWEB_ERROR', 502]),
    ];
    for (const [upstreamStatus, code, localStatus] of cases) {
      status = upstreamStatus;
      attempts += 1;
      await assert.rejects(operation(), expectError(code, localStatus, [
        hidden, address, credentials.username, credentials.password,
      ]));
    }
  }
  assert.equal(requests, attempts);
});

test('204 writes require a complete empty response and do not attempt JSON parsing', async (t) => {
  let fixture;
  let requests = 0;
  t.mock.method(http, 'request', (_options, callback) => {
    requests += 1;
    return stubRequest(() => queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = 204;
      response.headers = fixture.headers ?? {};
      response.complete = fixture.complete ?? true;
      response.destroy = () => { response.destroyed = true; };
      callback(response);
      if (fixture.body) response.emit('data', Buffer.from(fixture.body));
      response.emit('end');
    }));
  });
  const client = await clientFor(t, 'http://127.0.0.1');
  const operations = [
    () => client.copyPlaylistItem(PLAYLIST.id, 'fictional-output', 0),
    () => client.startPlaylist('fictional-output'),
  ];
  const valid = [{}, { headers: { 'content-length': '0', 'content-encoding': 'identity' } }];
  const invalid = [
    { body: 'fictional-private-204-body' }, { body: '{}' }, { body: ' ' }, { complete: false },
    { headers: { 'content-length': '1' } }, { headers: { 'content-length': '-1' } },
    { headers: { 'content-length': 'fictional-private-length' } },
    { headers: { 'content-length': String(MAX_BODY_BYTES + 1) } },
    { headers: { 'content-encoding': 'gzip' } }, { headers: { 'transfer-encoding': 'chunked' } },
  ];
  for (const operation of operations) {
    for (fixture of valid) assert.equal(await operation(), undefined);
    for (fixture of invalid) {
      await assert.rejects(operation(), expectError('BEEFWEB_INVALID_RESPONSE', 502, [
        'fictional-private-204-body', 'fictional-private-length',
      ]));
    }
  }
  assert.equal(requests, operations.length * (valid.length + invalid.length));
});

test('creation retains strict UTF-8, JSON, encoding and 2 MiB response limits', { timeout: 5000 }, async (t) => {
  const hidden = 'fictional-private-write-body';
  let mode = 'body';
  let body;
  const { address } = await fakeServer(t, (_request, response) => {
    if (mode === 'advertised') {
      response.writeHead(200, { 'Content-Length': MAX_BODY_BYTES + 1 });
      response.flushHeaders();
    } else if (mode === 'streamed') {
      response.write(Buffer.alloc(MAX_BODY_BYTES / 2, ' '));
      response.write(Buffer.alloc(MAX_BODY_BYTES / 2, ' '));
      response.end(' ');
    } else {
      if (mode === 'encoded') response.setHeader('Content-Encoding', 'gzip');
      response.end(body);
    }
  });
  const client = await clientFor(t, address);
  for (body of ['', `{${hidden}`, Buffer.from([0xc3, 0x28])]) {
    await assert.rejects(client.createOutputPlaylist(OUTPUT_TITLE), expectError('BEEFWEB_INVALID_RESPONSE', 502, [hidden]));
  }
  body = JSON.stringify({ ...PLAYLIST, title: OUTPUT_TITLE });
  for (mode of ['encoded', 'advertised', 'streamed']) {
    await assert.rejects(client.createOutputPlaylist(OUTPUT_TITLE), expectError('BEEFWEB_INVALID_RESPONSE', 502));
  }
  mode = 'body';
  body = Buffer.alloc(MAX_BODY_BYTES, ' ');
  body.write(JSON.stringify({ ...PLAYLIST, title: OUTPUT_TITLE }));
  assert.deepEqual(await client.createOutputPlaylist(OUTPUT_TITLE), {
    id: PLAYLIST.id, title: OUTPUT_TITLE, itemCount: PLAYLIST.itemCount, totalTime: PLAYLIST.totalTime,
  });
});

test('connection loss after accepting a write is uncertain, sanitized and never retried or rolled back', { timeout: 5000 }, async (t) => {
  const accepted = [];
  const { address } = await fakeServer(t, (request) => {
    request.resume();
    request.on('end', () => {
      accepted.push(request.url);
      request.socket.destroy();
    });
  });
  const client = await clientFor(t, address);
  const operations = [
    () => client.createOutputPlaylist(OUTPUT_TITLE),
    () => client.copyPlaylistItem(PLAYLIST.id, 'fictional-output', 4),
    () => client.startPlaylist('fictional-output'),
  ];
  for (const operation of operations) {
    await assert.rejects(operation(), expectError('BEEFWEB_UNREACHABLE', 502, [address, OUTPUT_TITLE, PLAYLIST.id]));
  }
  assert.deepEqual(accepted, [
    '/api/playlists/add', `/api/playlists/${PLAYLIST.id}/fictional-output/items/copy`,
    '/api/player/play/fictional-output/0',
  ]);
});

test('total deadlines also abort writes with missing headers or continuously streamed creation responses', { timeout: 5000 }, async (t) => {
  let requests = 0;
  const { address } = await fakeServer(t, (request, response) => {
    requests += 1;
    request.resume();
    if (request.url === '/api/playlists/add') {
      response.writeHead(200);
      response.write('{');
      const interval = setInterval(() => response.write(' '), 5);
      response.once('close', () => clearInterval(interval));
      t.after(() => clearInterval(interval));
    }
  });
  const client = await clientFor(t, address, { timeoutMs: 75 });
  for (const operation of [
    () => client.createOutputPlaylist(OUTPUT_TITLE),
    () => client.copyPlaylistItem(PLAYLIST.id, 'fictional-output', 0),
    () => client.startPlaylist('fictional-output'),
  ]) {
    await assert.rejects(operation(), expectError('BEEFWEB_TIMEOUT', 504));
  }
  assert.equal(requests, 3, 'Timeouts must never cause write retries');
});

test('dispose aborts all pending writes and forbids later reads or writes without rollback calls', { timeout: 5000 }, async (t) => {
  const accepted = [];
  let receivedAll;
  const all = new Promise((resolve) => { receivedAll = resolve; });
  const { address } = await fakeServer(t, (request) => {
    request.resume();
    request.on('end', () => {
      accepted.push(request.url);
      if (accepted.length === 3) receivedAll();
    });
  });
  const client = await clientFor(t, address, { timeoutMs: 2000 });
  const operations = [
    () => client.createOutputPlaylist(OUTPUT_TITLE),
    () => client.copyPlaylistItem(PLAYLIST.id, 'fictional-output', 0),
    () => client.startPlaylist('fictional-output'),
  ];
  const pending = operations.map((operation) => assert.rejects(operation(), expectError('CONNECTION_CLOSED', 409)));
  await all;
  client.dispose();
  client.dispose();
  await Promise.all(pending);
  for (const operation of [...operations, () => client.getPlaybackState(), () => client.getPlayQueue()]) {
    await assert.rejects(operation(), expectError('CONNECTION_CLOSED', 409));
  }
  assert.equal(accepted.length, 3, 'Disposal cannot undo accepted writes and must not send compensating requests');
});
