// Optional, dependency-free check: node scripts/browser-smoke.js "<path to Firefox>"
// Firefox's Remote Agent is loopback-only; port 0 is allocated by the OS.
// https://firefox-source-docs.mozilla.org/remote/Security.html
import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { urlToHttpOptions } from 'node:url';

const SUITE_TIMEOUT_MS = 90_000;
const COMMAND_TIMEOUT_MS = 10_000;
const PLAYER = { name: 'foobar2000', version: '1.6.18', pluginVersion: '0.10' };
const SOURCE_ID = 'smoke-source';
const CURRENT_ID = 'smoke-current';
const EMPTY_ID = 'smoke-empty';
const METADATA_QUERY = new URLSearchParams({ columns: ['$meta(artist)', '$meta(title)', '$meta(genre)', '%length_seconds%', '%path%'].join(',') }).toString();
const SOURCE_ITEMS_PATH = `/api/playlists/${SOURCE_ID}/items/0:7?${METADATA_QUERY}`;
const LARGE_ID = 'smoke-large';
// Only explicit fixture IDs/ranges/columns; new outputs are registered only by the fixture's create handler.
const ALLOWED_UPSTREAM_PATHS = new Set(['/api/player', '/api/playlists', '/api/playqueue', SOURCE_ITEMS_PATH,
  `/api/playlists/${LARGE_ID}/items/0:100?${METADATA_QUERY}`, `/api/playlists/${LARGE_ID}/items/100:1?${METADATA_QUERY}`,
  ...Array.from({ length: 7 }, (_, index) => `/api/playlists/${SOURCE_ID}/items/${index}:1?${METADATA_QUERY}`),
]);
const ALLOWED_UPSTREAM_WRITES = new Set(['/api/playlists/add']);
const allowedUpstream = (method, path) => method === 'GET' ? ALLOWED_UPSTREAM_PATHS.has(path) : method === 'POST' && ALLOWED_UPSTREAM_WRITES.has(path);
const SIMULATION_ROUTES = new Set(['/api/simulation', '/api/simulation/guests', '/api/simulation/next', '/api/simulation/reset']);
const APP_ROUTES = new Set(['/api/connect', '/api/playlists', '/api/source', '/api/disconnect', '/api/catalog', '/api/catalog/step', '/api/catalog/cancel',
  '/api/live', '/api/live/start', '/api/live/release',
  '/api/playback', '/api/playback/prepare', '/api/playback/start', '/api/playback/release', ...SIMULATION_ROUTES]);
const HOSTILE_TITLE = '</option><img src="/smoke-xss" onerror="globalThis.__mmSmokeXss=true"><script>globalThis.__mmSmokeXss=true</script>';
const HOSTILE_TRACK_TITLE = '</h4><img src="/smoke-xss-track" onerror="globalThis.__mmSmokeXss=true"><script>globalThis.__mmSmokeXss=true</script>';
const ARTISTS = ['Fictional Brass, Inc.', 'Fictional Night Trio'];
const GENRES = ['Fictional jazz', 'Fictional rock'];
const SOURCE_ITEMS = [
  [ARTISTS[0], HOSTILE_TRACK_TITLE, GENRES[0], '180.5'],
  [ARTISTS[1], 'Fictional midnight', GENRES[1], '210'],
  [ARTISTS[0], HOSTILE_TRACK_TITLE, GENRES[0], '190'],
  [ARTISTS[1], 'Fictional encore', GENRES[1], '200'],
  [ARTISTS[0], HOSTILE_TRACK_TITLE, GENRES[0], '180.5'],
  ['', '?', '', '?'],
  [ARTISTS[1], 'Fictional untagged genre', '?', '299.5'],
].map((columns, index) => ({ columns: [...columns, index === 5 ? '?' : `C:\\Fictional\\smoke-${index === 4 ? 0 : index}.flac`] }));

class SmokeFailure extends Error {}

function check(condition, message) {
  if (!condition) throw new SmokeFailure(message);
}

// Never propagate transport errors, assertion values, script expressions or browser logs.
function bounded(promise, milliseconds, message, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      if (error) rejectPromise(error instanceof SmokeFailure ? error : new SmokeFailure(message));
      else resolvePromise(value);
    };
    const aborted = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new SmokeFailure(message)), milliseconds);
    signal?.addEventListener('abort', aborted, { once: true });
    Promise.resolve(promise).then((value) => finish(null, value), (error) => finish(error));
    if (signal?.aborted) aborted();
  });
}

function trackServer(server, resources) {
  check(server instanceof http.Server, 'createApp() did not return a Node HTTP server.');
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  resources.servers.push({ server, sockets });
  return server;
}

async function listen(server, signal) {
  await bounded(new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectPromise);
      resolvePromise();
    });
  }), 5_000, 'A loopback test server could not start.', signal);
  return `http://127.0.0.1:${server.address().port}`;
}

function makeFixture(resources) {
  const credentials = {
    username: `fictional-${randomBytes(12).toString('hex')}`,
    password: ` fictional-${randomBytes(24).toString('hex')}:! `,
  };
  const authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
  const fixture = {
    credentials,
    wrongPassword: `wrong-${randomBytes(24).toString('hex')}`,
    forceUnauthorized: false,
    requests: [],
    unexpectedBody: false,
    outputCount: 0,
    outputs: new Map(),
    playbackState: 'stopped',
    activeItem: null,
    blockLargeFinal: null,
    playlists: [
      { id: CURRENT_ID, index: 0, title: 'Fictional current playlist', itemCount: 2, totalTime: 300, isCurrent: true },
      { id: SOURCE_ID, index: 1, title: HOSTILE_TITLE, itemCount: 7, totalTime: 1260.5, isCurrent: false },
      { id: EMPTY_ID, index: 2, title: 'Fictional empty playlist', itemCount: 0, totalTime: 0, isCurrent: false },
    ],
  };
  fixture.server = trackServer(http.createServer(async (request, response) => {
    const allowed = allowedUpstream(request.method, request.url);
    const authenticated = /^Basic [A-Za-z0-9+/]+=*$/u.test(request.headers.authorization ?? '');
    const authorized = request.headers.authorization === authorization && !fixture.forceUnauthorized;
    // Keep only categorical observations, never request headers or bodies.
    fixture.requests.push({ allowed, authenticated, authorized, method: request.method, path: allowed ? request.url : 'unexpected' });
    request.on('error', () => {});
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Cache-Control', 'no-store');
    if (!allowed) {
      response.writeHead(404).end('{}');
    } else if (!authorized) {
      response.setHeader('WWW-Authenticate', 'Basic realm="Fictional smoke fixture"');
      response.writeHead(401).end('{}');
    } else {
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const text = Buffer.concat(chunks).toString();
        if (request.method === 'GET' || request.url.startsWith('/api/player/play/')) fixture.unexpectedBody ||= text.length > 0;
        if (request.method === 'POST') {
          const body = text ? JSON.parse(text) : null;
          if (request.url === '/api/playlists/add') {
            check(body && /^MobMentality - [a-f0-9]{16}$/u.test(body.title) && body.setCurrent === false
              && Object.keys(body).length === 2, 'Unexpected fixture creation body.');
            const id = `smoke-output-${++fixture.outputCount}`;
            const output = { id, index: fixture.playlists.length, title: body.title, itemCount: 0, totalTime: 0, isCurrent: false };
            fixture.outputs.set(id, []);
            fixture.playlists.push(output);
            ALLOWED_UPSTREAM_WRITES.add(`/api/playlists/${SOURCE_ID}/${id}/items/copy`);
            ALLOWED_UPSTREAM_WRITES.add(`/api/player/play/${id}/0`);
            for (let count = 1; count <= 10; count += 1) ALLOWED_UPSTREAM_PATHS.add(`/api/playlists/${id}/items/0:${count}?${METADATA_QUERY}`);
            for (const range of ['1:2', '1:3', '2:2']) ALLOWED_UPSTREAM_PATHS.add(`/api/playlists/${id}/items/${range}?${METADATA_QUERY}`);
            response.end(JSON.stringify(output));
            return;
          }
          const copy = new RegExp(`^/api/playlists/${SOURCE_ID}/(smoke-output-[0-9]+)/items/copy$`, 'u').exec(request.url);
          const start = /^\/api\/player\/play\/(smoke-output-[0-9]+)\/0$/u.exec(request.url);
          if (copy && fixture.outputs.has(copy[1])) {
            check(body && Object.keys(body).length === 2 && body.targetIndex === -1 && Array.isArray(body.items)
              && body.items.length === 1 && Number.isInteger(body.items[0]) && body.items[0] >= 0 && body.items[0] < SOURCE_ITEMS.length,
            'Unexpected fixture copy body.');
            fixture.outputs.get(copy[1]).push(structuredClone(SOURCE_ITEMS[body.items[0]]));
            fixture.playlists.find((list) => list.id === copy[1]).itemCount += 1;
          } else if (start && fixture.outputs.has(start[1])) {
            check(body === null && fixture.outputs.get(start[1]).length > 0, 'Unexpected fixture Start body.');
            fixture.playbackState = 'playing';
            fixture.activeItem = { playlistId: start[1], index: 0 };
            fixture.expectedCurrent = start[1];
            for (const list of fixture.playlists) list.isCurrent = list.id === start[1];
          } else throw new SmokeFailure('Unrecognized fixture write.');
          response.writeHead(204).end();
          return;
        }
        let body;
        if (request.url === '/api/player') {
          const locating = fixture.playbackState === 'playing' && fixture.delayLocation;
          if (locating) fixture.delayLocation = false;
          body = { player: { info: PLAYER, playbackState: fixture.playbackState,
          activeItem: locating ? { playlistId: '', playlistIndex: -1, index: -1 } : fixture.activeItem,
          permissions: { changePlaylists: true }, options: [
            { id: 'playbackOrder', type: 'enum', value: 0, enumNames: ['Default', 'Shuffle (tracks)'] },
            { id: 'stopAfterCurrentTrack', type: 'bool', value: false },
          ] } };
        } else if (request.url === '/api/playlists') body = { playlists: fixture.playlists };
        else if (request.url === '/api/playqueue') body = { playQueue: [] };
        else {
          const match = /^\/api\/playlists\/([^/]+)\/items\/(\d+):(\d+)\?/u.exec(request.url);
          check(match, 'Unexpected fixture read.');
          const [, id, start, size] = match;
          const offset = Number(start);
          const items = id === SOURCE_ID ? SOURCE_ITEMS : id === LARGE_ID
            ? Array.from({ length: 101 }, (_, index) => ({ columns: ['Fictional artist', `Song ${index}`, 'Rock', '180', `C:\\Fictional\\large-${index}.flac`] }))
            : fixture.outputs.get(id);
          check(items, 'Unknown fixture playlist.');
          if (id === LARGE_ID && offset === 100) await fixture.blockLargeFinal;
          body = { playlistItems: { offset, totalCount: items.length, items: items.slice(offset, offset + Number(size)) } };
        }
        response.end(JSON.stringify(body));
      } catch {
        fixture.unexpectedBody = true;
        response.writeHead(500).end('{}');
      }
    }
  }), resources);
  return fixture;
}

function restrictBackendNetwork(fixtureOrigin) {
  const port = Number(new URL(fixtureOrigin).port);
  let blocked = false;
  const originals = [];
  const originalFetch = globalThis.fetch;
  const reject = () => {
    blocked = true;
    throw new SmokeFailure('An outbound request outside the read-only fixture was blocked.');
  };
  // This guards the real adapter, not a replacement for it. A regression must not
  // accidentally contact the host's real player (including the UI's default port).
  for (const transport of [http, https]) {
    for (const name of ['request', 'get']) {
      const original = transport[name];
      originals.push(() => { transport[name] = original; });
      transport[name] = function (...args) {
        let options;
        try {
          options = typeof args[0] === 'string' || args[0] instanceof URL
            ? { ...urlToHttpOptions(new URL(args[0])), ...(typeof args[1] === 'object' ? args[1] : {}) }
            : args[0];
          if (transport !== http || !options || (options.protocol ?? 'http:') !== 'http:'
            || (options.hostname ?? options.host) !== '127.0.0.1'
            || Number(options.port) !== port || !allowedUpstream(options.method ?? 'GET', options.path)
            || !/^Basic [A-Za-z0-9+/]+=*$/u.test(options.headers?.Authorization ?? options.headers?.authorization ?? '')) reject();
        } catch {
          reject();
        }
        return Reflect.apply(original, this, args);
      };
    }
  }
  // The current adapter uses node:http; deny alternate fetch-based egress too.
  globalThis.fetch = async () => reject();
  syncBuiltinESMExports();
  return {
    wasBlocked: () => blocked,
    restore() {
      for (const restore of originals) restore();
      globalThis.fetch = originalFetch;
      syncBuiltinESMExports();
    },
  };
}

async function launchFirefox(executable, resources, signal) {
  resources.profile = await mkdtemp(join(tmpdir(), 'mobmentality-firefox-smoke-'));
  const preferences = {
    'browser.startup.page': 0,
    'browser.startup.homepage': 'about:blank',
    'browser.startup.homepage_override.mstone': 'ignore',
    'browser.aboutwelcome.enabled': false,
    'browser.shell.checkDefaultBrowser': false,
    'browser.newtabpage.enabled': false,
    'browser.formfill.enable': false,
    'signon.rememberSignons': false,
    'network.proxy.type': 0,
    'network.captive-portal-service.enabled': false,
    'network.connectivity-service.enabled': false,
    'datareporting.policy.dataSubmissionEnabled': false,
    'datareporting.healthreport.uploadEnabled': false,
    'toolkit.telemetry.enabled': false,
    'app.update.auto': false,
  };
  await writeFile(join(resources.profile, 'user.js'), Object.entries(preferences)
    .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`).join('\n'));

  const child = spawn(executable, [
    '--headless', '--no-remote', '--profile', resources.profile,
    '--remote-debugging-port', '0', 'about:blank',
  ], {
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      MOZ_NO_REMOTE: '1',
      MOZ_AUTOMATION: '1',
      MOZ_CRASHREPORTER_DISABLE: '1',
      MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '0',
      MOZ_HEADLESS_WIDTH: '1280',
      MOZ_HEADLESS_HEIGHT: '900',
      MOZ_LOG: '',
      MOZ_LOG_FILE: '',
    },
  });
  resources.browser = child;
  resources.browserExited = new Promise((resolvePromise) => {
    child.once('exit', resolvePromise);
    child.once('error', resolvePromise);
  });
  const endpoint = new Promise((resolvePromise, rejectPromise) => {
    child.once('error', () => rejectPromise(new SmokeFailure('Firefox could not be launched.')));
    child.once('exit', () => rejectPromise(new SmokeFailure('Firefox exited before its BiDi listener was ready.')));
    for (const stream of [child.stdout, child.stderr]) {
      let buffer = '';
      let found = false;
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        if (found) return;
        buffer = (buffer + chunk).slice(-16_384);
        const match = /WebDriver BiDi listening on (ws:\/\/[^\s]+)[\r\n]/u.exec(buffer);
        if (!match) return;
        found = true;
        buffer = '';
        try {
          const url = new URL(match[1]);
          check(url.protocol === 'ws:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
            && Number(url.port) > 0 && !url.username && !url.password && !url.search && !url.hash
            && url.pathname === '/', 'Firefox reported an unexpected debugging endpoint.');
          // Firefox advertises the listener origin; session-less BiDi uses /session.
          url.pathname = '/session';
          resolvePromise(url.href);
        } catch {
          rejectPromise(new SmokeFailure('Firefox reported an unexpected debugging endpoint.'));
        }
      });
    }
  });
  return bounded(endpoint, 20_000, 'Firefox did not announce a loopback WebDriver BiDi endpoint in time.', signal);
}

class BiDi {
  constructor(endpoint, signal) {
    this.signal = signal;
    this.nextId = 0;
    this.pending = new Map();
    this.socket = new WebSocket(endpoint);
    this.closed = new Promise((resolvePromise) => this.socket.addEventListener('close', resolvePromise, { once: true }));
    this.opened = new Promise((resolvePromise, rejectPromise) => {
      this.socket.addEventListener('open', resolvePromise, { once: true });
      this.socket.addEventListener('error', () => rejectPromise(new SmokeFailure('Firefox BiDi could not connect.')), { once: true });
      this.socket.addEventListener('close', () => rejectPromise(new SmokeFailure('Firefox BiDi closed before connecting.')), { once: true });
    });
    this.socket.addEventListener('message', ({ data }) => {
      let message;
      try { message = JSON.parse(data); } catch { this.failPending(); return; }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      if (message.type === 'success') pending.resolve(message.result);
      else pending.reject(new SmokeFailure(`Firefox rejected the ${pending.method} command.`));
    });
    this.socket.addEventListener('error', () => this.failPending());
    this.socket.addEventListener('close', () => this.failPending());
  }

  failPending() {
    for (const pending of this.pending.values()) {
      pending.reject(new SmokeFailure('Firefox BiDi disconnected during a command.'));
    }
  }

  async command(method, params = {}, { timeout = COMMAND_TIMEOUT_MS, signal = this.signal } = {}) {
    check(this.socket.readyState === WebSocket.OPEN, 'Firefox BiDi is not connected.');
    signal?.throwIfAborted();
    const id = ++this.nextId;
    const response = new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(id, { method, resolve: resolvePromise, reject: rejectPromise });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
    try {
      return await bounded(response, timeout, `Firefox did not finish the ${method} command in time.`, signal);
    } finally {
      this.pending.delete(id);
    }
  }
}

function browserPage(bidi, context, signal) {
  async function evaluate(fn, ...args) {
    const response = await bidi.command('script.evaluate', {
      expression: `Promise.resolve((${fn.toString()})(...${JSON.stringify(args)})).then(value => JSON.stringify(value ?? null))`,
      target: { context },
      awaitPromise: true,
      resultOwnership: 'none',
    });
    check(response.type === 'success' && response.result?.type === 'string', 'A browser-side smoke check could not execute.');
    try { return JSON.parse(response.result.value); } catch { throw new SmokeFailure('A browser-side smoke check returned an invalid result.'); }
  }

  async function waitFor(fn, message, ...args) {
    const deadline = performance.now() + 8_000;
    while (performance.now() < deadline) {
      signal.throwIfAborted();
      if (await evaluate(fn, ...args)) return;
      await delay(75, undefined, { signal });
    }
    throw new SmokeFailure(message);
  }

  async function click(id) {
    const point = await evaluate((elementId) => {
      const element = document.getElementById(elementId);
      if (!element || element.matches(':disabled') || !element.checkVisibility()) return null;
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = element.getBoundingClientRect();
      return { x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) };
    }, id);
    check(point !== null, `The ${id} control was not available.`);
    await bidi.command('input.performActions', { context, actions: [{
      type: 'pointer', id: 'smoke-mouse', parameters: { pointerType: 'mouse' },
      actions: [
        { type: 'pointerMove', x: point.x, y: point.y, origin: 'viewport' },
        { type: 'pointerDown', button: 0 },
        { type: 'pointerUp', button: 0 },
      ],
    }] });
  }

  async function clickSelector(selector) {
    check(await evaluate((value) => {
      const control = document.querySelector(value);
      if (!control || control.matches(':disabled') || !control.checkVisibility()) return false;
      control.click();
      return true;
    }, selector), `The ${selector} control was not available.`);
  }

  async function fill(selector, value, event = 'input') {
    check(await evaluate((selector, value, event) => {
      const control = document.querySelector(selector);
      if (!control || control.matches(':disabled') || !control.checkVisibility()) return false;
      control.value = value;
      control.dispatchEvent(new Event(event, { bubbles: true }));
      return true;
    }, selector, value, event), `The ${selector} input was not available.`);
  }

  async function connect(address, username, password) {
    await evaluate((values) => {
      for (const [id, value] of Object.entries(values)) {
        const input = document.getElementById(id);
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      document.getElementById('password').focus();
      return true;
    }, { address, username, password });
    // Submit through the keyboard, exercising native form submission and preventDefault.
    await bidi.command('input.performActions', { context, actions: [{
      type: 'key', id: 'smoke-keyboard', actions: [
        { type: 'keyDown', value: '\uE007' },
        { type: 'keyUp', value: '\uE007' },
      ],
    }] });
    check(await evaluate(() => document.getElementById('username').value === ''
      && document.getElementById('password').value === ''), 'Submitting the connection form did not clear its credential fields.');
  }

  async function checkPrivateState() {
    check(await evaluate(async () => {
      if (localStorage.length !== 0 || sessionStorage.length !== 0 || document.cookie !== '') return false;
      if (typeof caches !== 'undefined' && (await caches.keys()).length !== 0) return false;
      if (typeof indexedDB.databases === 'function' && (await indexedDB.databases()).length !== 0) return false;
      return document.getElementById('username').value === '' && document.getElementById('password').value === '';
    }), 'Credentials were not cleared, or the app persisted browser storage.');
    const cookies = await bidi.command('storage.getCookies', { partition: { type: 'context', context } });
    check(cookies.cookies.length === 0, 'The isolated browser context contained persisted cookies.');
  }

  return { evaluate, waitFor, click, clickSelector, fill, connect, checkPrivateState };
}

function apiCount(observed, path) {
  return observed.api.filter((request) => request.path === path).length;
}

function same(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

async function readSimulationUi(page) {
  return page.evaluate(() => {
    const tastes = (root) => Object.fromEntries(['artists', 'genres'].map((kind) => [kind,
      [...root.querySelectorAll(`[data-preference-kind="${kind}"] .chip-label`)]
        .map((label) => label.firstChild.textContent),
    ]));
    const tracks = (id) => [...document.querySelectorAll(`#${id} > li[data-track-id]`)].map((item) => ({
      id: item.dataset.trackId,
      title: item.querySelector('.track-title').textContent,
      reason: item.querySelector('.track-reason')?.textContent ?? '',
    }));
    return {
      scenario: {
        groups: [...document.querySelectorAll('#groups > [data-group-id]')].map((group) => ({
          id: group.dataset.groupId,
          name: group.querySelector('[data-field="name"]').value,
          count: Number(group.querySelector('[data-field="count"]').value),
          ...tastes(group),
        })),
        host: tastes(document.getElementById('host-preferences')),
        settings: {
          policy: document.getElementById('policy').value,
          hostInfluence: Number(document.getElementById('host-influence').value),
          variety: Number(document.getElementById('variety').value),
        },
      },
      facts: Object.fromEntries([...document.querySelectorAll('#simulation-facts > div')]
        .map((row) => [row.querySelector('dt').textContent, row.querySelector('dd').textContent])),
      queue: tracks('queue-list'),
      history: tracks('history-list'),
    };
  });
}

async function waitApplied(page, message) {
  await page.waitFor(() => document.getElementById('simulator-panel').dataset.state === 'applied'
    && document.getElementById('simulator-panel').getAttribute('aria-busy') === 'false'
    && !document.getElementById('next-track-button').matches(':disabled')
    && document.getElementById('error-panel').hidden, message);
}

async function simulationAction(page, observed, button, path) {
  const count = apiCount(observed, path);
  await page.click(button);
  await waitApplied(page, `The ${button} action did not return to an applied, ready simulation.`);
  check(apiCount(observed, path) === count + 1, `The ${button} action did not send exactly one request.`);
  return readSimulationUi(page);
}

async function openDrawer(page, id) {
  if (!await page.evaluate((key) => document.getElementById(key).open, id)) await page.clickSelector(`#${id} > summary`);
}

async function openSource(page) {
  if (await page.evaluate(() => document.getElementById('source-picker').hidden)) await page.click('change-source');
}

async function loadCatalog(page, fixture, observed) {
  await openSource(page);
  const count = apiCount(observed, '/api/catalog');
  const upstreamCount = fixture.requests.length;
  await page.click('load-catalog-button');
  await waitApplied(page, 'Loading the fixture catalog did not produce a ready simulation.');
  check(apiCount(observed, '/api/catalog') === count + 1, 'Catalog loading did not send exactly one app request.');
  const reads = fixture.requests.slice(upstreamCount);
  check(same(reads.map((request) => request.path), ['/api/playlists', SOURCE_ITEMS_PATH, '/api/playlists'])
    && reads.every((request) => request.authorized), 'Catalog loading did not use only the authenticated fixed metadata page and source rechecks.');
  const view = await readSimulationUi(page);
  check(same(view.scenario, { groups: [], host: { artists: [], genres: [] },
    settings: { policy: 'democracy', hostInfluence: 20, variety: 50 } })
    && view.history.length === 0 && view.queue.length === 6
    && view.facts['Applied attendees'] === '0'
    && await page.evaluate(() => document.getElementById('quick-guests').childElementCount === 0),
  'Loading or reloading a catalog did not reset the scenario, roster and history.');
  await page.checkPrivateState();
  return view;
}

async function checkSimulatorCleared(page) {
  check(await page.evaluate(() => document.getElementById('simulator-panel').dataset.state === 'empty'
    && document.getElementById('catalog-details').hidden
    && ['catalog-counts', 'catalog-coverage', 'catalog-artists', 'catalog-genres', 'groups', 'quick-guests',
      'host-preferences', 'queue-list', 'history-list', 'simulation-facts', 'simulation-notices']
      .every((id) => document.getElementById(id).childElementCount === 0)
    && ['simulation-fields', 'generate-guests-button', 'apply-simulation-button', 'next-track-button', 'reset-simulation-button']
      .every((id) => document.getElementById(id).matches(':disabled'))),
  'Invalidation or disconnect left catalog, preferences, results or enabled simulation controls in the UI.');
}

async function checkLiteralTracks(page, historyExpected = false) {
  check(await page.evaluate((playlistTitle, trackTitle, historyExpected) => {
    const catalog = document.getElementById('catalog-status');
    const titles = [...document.querySelectorAll('#queue-list .track-title')];
    const history = [...document.querySelectorAll('#history-list .track-title')];
    return catalog.textContent.includes(playlistTitle) && catalog.childElementCount === 0
      && titles.some((title) => title.textContent === trackTitle)
      && (!historyExpected || history.some((title) => title.textContent === trackTitle))
      && [...titles, ...history, ...document.querySelectorAll('#queue-list .track-reason')]
        .every((node) => node.childElementCount === 0)
      && document.querySelector('#simulator-panel img, #simulator-panel script') === null
      && globalThis.__mmSmokeXss !== true;
  }, HOSTILE_TITLE, HOSTILE_TRACK_TITLE, historyExpected), 'Catalog or track titles/reasons were not rendered as literal text.');
}

async function addPreference(page, root, kind, value) {
  await page.fill(`${root} [data-preference-input="${kind}"]`, value);
  await page.clickSelector(`${root} [data-action="add-preference"][data-kind="${kind}"]`);
}

async function checkDraftBlocked(page, observed, applied) {
  const requests = observed.api.length;
  check(await page.evaluate(() => {
    const next = document.getElementById('next-track-button');
    const reset = document.getElementById('reset-simulation-button');
    if (document.getElementById('simulator-panel').dataset.state !== 'draft'
      || !next.matches(':disabled') || !reset.matches(':disabled')
      || !document.getElementById('generate-guests-button').disabled
      || document.querySelector('#quick-guests button:enabled')) return false;
    next.click();
    reset.click();
    return true;
  }), 'Unapplied scenario edits did not block Next and Restart.');
  const draft = await readSimulationUi(page);
  check(observed.api.length === requests && same(draft.queue, applied.queue)
    && same(draft.history, applied.history) && same(draft.facts, applied.facts),
  'Draft edits sent a request or changed applied results before Apply.');
}

async function advanceSimulation(page, observed) {
  await openDrawer(page, 'preview-tools');
  const before = await readSimulationUi(page);
  check(before.queue.length > 0, 'The simulator had no first preview track to advance.');
  const after = await simulationAction(page, observed, 'next-track-button', '/api/simulation/next');
  check(same(after.history.map((track) => track.id), [...before.history.map((track) => track.id), before.queue[0].id])
    && same(after.scenario, before.scenario), 'Simulate next did not append exactly the first preview track once, retaining the scenario.');
  return after;
}

async function exerciseQuickParty(page, observed, baseline) {
  const route = '/api/simulation';
  const count = apiCount(observed, route);
  await page.click('generate-guests-button');
  await page.waitFor(() => document.querySelectorAll('#quick-guests [data-attendance="outside"]').length === 3
    && !document.getElementById('generate-guests-button').disabled, 'The expected fictional roster did not appear outside.');
  check(apiCount(observed, route) === count && same(await readSimulationUi(page), baseline), 'Generating guests changed the applied scenario.');
  const id = await page.evaluate((genre) => [...document.querySelectorAll('#quick-guests > li')]
    .find((row) => row.querySelector('.field-help').textContent.includes(genre))?.dataset.guestId, GENRES[1]);
  check(Boolean(id), 'The fixture roster did not offer a contrasting genre.');
  const selector = `#quick-guests [data-guest-id="${id}"]`;
  const tastes = await page.evaluate((s) => document.querySelector(s + ' .field-help').textContent, selector);
  for (const [i, state] of ['here', 'outside', 'here', 'outside'].entries()) {
    await page.clickSelector(selector + ' button');
    await page.waitFor((s, state) => document.querySelector(s).dataset.attendance === state
      && !document.querySelector(s + ' button').disabled, 'One-click attendance did not settle.', selector, state);
    const view = await readSimulationUi(page);
    check(view.facts['Applied attendees'] === String(Number(baseline.facts['Applied attendees']) + Number(state === 'here'))
      && same(view.scenario, baseline.scenario) && same(view.history, baseline.history)
      && (state === 'here' || same(view.queue, baseline.queue)) && apiCount(observed, route) === count + i + 1,
    'An attendance click lost a manual group/setting, advanced history, or sent the wrong number of requests.');
    check(await page.evaluate((s, expected, shouldLock, title) => document.querySelector(s + ' .field-help').textContent === expected
      && document.getElementById('generate-guests-button').disabled === shouldLock
      && document.getElementById('quick-preview').textContent.includes(title), selector, tastes, state === 'here', view.queue[0].title),
    'A returning guest changed tastes, the active roster could be replaced, or the inline pick was stale.');
  }
}

async function exerciseSimulator(page, fixture, observed) {
  const initial = await loadCatalog(page, fixture, observed);
  check(await page.evaluate((artists, genres) => {
    const facts = (id) => Object.fromEntries([...document.querySelectorAll(`#${id} > div`)]
      .map((row) => [row.querySelector('dt').textContent, row.querySelector('dd').textContent]));
    const counts = facts('catalog-counts');
    const coverage = facts('catalog-coverage');
    return !document.getElementById('catalog-details').hidden
      && counts['Source entries'] === '7' && counts['Catalog tracks'] === '6'
      && counts['Duplicates collapsed'] === '1' && counts['Artist / genre values (full catalog)'] === '2 / 2' && counts['Playback-eligible tracks'] === '4'
      && coverage.Artist === '5 / 6 known · 1 missing' && coverage.Title === '5 / 6 known · 1 missing'
      && coverage.Genre === '4 / 6 known · 2 missing' && coverage.Duration === '5 / 6 known · 1 missing'
      && JSON.stringify([...document.querySelectorAll('#catalog-artists option')].map((option) => option.value)) === JSON.stringify(artists)
      && JSON.stringify([...document.querySelectorAll('#catalog-genres option')].map((option) => option.value)) === JSON.stringify(genres)
      && document.getElementById('queue-list').textContent.includes('Title not tagged')
      && document.getElementById('queue-list').textContent.includes('Artist not tagged')
      && document.getElementById('queue-list').textContent.includes('Duration not tagged');
  }, ARTISTS, GENRES), 'Catalog counts, missing-field coverage, duplicate handling or preference choices were incorrect.');
  await checkLiteralTracks(page);
  const upstreamCount = fixture.requests.length;
  const group = '#groups > [data-group-id]';
  await openDrawer(page, 'mix-tools');
  await openDrawer(page, 'taste-tools');
  await page.click('add-group-button');
  await page.fill(`${group} [data-field="name"]`, 'Fictional early guests');
  await page.fill(`${group} [data-field="count"]`, '4');
  await page.fill(`${group} [data-preference-input="artists"]`, ARTISTS[0]);
  const beforeInvalidApply = observed.api.length;
  await page.click('apply-simulation-button');
  check(await page.evaluate(() => document.querySelector('#groups [data-preference-input="artists"]').validity.customError)
    && observed.api.length === beforeInvalidApply, 'An unfinished preference was silently omitted or submitted instead of blocking Apply.');
  await page.clickSelector(`${group} [data-action="add-preference"][data-kind="artists"]`);
  await addPreference(page, group, 'genres', GENRES[0]);
  await checkDraftBlocked(page, observed, initial);
  const democracy = await simulationAction(page, observed, 'apply-simulation-button', '/api/simulation');
  check(democracy.facts['Applied policy'] === 'Democracy' && democracy.facts['Applied attendees'] === '4'
    && democracy.scenario.groups.length === 1 && democracy.scenario.groups[0].name === 'Fictional early guests'
    && democracy.scenario.groups[0].count === 4 && same(democracy.scenario.groups[0].artists, [ARTISTS[0]])
    && same(democracy.scenario.groups[0].genres, [GENRES[0]]) && democracy.history.length === 0
    && democracy.queue.length === 6 && democracy.queue[0].title === HOSTILE_TRACK_TITLE
    && democracy.queue.every((pick) => pick.reason.startsWith('Democracy crowd +')
      && pick.reason.includes('host +') && pick.reason.includes('variety -')),
  'Applying a group did not preserve whole-value tastes, attendee counts or explained Democracy picks.');
  const firstAdvance = await advanceSimulation(page, observed);
  await exerciseQuickParty(page, observed, firstAdvance);
  await checkLiteralTracks(page, true);

  await page.fill(`${group} [data-field="count"]`, '9');
  for (const kind of ['artists', 'genres']) {
    await page.clickSelector(`${group} [data-action="remove-preference"][data-kind="${kind}"][data-index="0"]`);
  }
  await addPreference(page, group, 'artists', ARTISTS[1]);
  await addPreference(page, group, 'genres', GENRES[1]);
  await addPreference(page, '#host-preferences', 'artists', ARTISTS[0]);
  await addPreference(page, '#host-preferences', 'genres', GENRES[0]);
  await page.fill('#policy', 'diplomacy', 'change');
  await page.fill('#host-influence', '35');
  await page.fill('#variety', '75');
  await checkDraftBlocked(page, observed, firstAdvance);
  const diplomacy = await simulationAction(page, observed, 'apply-simulation-button', '/api/simulation');
  check(diplomacy.facts['Applied policy'] === 'Diplomacy' && diplomacy.facts['Applied attendees'] === '9'
    && diplomacy.facts['Effective host influence'] === '35% (requested 35%)' && diplomacy.facts['Applied variety'] === '75%'
    && diplomacy.scenario.groups[0].count === 9 && same(diplomacy.scenario.groups[0].artists, [ARTISTS[1]])
    && same(diplomacy.scenario.groups[0].genres, [GENRES[1]])
    && same(diplomacy.scenario.host, { artists: [ARTISTS[0]], genres: [GENRES[0]] })
    && same(diplomacy.history, firstAdvance.history) && diplomacy.queue.length === 6
    && diplomacy.queue.every((pick) => pick.reason.startsWith('Diplomacy crowd +')
      && pick.reason.includes('(35% weight)') && pick.reason.includes('(75% setting)')),
  'Applying edited counts, tastes, host settings or Diplomacy lost history or displayed incorrect results.');
  const beforeLoss = await advanceSimulation(page, observed);
  const nextCount = apiCount(observed, '/api/simulation/next');
  // Lose only the successful response, not the mutation; no timeout, retry or fake server result.
  await page.evaluate(() => {
    const original = globalThis.fetch;
    globalThis.__mmSmokeLoss = { consumed: false, restored: false };
    globalThis.fetch = async function (...args) {
      if (args[0] !== '/api/simulation/next' || args[1]?.method !== 'POST') return Reflect.apply(original, this, args);
      globalThis.fetch = original;
      const response = await Reflect.apply(original, this, args);
      if (!response.ok) return response;
      await response.arrayBuffer();
      globalThis.__mmSmokeLoss.consumed = true;
      globalThis.__mmSmokeLoss.restored = globalThis.fetch === original;
      throw new TypeError('Synthetic lost simulation response');
    };
    return true;
  });
  await page.click('next-track-button');
  await page.waitFor(() => document.getElementById('simulator-panel').dataset.state === 'uncertain'
    && document.getElementById('simulator-panel').getAttribute('aria-busy') === 'false'
    && !document.getElementById('error-panel').hidden
    && !document.getElementById('apply-simulation-button').matches(':disabled'),
  'A lost mutation response did not leave an explicitly uncertain, recoverable simulation.');
  check(await page.evaluate(() => {
    const next = document.getElementById('next-track-button');
    const reset = document.getElementById('reset-simulation-button');
    const safe = globalThis.__mmSmokeLoss?.consumed === true && globalThis.__mmSmokeLoss?.restored === true
      && next.matches(':disabled') && reset.matches(':disabled')
      && !document.querySelector('#quick-guests button:enabled') && document.getElementById('quick-preview').hidden
      && document.getElementById('simulation-status').textContent.includes('unconfirmed');
    next.click();
    reset.click();
    delete globalThis.__mmSmokeLoss;
    return safe;
  }), 'The lost-response wrapper was not restored or uncertain actions remained enabled.');
  const uncertain = await readSimulationUi(page);
  check(uncertain.queue.length === 0 && uncertain.history.length === 0 && Object.keys(uncertain.facts).length === 0
    && same(uncertain.scenario, beforeLoss.scenario) && apiCount(observed, '/api/simulation/next') === nextCount + 1,
  'An uncertain response retained misleading results, discarded the draft or retried Next.');
  const recovered = await simulationAction(page, observed, 'apply-simulation-button', '/api/simulation');
  check(same(recovered.history.map((track) => track.id), [...beforeLoss.history.map((track) => track.id), beforeLoss.queue[0].id])
    && same(recovered.scenario, beforeLoss.scenario) && apiCount(observed, '/api/simulation/next') === nextCount + 1,
  'Apply did not recover the committed history without repeating the lost-response advance.');
  const restarted = await simulationAction(page, observed, 'reset-simulation-button', '/api/simulation/reset');
  check(restarted.history.length === 0 && same(restarted.scenario, recovered.scenario)
    && restarted.facts['Applied attendees'] === '9', 'Restart did not clear only history while retaining the applied group, tastes and policy.');
  await advanceSimulation(page, observed);
  await page.checkPrivateState();
  check(fixture.requests.length === upstreamCount, 'A simulation edit, Apply, Next, recovery or Restart contacted Beefweb.');

  await loadCatalog(page, fixture, observed);
  // Both changes keep the same source ID; the UI must honor catalogInvalidated, not just selectionCleared.
  const source = fixture.playlists.find((playlist) => playlist.id === SOURCE_ID);
  for (const field of ['itemCount', 'totalTime']) {
    const original = source[field];
    source[field] += 1;
    await openSource(page);
    await page.click('refresh-button');
    await page.waitFor(() => !document.getElementById('refresh-button').matches(':disabled')
      && document.getElementById('simulator-panel').dataset.state === 'empty'
      && document.getElementById('selected-summary').dataset.state === 'selected',
    `A source ${field} change did not invalidate the loaded simulator on refresh.`);
    await checkSimulatorCleared(page);
    source[field] = original;
    await page.click('refresh-button');
    await page.waitFor(() => !document.getElementById('refresh-button').matches(':disabled')
      && !document.getElementById('load-catalog-button').matches(':disabled'), 'Restoring the fixture source did not allow a fresh load.');
    await loadCatalog(page, fixture, observed);
  }
  await advanceSimulation(page, observed);
}

async function exercisePlayback(page, fixture, observed) {
  await openDrawer(page, 'playback-panel');
  const waitState = (expected) => page.waitFor((status) => document.getElementById('playback-panel').dataset.state === status
    && document.getElementById('playback-panel').getAttribute('aria-busy') === 'false', 'Playback state did not settle as expected.', expected);
  const starts = () => fixture.requests.filter((r) => r.method === 'POST' && r.path.startsWith('/api/player/play/')).length;
  await page.click('prepare-playback-button');
  await waitState('prepared');
  check(fixture.outputCount === 1 && starts() === 0 && fixture.playbackState === 'stopped', 'Preparing output started audio or failed to create a fresh playlist.');
  check(await page.evaluate(() => document.querySelectorAll('#playback-list > li').length === 4
    && document.getElementById('start-playback-button').matches(':disabled')
    && !document.getElementById('playback-confirm').checked && document.getElementById('live-start').disabled
    && document.querySelector('#playback-list img, #playback-list script') === null), 'The prepared list, confirmation gate or literal metadata rendering was incorrect.');
  await openDrawer(page, 'mix-tools');
  await page.fill('#variety', '40');
  check(await page.evaluate(() => document.getElementById('start-playback-button').matches(':disabled')), 'A draft edit left Start armed.');
  await simulationAction(page, observed, 'apply-simulation-button', '/api/simulation');
  await page.click('check-playback-button');
  await waitState('released');
  check(fixture.outputs.get('smoke-output-1').length === 4 && starts() === 0, 'Applying a scenario deleted prepared output or started audio.');
  await page.click('prepare-playback-button');
  await waitState('prepared');
  const ids = await page.evaluate(() => [...document.querySelectorAll('#playback-list > li')].map((item) => item.dataset.trackId));
  check(same(fixture.outputs.get('smoke-output-2'), ids.map((id) => SOURCE_ITEMS[Number(id.slice(6))])), 'Singleton copies did not preserve the reviewed ranking.');
  await page.click('playback-confirm');
  check(await page.evaluate(() => !document.getElementById('start-playback-button').matches(':disabled')), 'Explicit confirmation did not enable Start.');
  await page.evaluate(() => {
    const original = globalThis.fetch;
    globalThis.fetch = async function (...args) {
      if (args[0] !== '/api/playback/start') return Reflect.apply(original, this, args);
      globalThis.fetch = original;
      const response = await Reflect.apply(original, this, args);
      if (!response.ok) return response;
      await response.arrayBuffer();
      throw new TypeError('Synthetic lost Start response');
    };
  });
  await page.click('start-playback-button');
  await waitState('uncertain');
  check(starts() === 1 && fixture.playbackState === 'playing', 'The explicit Start did not occur exactly once.');
  await page.click('check-playback-button');
  await waitState('started');
  check(starts() === 1 && await page.evaluate(() => !document.getElementById('playback-confirm').checked
    && document.getElementById('start-playback-button').matches(':disabled')), 'Status recovery re-armed or repeated Start.');
  const count = fixture.requests.length;
  await page.click('release-playback-button');
  await waitState('released');
  check(fixture.requests.length === count && fixture.playbackState === 'playing' && fixture.outputs.size === 2,
    'Release sent a player command, stopped audio, or deleted output.');
  await page.checkPrivateState();
}

async function exerciseLive(page, fixture, observed) {
  const count = (path) => apiCount(observed, path);
  const selections = count('/api/source');
  const loads = count('/api/catalog');
  const writes = () => fixture.requests.filter((r) => r.method === 'POST').map((r) => r.path);
  const before = writes().length;
  await page.click('load-all-button');
  await waitApplied(page, 'Load ALL MUSIC did not select and load a catalog.');
  check(count('/api/source') === selections + 1 && count('/api/catalog') === loads + 1 && writes().length === before
    && await page.evaluate(() => document.getElementById('load-all-button').hidden
      && !document.getElementById('live-start').disabled && !document.getElementById('quick-guests').childElementCount),
  'The ALL MUSIC shortcut changed the player, required setup, or remained armed for reload.');
  check(await page.evaluate(() => document.getElementById('source-picker').hidden
    && ['mix-tools', 'preview-tools', 'playback-panel', 'live-info'].every((id) => !document.getElementById(id).open)
    && !document.getElementById('queue-list').checkVisibility() && !document.getElementById('live-release').checkVisibility()),
  'Loading did not collapse setup or separate the simulator from Live controls.');
  fixture.playbackState = 'stopped';
  fixture.activeItem = null;
  fixture.delayLocation = true;
  const applies = count('/api/simulation');
  await page.click('live-start');
  await page.waitFor(() => document.getElementById('live-panel').dataset.state === 'running'
    && !document.getElementById('generate-guests-button').disabled, 'One-click Live Party did not start.');
  const id = fixture.activeItem?.playlistId;
  const items = fixture.outputs.get(id);
  const copy = `/api/playlists/${SOURCE_ID}/${id}/items/copy`;
  check(same(writes().slice(before), ['/api/playlists/add', copy, copy, `/api/player/play/${id}/0`])
    && count('/api/simulation') === applies && items.length === 2 && fixture.playbackState === 'playing'
    && await page.evaluate((title) => document.getElementById('live-current').textContent.includes('Fictional midnight')
      && document.getElementById('live-next').textContent.includes(title) && !document.querySelector('#live-panel img, #live-panel script')
      && ['live-start', 'prepare-playback-button', 'load-catalog-button', 'playlist-select'].every((key) => document.getElementById(key).matches(':disabled')), HOSTILE_TRACK_TITLE),
  'Live did not start once with a literal, one-song buffer and competing actions locked.');
  await page.click('generate-guests-button');
  await page.waitFor(() => document.querySelector('#quick-guests [data-attendance="outside"] button:enabled') !== null,
    'Quick Party was locked during Live.');
  const guest = '#quick-guests > li:first-child';
  await page.clickSelector(guest + ' button');
  await waitApplied(page, 'Join did not apply during Live.');
  await openDrawer(page, 'mix-tools');
  await page.fill('#variety', '12');
  check(count('/api/simulation') === applies + 1, 'Slider input applied before release.');
  await page.fill('#variety', '12', 'change');
  await waitApplied(page, 'Live slider release did not apply.');
  await page.fill('#policy', 'diplomacy', 'change');
  await waitApplied(page, 'Live policy change did not apply.');
  check(count('/api/simulation') === applies + 3 && items.length === 2 && await page.evaluate((selector) =>
    document.querySelector(selector).dataset.attendance === 'here' && document.getElementById('variety').value === '12'
      && document.getElementById('policy').value === 'diplomacy', guest), 'Settings lost the guest or replaced buffered music.');
  async function advance(index) {
    const tick = fixture.pendingLive;
    check(typeof tick === 'function', 'The Live service did not schedule its next check.');
    fixture.pendingLive = null;
    fixture.activeItem.index = index;
    await tick();
    check(items.length === index + 2 && writes().at(-1) === copy, 'Live did not refill the next open slot.');
  }
  await advance(1);
  await page.waitFor((title) => document.getElementById('live-current').textContent.includes(title)
    && !document.getElementById('live-check').disabled, 'The browser did not automatically refresh Live status.', HOSTILE_TRACK_TITLE);
  await page.clickSelector(guest + ' button');
  await waitApplied(page, 'Leave did not apply during Live.');
  await advance(2);
  const requests = fixture.requests.length;
  await openDrawer(page, 'live-info');
  await page.click('live-check');
  await page.waitFor(() => document.getElementById('live-output').textContent.includes('4 entries')
    && !document.getElementById('live-release').disabled, 'Manual Live snapshot did not show the refill.');
  await openDrawer(page, 'taste-tools');
  await page.fill('#host-artists-input', ARTISTS[0]);
  await page.fill('#host-influence', '80', 'change');
  check(count('/api/simulation') === applies + 4 && await page.evaluate(() =>
    document.getElementById('simulator-panel').dataset.state === 'draft' && !document.getElementById('history-list').childElementCount),
  'Live submitted an unfinished manual draft or inserted audio in simulated history.');
  await page.click('live-release');
  await page.waitFor(() => document.getElementById('live-panel').dataset.state === 'released'
    && !document.getElementById('load-catalog-button').disabled, 'Release did not end Live and unlock the source.');
  check(!fixture.pendingLive && count('/api/live/start') === 1 && count('/api/live') >= 2 && count('/api/live/release') === 1
    && fixture.requests.length === requests && writes().length === before + 6 && fixture.playbackState === 'playing'
    && fixture.outputs.get(id)?.length === 4, 'Live repeated Start or Check/Release modified playback or removed the output.');
  await page.checkPrivateState();
}

async function exerciseCatalogCancellation(page, fixture, observed) {
  await openSource(page);
  fixture.playlists.push({ id: LARGE_ID, index: fixture.playlists.length, title: 'Fictional large catalog', itemCount: 101, totalTime: 0, isCurrent: false });
  await page.click('refresh-button');
  await page.waitFor(() => !document.getElementById('refresh-button').matches(':disabled'), 'Large source refresh did not finish.');
  async function choose(id) {
    await page.fill('#playlist-select', id, 'change');
    await page.click('select-source-button');
    await page.waitFor(() => !document.getElementById('load-catalog-button').matches(':disabled'), 'Explicit source selection did not finish.');
  }
  await choose(LARGE_ID);
  let release;
  fixture.blockLargeFinal = new Promise((resolve) => { release = resolve; });
  const cancels = apiCount(observed, '/api/catalog/cancel');
  await page.click('load-catalog-button');
  await page.waitFor(() => document.getElementById('catalog-progress').value === 100
    && !document.getElementById('cancel-catalog-button').matches(':disabled'), 'Incremental catalog progress/cancellation did not become available.');
  await page.click('cancel-catalog-button');
  release();
  fixture.blockLargeFinal = null;
  await page.waitFor(() => !document.getElementById('load-catalog-button').matches(':disabled')
    && document.getElementById('simulator-panel').dataset.state === 'empty', 'Cancellation did not discard the partial catalog.');
  check(apiCount(observed, '/api/catalog/cancel') === cancels + 1, 'Catalog cancellation was not sent exactly once.');
  await checkSimulatorCleared(page);
  await choose(SOURCE_ID);
  await loadCatalog(page, fixture, observed);
}

async function exerciseUi(bidi, appOrigin, fixtureOrigin, fixture, observed, signal) {
  const { context } = await bidi.command('browsingContext.create', { type: 'tab' });
  const page = browserPage(bidi, context, signal);
  await bidi.command('browsingContext.navigate', { context, url: `${appOrigin}/`, wait: 'complete' });
  const missingControls = await page.evaluate((ids) => ids.filter((id) => !document.getElementById(id)), [
    'load-catalog-button', 'catalog-status', 'catalog-details', 'catalog-counts', 'catalog-coverage',
    'catalog-artists', 'catalog-genres', 'simulator-panel', 'scenario-form', 'simulation-fields',
    'groups', 'add-group-button', 'host-preferences', 'policy', 'host-influence', 'variety', 'draft-status',
    'apply-simulation-button', 'simulation-status', 'simulation-facts', 'simulation-notices',
    'queue-list', 'history-list', 'next-track-button', 'reset-simulation-button',
  ]);
  check(missingControls.length === 0, `The simulator UI is missing controls: ${missingControls.map((id) => `#${id}`).join(', ')}.`);
  check(await page.evaluate(() => {
    const form = document.getElementById('scenario-form');
    const fields = document.getElementById('simulation-fields');
    return document.getElementById('apply-simulation-button').form === form && form.contains(fields)
      && ['groups', 'host-preferences', 'policy', 'host-influence', 'variety', 'apply-simulation-button']
        .every((id) => fields.contains(document.getElementById(id)));
  }), 'The simulator controls are outside #scenario-form or #simulation-fields; native Apply submission/locking cannot work.');
  await page.waitFor(() => {
    const button = document.getElementById('connect-button');
    return button && !button.matches(':disabled');
  }, 'The connection form did not become ready.');
  check(await page.evaluate(() => document.getElementById('password').type === 'password'
    && document.getElementById('password').autocomplete === 'off'
    && document.getElementById('username').autocomplete === 'off'
    && document.getElementById('connection-form').method === 'post'), 'The credential form did not use the expected safe controls.');
  await page.checkPrivateState();
  await checkSimulatorCleared(page);
  check(observed.api.length === 0 && fixture.requests.length === 0, 'Loading the UI unexpectedly contacted an API.');

  const waitConnected = () => page.waitFor(() => !document.getElementById('connection-details').hidden
    && !document.getElementById('disconnect-button').disabled, 'The connection test did not succeed.');
  const waitAuthError = () => page.waitFor(() => !document.getElementById('error-panel').hidden
    && /rejected.*credentials|credentials.*rejected/iu.test(document.getElementById('error-message').textContent)
    && !document.getElementById('connection-form').hidden
    && !document.getElementById('connect-button').matches(':disabled'), 'Wrong authentication did not reset the connection with a visible error.');
  const connect = (password = fixture.credentials.password) => page.connect(fixtureOrigin, fixture.credentials.username, password);

  await connect();
  await waitConnected();
  await page.checkPrivateState();
  check(await page.evaluate((player) => document.getElementById('player-name').textContent === player.name
    && document.getElementById('player-version').textContent === player.version
    && document.getElementById('plugin-version').textContent === player.pluginVersion, PLAYER), 'Connected player/version details were incorrect.');
  check(await page.evaluate((expected) => {
    const options = [...document.getElementById('playlist-select').options];
    return options.length === expected.length + 1 && expected.every((playlist) => {
      const option = options.find((item) => item.value === playlist.id);
      return option && option.textContent.includes(playlist.title)
        && option.textContent.includes(`${playlist.itemCount} entries`)
        && option.disabled === (playlist.itemCount === 0) && option.childElementCount === 0;
    });
  }, fixture.playlists), 'Playlist labels, entry counts or empty-playlist availability were incorrect.');

  const sourceRequests = apiCount(observed, '/api/source');
  let selections = 0;
  async function selectSource() {
    await page.fill('#playlist-select', SOURCE_ID, 'change');
    await delay(150, undefined, { signal });
    check(apiCount(observed, '/api/source') === sourceRequests + selections, 'Changing the dropdown implicitly selected a source.');
    await page.click('select-source-button');
    await page.waitFor((title) => document.getElementById('selected-summary').dataset.state === 'selected'
      && document.getElementById('source-status').textContent.includes(title)
      && !document.getElementById('load-catalog-button').matches(':disabled'), 'The explicit source selection was not shown.', HOSTILE_TITLE);
    selections += 1;
    check(apiCount(observed, '/api/source') === sourceRequests + selections, 'Selecting a source did not send exactly one request.');
  }
  await selectSource();
  check(await page.evaluate((title) => {
    const status = document.getElementById('source-status');
    return status.textContent.includes(title) && status.textContent.includes('7 entries')
      && status.childElementCount === 0 && globalThis.__mmSmokeXss !== true
      && document.querySelector('#playlist-select img, #playlist-select script, #selected-summary img, #selected-summary script') === null;
  }, HOSTILE_TITLE), 'A malicious-looking playlist label was not rendered as literal text.');
  await page.checkPrivateState();
  check(fixture.playlists.find((playlist) => playlist.isCurrent)?.id === CURRENT_ID,
    'Selecting the source changed the fake player’s current playlist.');
  check(apiCount(observed, '/api/catalog') === 0 && !fixture.requests.some((request) => request.path === SOURCE_ITEMS_PATH),
    'Selecting a source implicitly loaded catalog metadata.');
  await exerciseSimulator(page, fixture, observed);
  await exercisePlayback(page, fixture, observed);
  await exerciseCatalogCancellation(page, fixture, observed);
  selections += 2;

  await openSource(page);
  const originalPlaylists = fixture.playlists.map((playlist) => ({ ...playlist }));
  fixture.playlists = fixture.playlists.filter((playlist) => playlist.id !== SOURCE_ID)
    .map((playlist, index) => ({ ...playlist, index }));
  await page.click('refresh-button');
  await page.waitFor((removedId) => !document.getElementById('refresh-button').disabled
    && document.getElementById('selected-summary').dataset.state === 'empty'
    && /cleared/iu.test(document.getElementById('source-status').textContent)
    && ![...document.getElementById('playlist-select').options].some((option) => option.value === removedId),
  'Refreshing did not visibly clear the removed source.', SOURCE_ID);
  await checkSimulatorCleared(page);
  check(await page.evaluate(() => document.getElementById('load-catalog-button').matches(':disabled')),
    'Removing the source left catalog loading available.');
  await page.checkPrivateState();

  async function disconnect() {
    const upstreamCount = fixture.requests.length;
    await page.click('disconnect-button');
    await page.waitFor(() => !document.getElementById('connection-form').hidden
      && !document.getElementById('connect-button').matches(':disabled')
      && /^Disconnected/u.test(document.getElementById('connection-status').textContent), 'Disconnect did not clear the local connection.');
    check(await page.evaluate(() => document.getElementById('playlist-select').options.length === 1
      && document.getElementById('playlist-select').matches(':disabled')
      && document.getElementById('selected-summary').dataset.state === 'empty'
      && document.getElementById('connection-details').hidden
      && document.getElementById('load-catalog-button').matches(':disabled')), 'Disconnect left player or source data in the UI.');
    await checkSimulatorCleared(page);
    await page.checkPrivateState();
    check(fixture.requests.length === upstreamCount, 'Disconnect unexpectedly contacted Beefweb.');
  }

  await disconnect();
  await connect(fixture.wrongPassword);
  await waitAuthError();
  await page.checkPrivateState();
  check(fixture.requests.some((request) => !request.authorized), 'The fake server did not receive the wrong-authentication test.');

  fixture.playlists = originalPlaylists;
  await connect();
  await waitConnected();
  await selectSource();
  await loadCatalog(page, fixture, observed);
  await advanceSimulation(page, observed);
  fixture.forceUnauthorized = true;
  await openSource(page);
  await page.click('refresh-button');
  await waitAuthError();
  await page.checkPrivateState();
  check(await page.evaluate(() => document.getElementById('playlist-select').matches(':disabled')
    && document.getElementById('selected-summary').dataset.state === 'empty'
    && document.getElementById('load-catalog-button').matches(':disabled')), 'An authentication failure left a usable local session.');
  await checkSimulatorCleared(page);
  fixture.forceUnauthorized = false;

  fixture.playlists.find((playlist) => playlist.id === SOURCE_ID).title = 'All Music';
  await connect();
  await waitConnected();
  await exerciseLive(page, fixture, observed);
  await disconnect();
  check(observed.api.every((request) => request.valid), 'An app API request omitted required headers/Origin, used an unexpected route, or used the wrong method.');
  check([...APP_ROUTES].every((route) => apiCount(observed, route) > 0), 'Not every fixed app route was exercised.');
  check(observed.api.filter((request) => SIMULATION_ROUTES.has(request.path)).every((request) => request.localOnly),
    'A simulation route made an upstream request or did not finish.');
  check(apiCount(observed, '/api/source') === sourceRequests + 5,
    'The UI sent an unexpected number of source-selection requests.');
  check(observed.xssRequests === 0, 'A playlist or track label triggered an HTML resource request.');
  check(await page.evaluate(() => globalThis.__mmSmokeXss !== true), 'A playlist or track label executed as markup.');
  check(fixture.playlists.find((playlist) => playlist.isCurrent)?.id === (fixture.expectedCurrent ?? CURRENT_ID),
    'An action other than explicit Start changed the fake player’s current playlist.');
  check(fixture.requests.length > 0 && fixture.requests.every((request) => request.allowed && request.authenticated)
    && !fixture.unexpectedBody, 'An upstream request escaped the narrow authenticated fixture routes or supplied an unexpected body.');
  const exercised = new Set(fixture.requests.filter((request) => request.authorized).map((request) => request.path));
  check(['/api/player', '/api/playlists', SOURCE_ITEMS_PATH, '/api/playqueue', '/api/playlists/add'].every((path) => exercised.has(path)),
    'Required metadata and explicit playback endpoints were not exercised.');
}

async function stopBrowser(resources) {
  const child = resources.browser;
  const alive = () => child?.pid && child.exitCode === null && child.signalCode === null;
  if (alive() && resources.bidi?.socket.readyState === WebSocket.OPEN) {
    try { await resources.bidi.command('browser.close', {}, { timeout: 3_000, signal: null }); } catch { /* Fall back to the owned process tree. */ }
  }
  if (alive()) {
    try { await bounded(resources.browserExited, 3_000, 'Firefox did not exit.'); } catch {
      if (alive()) {
        if (process.platform === 'win32') {
          // Never kill by executable name: this PID and its descendants are ours.
          await bounded(new Promise((resolvePromise, rejectPromise) => {
            execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 },
              (error) => error && alive() ? rejectPromise(error) : resolvePromise());
          }), 6_000, 'The isolated Firefox process tree could not be stopped.');
        } else {
          try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
        await bounded(resources.browserExited, 3_000, 'The isolated Firefox process did not exit.');
      }
    }
  }
  if (resources.bidi) {
    resources.bidi.socket.close();
    await bounded(resources.bidi.closed, 2_000, 'The browser debugging connection did not close.');
  }
}

async function cleanup(resources) {
  const failures = [];
  try { await stopBrowser(resources); } catch { failures.push('isolated browser shutdown'); }
  for (const { server, sockets } of resources.servers.toReversed()) {
    try {
      await bounded(new Promise((resolvePromise) => {
        server.close(resolvePromise);
        server.closeAllConnections();
        for (const socket of sockets) socket.destroy();
      }), 3_000, 'A test HTTP server did not close.');
    } catch { failures.push('test server shutdown'); }
  }
  try { resources.network?.restore(); } catch { failures.push('network guard restoration'); }
  if (resources.profile) {
    try {
      await bounded(rm(resources.profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
        8_000, 'The temporary profile could not be removed.');
    } catch { failures.push('temporary profile removal'); }
  }
  return failures;
}

async function main() {
  const resources = { servers: [] };
  const controller = new AbortController();
  const signal = controller.signal;
  let phase = 'startup';
  let failure;
  const cancel = () => controller.abort(new SmokeFailure('Interrupted; cleanup requested.'));
  const unexpected = () => controller.abort(new SmokeFailure('Unexpected process error; details suppressed.'));
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  process.on('uncaughtException', unexpected);
  process.on('unhandledRejection', unexpected);
  const deadline = setTimeout(() => controller.abort(new SmokeFailure('The 90-second smoke-check deadline was exceeded.')), SUITE_TIMEOUT_MS);
  try {
    check(Number(process.versions.node.split('.')[0]) >= 24, 'This optional smoke check requires Node 24 or newer.');
    check(process.argv.length === 3, 'Usage: node scripts/browser-smoke.js "<path to Firefox>"');
    const executable = resolve(process.argv[2]);
    check((await stat(executable)).isFile(), 'The supplied Firefox executable was not found.');
    const fixture = makeFixture(resources);
    const fixtureOrigin = await listen(fixture.server, signal);
    resources.network = restrictBackendNetwork(fixtureOrigin);

    phase = 'local app startup';
    const module = await bounded(import(new URL('../src/server.js', import.meta.url)), 10_000,
      'src/server.js must be available and export async createApp() before this check can run.', signal);
    check(typeof module.createApp === 'function', 'src/server.js must export async createApp().');
    // Drive checks only between UI actions so the simulation-only upstream assertions remain exact.
    const scheduleLive = (fn) => {
      check(!fixture.pendingLive, 'The service scheduled overlapping Live checks.');
      fixture.pendingLive = fn;
      return () => { if (fixture.pendingLive === fn) fixture.pendingLive = null; };
    };
    const app = trackServer(await bounded(module.createApp({ scheduleLive }), 10_000, 'createApp() did not finish.', signal), resources);
    check(!app.listening, 'createApp() must return an unbound server for the isolated smoke check.');
    const observed = { api: [], xssRequests: 0 };
    app.on('request', (request, response) => {
      if (request.url?.startsWith('/smoke-xss')) observed.xssRequests += 1;
      if (!request.url?.startsWith('/api/')) return;
      const known = APP_ROUTES.has(request.url);
      const authenticated = request.url !== '/api/connect';
      const entry = {
        path: known ? request.url : 'unexpected',
        valid: known && request.headers['x-mobmentality-client'] === '1'
          && (authenticated ? typeof request.headers['x-mobmentality-session'] === 'string'
            && request.headers['x-mobmentality-session'].length > 0 : request.headers['x-mobmentality-session'] === undefined)
          && request.method === (['/api/playlists', '/api/playback', '/api/live', '/api/simulation/guests'].includes(request.url) ? 'GET' : 'POST')
          && (request.method === 'GET' || (request.headers['content-type'] === 'application/json'
            && request.headers.origin === `http://127.0.0.1:${app.address().port}`)),
      };
      observed.api.push(entry);
      if (SIMULATION_ROUTES.has(request.url)) {
        const upstreamCount = fixture.requests.length;
        entry.localOnly = false;
        response.once('finish', () => { entry.localOnly = fixture.requests.length === upstreamCount; });
      }
    });
    const appOrigin = await listen(app, signal);

    phase = 'Firefox BiDi setup';
    const endpoint = await launchFirefox(executable, resources, signal);
    resources.bidi = new BiDi(endpoint, signal);
    await bounded(resources.bidi.opened, 10_000, 'Firefox BiDi could not connect in time.', signal);
    await resources.bidi.command('session.new', { capabilities: { alwaysMatch: { browserName: 'firefox' } } });
    phase = 'browser UI checks';
    await exerciseUi(resources.bidi, appOrigin, fixtureOrigin, fixture, observed, signal);
    check(!resources.network.wasBlocked(), 'The backend attempted a request outside the read-only fixture.');
  } catch (error) {
    failure = resources.network?.wasBlocked()
      ? 'An outbound request outside the read-only fixture was blocked.'
      : error instanceof SmokeFailure ? error.message : `Unexpected failure during ${phase}; details suppressed.`;
  } finally {
    clearTimeout(deadline);
    controller.abort(new SmokeFailure('Smoke check finished.'));
    const cleanupFailures = await cleanup(resources);
    if (cleanupFailures.length) failure = `${failure ? `${failure} ` : ''}Cleanup incomplete: ${cleanupFailures.join(', ')}.`;
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    process.removeListener('uncaughtException', unexpected);
    process.removeListener('unhandledRejection', unexpected);
  }
  const exitCode = failure ? 1 : 0;
  const message = failure
    ? `FAIL: Firefox browser smoke — ${failure}\n`
    : 'PASS: Firefox browser smoke — connection/source; catalog counts, choices and literal labels; draft/apply policies and preferences; exact single-step history, restart and lost-response recovery; reload/count/duration/removal invalidation; auth/disconnect cleanup and empty storage; progress/cancellation; fixed prepare/confirm/Start, lost-response recovery and release; ALL MUSIC shortcut, Live start, attendance, settings, refill, status and release; narrow authenticated fixture-only upstream routes.\n';
  // Cleanup is complete; do not let an unexpected timer in the imported app hang this optional command.
  await new Promise((resolvePromise) => (failure ? process.stderr : process.stdout).write(message, resolvePromise));
  process.exit(exitCode);
}

await main();
