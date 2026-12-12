import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { BeefwebError, createBeefwebClient } from './beefweb.js';
import { CatalogError, createCatalogLoad } from './catalog.js';
import { PlaybackError, createPlaybackController } from './playback.js';
import { createLiveParty } from './live-party.js';
import { generateGuests } from './quick-party.js';
import { SimulationError, buildSimulation } from './simulator.js';

const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const BODY_LIMIT = 8192;
const SCENARIO_BODY_LIMIT = 64 * 1024;
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendJson(response, status, value) {
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function expiredSession() {
  return new AppError(401, 'SESSION_EXPIRED', 'This app session has ended. Connect again.');
}

function readJson(request, limit = BODY_LIMIT) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    request.resume();
    throw new AppError(415, 'INVALID_REQUEST', 'Send a JSON request.');
  }
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    const finish = (error, value) => {
      request.removeListener('data', onData);
      request.removeListener('end', onEnd);
      request.removeListener('aborted', onAborted);
      request.removeListener('error', onAborted);
      chunks.length = 0;
      if (error) {
        request.resume();
        reject(error);
      } else resolve(value);
    };
    const onAborted = () => finish(new AppError(400, 'INVALID_REQUEST', 'The request was interrupted.'));
    const onData = (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) {
        finish(new AppError(413, 'INVALID_REQUEST', 'The request is too large.'));
      } else chunks.push(chunk);
    };
    const onEnd = () => {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        const value = JSON.parse(text);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        finish(null, value);
      } catch {
        finish(new AppError(400, 'INVALID_REQUEST', 'Send a valid JSON object.'));
      }
    };
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('aborted', onAborted);
    request.once('error', onAborted);
  });
}

function scheduleLiveCheck(callback) {
  const timer = setTimeout(callback, 3000);
  timer.unref();
  return () => clearTimeout(timer);
}

export async function createApp({
  createClient = createBeefwebClient,
  scheduleLive = scheduleLiveCheck,
  sessionTtlMs = IDLE_TIMEOUT_MS,
  maxSessions = 16,
  now = Date.now,
} = {}) {
  const assets = new Map(await Promise.all([
    ['/', 'index.html', 'text/html; charset=utf-8'],
    ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
    ['/styles.css', 'styles.css', 'text/css; charset=utf-8'],
  ].map(async ([route, file, type]) => [route, {
    body: await readFile(new URL(`../web/${file}`, import.meta.url)), type,
  }])));
  const sessions = new Map();
  let connecting = 0;
  // One controller across the local service also prevents competing hostname aliases/tabs.
  let playbackOwner = null;

  function requireFreePlayer(session) {
    if (playbackOwner && playbackOwner !== session) {
      throw new AppError(409, 'PLAYBACK_OWNED', 'Another tab holds playback control. Release it there or wait for its session to end.');
    }
    if (playbackOwner) {
      throw new AppError(409, 'PLAYBACK_RELEASE_REQUIRED', 'Release the existing playback mode and wait for any pending command to finish first.');
    }
  }

  function dropIdleLease(session) {
    // A simulation update releases only fixed playback. Neither mode can acquire the
    // player while a released Start or background copy is still settling.
    if (playbackOwner !== session || session.busy || session.live?.busy) return;
    if (session.playback && session.playback.snapshot().status !== 'released') return;
    if (session.live && !['released', 'yielded'].includes(session.live.snapshot().status)) return;
    playbackOwner = null;
  }

  function releasePlayback(session) {
    session.playback?.release();
    dropIdleLease(session);
  }

  function releaseLive(session) {
    session.cancelLiveCheck?.();
    session.cancelLiveCheck = null;
    session.live?.release();
    dropIdleLease(session);
  }

  function liveSnapshot(session) {
    return session.live?.snapshot() ?? {
      status: 'none', message: 'Live Party has not started.', playlist: null, current: null, next: null, playedCount: 0,
    };
  }

  function scheduleNextCheck(token, session, live) {
    if (session.live !== live || live.snapshot().status !== 'running' || playbackOwner !== session) return;
    session.cancelLiveCheck = scheduleLive(async () => {
      if (session.live !== live || sessions.get(token) !== session || playbackOwner !== session) return;
      session.cancelLiveCheck = null;
      // Unlike an authenticated status request, a timer must never prolong a session.
      if (session.expiresAt <= now()) return forget(token);
      try {
        await live.tick();
      } catch (error) {
        // The controller has already recorded a sanitized terminal snapshot. No retries.
        if (error instanceof BeefwebError && error.code === 'BEEFWEB_AUTHENTICATION_FAILED') forget(token);
        return;
      } finally {
        dropIdleLease(session);
      }
      scheduleNextCheck(token, session, live);
    });
  }

  function playbackSnapshot(session) {
    return session.playback?.snapshot() ?? {
      status: 'none', playlist: null, tracks: [], message: 'No output prepared. Simulation does not control playback.',
    };
  }

  function clearSimulation(session) {
    const invalidated = Boolean(session.catalog || session.simulation || session.catalogLoad);
    session.catalogLoad?.loader.cancel();
    session.catalogLoad = null;
    session.catalogId = null;
    session.catalog = null;
    session.simulation = null;
    releaseLive(session);
    releasePlayback(session);
    return invalidated;
  }

  async function advanceCatalog(session, load) {
    try {
      const result = await load.loader.next();
      if (session.catalogLoad !== load) throw new CatalogError('CATALOG_CANCELLED');
      if (!result.done) return { loading: { id: load.id, ...result.progress, maxEntries: 100000 } };
      const catalog = result.catalog;
      const simulation = buildSimulation(catalog.tracks, {});
      session.catalogLoad = null;
      session.catalogId = load.id;
      session.catalog = catalog;
      session.simulation = simulation;
      session.selectedPlaylist = catalog.source;
      return { catalog: catalog.summary, simulation, selectedPlaylist: catalog.source, loading: null, loadId: load.id };
    } catch (error) {
      load.loader.cancel();
      if (session.catalogLoad === load) session.catalogLoad = null;
      throw error;
    }
  }

  function requireCatalog(session) {
    if (!session.catalog) {
      throw new AppError(409, 'CATALOG_REQUIRED', 'Load tracks from the selected source before simulating.');
    }
    return session.catalog;
  }

  function forget(token) {
    const session = sessions.get(token);
    if (!session) return;
    sessions.delete(token);
    session.client.dispose();
    session.playlists = [];
    session.selectedPlaylist = null;
    clearSimulation(session);
  }

  function sweep() {
    for (const [token, session] of sessions) {
      if (session.expiresAt <= now()) forget(token);
      else if (session.catalogLoad?.expiresAt <= now()) clearSimulation(session);
    }
  }

  function sessionFor(request) {
    const token = request.headers['x-mobmentality-session'];
    const session = typeof token === 'string' ? sessions.get(token) : undefined;
    // Reading a POST body can cross the idle deadline after the request-level sweep.
    if (!session || session.expiresAt <= now()) {
      forget(token);
      throw expiredSession();
    }
    session.expiresAt = now() + sessionTtlMs;
    return { token, session };
  }

  async function withSession(request, action) {
    const { token, session } = sessionFor(request);
    if (session.busy) throw new AppError(409, 'REQUEST_IN_PROGRESS', 'Wait for the current request to finish.');
    session.busy = true;
    try {
      const result = await action(session);
      // A disconnect or idle expiry during an upstream read must not revive the session.
      if (sessions.get(token) !== session || session.expiresAt <= now()) {
        clearSimulation(session);
        forget(token);
        throw expiredSession();
      }
      return result;
    } catch (error) {
      if (error instanceof BeefwebError && error.code === 'BEEFWEB_AUTHENTICATION_FAILED') forget(token);
      if (sessions.get(token) !== session && error.code !== 'BEEFWEB_AUTHENTICATION_FAILED') throw expiredSession();
      throw error;
    } finally {
      session.busy = false;
      dropIdleLease(session);
    }
  }

  async function updatePlaylists(session) {
    const playlists = await session.client.getPlaylists();
    const previousId = session.selectedPlaylist?.id;
    const selectedPlaylist = playlists.find((playlist) => playlist.id === previousId && playlist.itemCount > 0) ?? null;
    const loaded = session.catalog?.source;
    const catalogInvalidated = loaded && (!selectedPlaylist || loaded.id !== selectedPlaylist.id
      || loaded.itemCount !== selectedPlaylist.itemCount || loaded.totalTime !== selectedPlaylist.totalTime)
      ? clearSimulation(session) : false;
    session.playlists = playlists;
    session.selectedPlaylist = selectedPlaylist;
    return { playlists, selectedPlaylist, selectionCleared: previousId !== undefined && selectedPlaylist === null, catalogInvalidated };
  }

  async function connect(request, response) {
    const credentials = await readJson(request);
    if (sessions.size + connecting >= maxSessions) {
      throw new AppError(429, 'SESSION_LIMIT', 'Too many temporary sessions. Disconnect an existing session or wait for idle expiry.');
    }
    connecting += 1;
    let client;
    let connected = false;
    let abandoned = false;
    const onClose = () => {
      if (!response.writableEnded) {
        abandoned = true;
        client?.dispose();
      }
    };
    response.once('close', onClose);
    try {
      const pending = createClient({
        address: credentials.address,
        username: credentials.username,
        password: credentials.password,
      });
      credentials.username = credentials.password = undefined;
      client = await pending;
      if (abandoned) return;
      const [player, playlists] = await Promise.all([client.getPlayer(), client.getPlaylists()]);
      if (abandoned) return;
      const sessionToken = randomBytes(32).toString('hex');
      sessions.set(sessionToken, {
        client, playlists, selectedPlaylist: null, catalog: null, simulation: null,
        catalogLoad: null, catalogId: null, playback: null, live: null, cancelLiveCheck: null,
        busy: false, expiresAt: now() + sessionTtlMs,
      });
      connected = true;
      sendJson(response, 200, {
        sessionToken,
        connection: { address: client.address, player },
        playlists,
        selectedPlaylist: null,
        idleTimeoutSeconds: Math.ceil(sessionTtlMs / 1000),
      });
    } finally {
      credentials.username = credentials.password = undefined;
      connecting -= 1;
      response.removeListener('close', onClose);
      if (!connected) client?.dispose();
    }
  }

  const server = http.createServer(async (request, response) => {
    let startingLive;
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
    try {
      sweep();
      const origin = `http://127.0.0.1:${server.address().port}`;
      // Exact Host checking prevents a rebinding domain from reading this host-only service.
      if (request.headers.host !== new URL(origin).host
        || (request.headers.origin !== undefined && request.headers.origin !== origin)) {
        throw new AppError(403, 'LOCAL_ACCESS_ONLY', 'Open the host console at its printed loopback address.');
      }
      const route = request.url;
      const asset = assets.get(route);
      if (asset && request.method === 'GET') {
        response.writeHead(200, { 'Content-Type': asset.type });
        response.end(asset.body);
        return;
      }
      if (!route?.startsWith('/api/')) throw new AppError(404, 'NOT_FOUND', 'Not found.');
      // A custom header blocks cross-site simple requests; JSON mutations also require Origin.
      if (request.headers['x-mobmentality-client'] !== '1'
        || (request.method !== 'GET' && request.headers.origin !== origin)) {
        throw new AppError(403, 'LOCAL_ACCESS_ONLY', 'Use the local host console for this request.');
      }
      if (route === '/api/connect' && request.method === 'POST') {
        await connect(request, response);
      } else if (route === '/api/playlists' && request.method === 'GET') {
        sendJson(response, 200, await withSession(request, updatePlaylists));
      } else if (route === '/api/source' && request.method === 'POST') {
        const { playlistId } = await readJson(request);
        if (typeof playlistId !== 'string' || playlistId.length === 0 || playlistId.length > 256) {
          throw new AppError(400, 'INVALID_REQUEST', 'Choose a valid playlist.');
        }
        const result = await withSession(request, async (session) => {
          const refreshed = await updatePlaylists(session);
          const selectedPlaylist = session.playlists.find((playlist) => playlist.id === playlistId);
          if (!selectedPlaylist) throw new AppError(409, 'PLAYLIST_MISSING', 'That playlist is no longer available. Refresh the list.');
          if (selectedPlaylist.itemCount === 0) throw new AppError(409, 'EMPTY_PLAYLIST', 'Choose a playlist containing at least one entry.');
          const changed = session.selectedPlaylist?.id !== selectedPlaylist.id;
          const catalogInvalidated = (changed ? clearSimulation(session) : false) || refreshed.catalogInvalidated;
          session.selectedPlaylist = selectedPlaylist;
          return { selectedPlaylist, catalogInvalidated };
        });
        sendJson(response, 200, result);
      } else if (route === '/api/catalog' && request.method === 'POST') {
        await readJson(request);
        sendJson(response, 200, await withSession(request, async (session) => {
          // A failed reload must not leave an old catalog looking current.
          clearSimulation(session);
          const load = {
            id: randomBytes(16).toString('hex'), expiresAt: now() + 300000,
            loader: createCatalogLoad(session.client, session.selectedPlaylist),
          };
          session.catalogLoad = load;
          return advanceCatalog(session, load);
        }));
      } else if (route === '/api/catalog/step' && request.method === 'POST') {
        const { loadId } = await readJson(request);
        sendJson(response, 200, await withSession(request, (session) => {
          const load = session.catalogLoad;
          if (!load || load.id !== loadId) throw new CatalogError('CATALOG_CANCELLED');
          return advanceCatalog(session, load);
        }));
      } else if (route === '/api/catalog/cancel' && request.method === 'POST') {
        const { loadId } = await readJson(request);
        if (typeof loadId !== 'string' || !/^[a-f0-9]{32}$/u.test(loadId)) {
          throw new AppError(400, 'INVALID_REQUEST', 'Supply a valid catalog load identifier.');
        }
        const { session } = sessionFor(request);
        // Cancellation is permitted while the last bounded upstream read is in flight.
        if (session.catalogLoad?.id === loadId || session.catalogId === loadId) clearSimulation(session);
        else if (session.catalogLoad) throw new CatalogError('CATALOG_CANCELLED');
        sendJson(response, 200, { cancelled: true });
      } else if (route === '/api/simulation/guests' && request.method === 'GET') {
        sendJson(response, 200, await withSession(request, (session) => ({
          guests: generateGuests(requireCatalog(session).tracks),
        })));
      } else if (route === '/api/simulation' && request.method === 'POST') {
        const scenario = await readJson(request, SCENARIO_BODY_LIMIT);
        sendJson(response, 200, await withSession(request, (session) => {
          const catalog = requireCatalog(session);
          const history = session.simulation.history.map((track) => track.id);
          const simulation = buildSimulation(catalog.tracks, scenario, history);
          releasePlayback(session);
          session.simulation = simulation;
          return { simulation };
        }));
      } else if ((route === '/api/simulation/next' || route === '/api/simulation/reset') && request.method === 'POST') {
        await readJson(request);
        sendJson(response, 200, await withSession(request, (session) => {
          const catalog = requireCatalog(session);
          const current = session.simulation;
          let history = [];
          if (route === '/api/simulation/next') {
            const first = current.queue[0];
            if (!first) throw new AppError(409, 'NO_CANDIDATES', 'There are no tracks to simulate. Load another source.');
            history = [...current.history.map((track) => track.id), first.track.id].slice(-50);
          }
          const simulation = buildSimulation(catalog.tracks, current.scenario, history);
          releasePlayback(session);
          session.simulation = simulation;
          return { simulation };
        }));
      } else if (route === '/api/live' && request.method === 'GET') {
        sendJson(response, 200, { live: liveSnapshot(sessionFor(request).session) });
      } else if (route === '/api/live/release' && request.method === 'POST') {
        await readJson(request);
        const { session } = sessionFor(request);
        releaseLive(session);
        sendJson(response, 200, { live: liveSnapshot(session) });
      } else if (route === '/api/live/start' && request.method === 'POST') {
        const { confirm } = await readJson(request);
        if (confirm !== true) throw new AppError(400, 'PLAYBACK_CONFIRMATION_REQUIRED', 'Choose Start Live Party to explicitly start real audio.');
        sendJson(response, 200, await withSession(request, async (session) => {
          const catalog = requireCatalog(session);
          requireFreePlayer(session);
          const token = request.headers['x-mobmentality-session'];
          const live = createLiveParty(session.client, catalog, {
            getScenario: () => session.simulation.scenario,
            isActive: () => sessions.get(token) === session && session.live === live
              && playbackOwner === session && session.expiresAt > now(),
          });
          session.live = live;
          startingLive = live;
          playbackOwner = session;
          const started = await live.start();
          scheduleNextCheck(token, session, live);
          return { live: started };
        }));
      } else if (route === '/api/playback' && request.method === 'GET') {
        const { session } = sessionFor(request);
        sendJson(response, 200, { playback: playbackSnapshot(session) });
      } else if (route === '/api/playback/release' && request.method === 'POST') {
        await readJson(request);
        const { session } = sessionFor(request);
        releasePlayback(session);
        const playback = session.playback ? playbackSnapshot(session) : {
          status: 'released', playlist: null, tracks: [], message: 'Control released. No player command was sent.',
        };
        sendJson(response, 200, { playback });
      } else if (route === '/api/playback/prepare' && request.method === 'POST') {
        await readJson(request);
        sendJson(response, 200, await withSession(request, async (session) => {
          const catalog = requireCatalog(session);
          requireFreePlayer(session);
          const eligible = catalog.tracks.filter((track) => catalog.references.get(track.id)?.playable);
          if (eligible.length === 0) throw new PlaybackError('PLAYBACK_NO_TRACKS');
          const plan = buildSimulation(eligible, session.simulation.scenario, session.simulation.history.map((track) => track.id));
          const token = request.headers['x-mobmentality-session'];
          playbackOwner = session;
          session.playback = createPlaybackController(session.client, {
            isActive: () => sessions.get(token) === session && playbackOwner === session && session.expiresAt > now(),
          });
          return { playback: await session.playback.prepare(catalog, plan.queue) };
        }));
      } else if (route === '/api/playback/start' && request.method === 'POST') {
        const { confirm } = await readJson(request);
        if (confirm !== true) throw new AppError(400, 'PLAYBACK_CONFIRMATION_REQUIRED', 'Review the prepared list and explicitly confirm real playback.');
        sendJson(response, 200, await withSession(request, async (session) => {
          if (playbackOwner !== session || !session.playback) throw new PlaybackError('PLAYBACK_NOT_PREPARED');
          return { playback: await session.playback.start() };
        }));
      } else if (route === '/api/disconnect' && request.method === 'POST') {
        await readJson(request);
        forget(request.headers['x-mobmentality-session']);
        sendJson(response, 200, { disconnected: true });
      } else {
        throw new AppError(404, 'NOT_FOUND', 'This endpoint does not exist.');
      }
    } catch (error) {
      const safe = error instanceof AppError || error instanceof BeefwebError
        || error instanceof CatalogError || error instanceof SimulationError || error instanceof PlaybackError
        ? error : new AppError(500, 'INTERNAL_ERROR', 'The local service could not complete the request.');
      const result = { error: { code: safe.code, message: safe.message } };
      // Return the controller's terminal outcome with this Start failure. A
      // lost browser response is different: it still requires a status check.
      const snapshot = startingLive?.snapshot();
      if (safe.status !== 401 && ['yielded', 'uncertain'].includes(snapshot?.status)) result.live = snapshot;
      sendJson(response, safe.status, result);
    }
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 1000;
  const sweeper = setInterval(sweep, Math.min(sessionTtlMs, 60_000));
  sweeper.unref();
  server.once('close', () => {
    clearInterval(sweeper);
    for (const token of sessions.keys()) forget(token);
  });
  return server;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node src/server.js [--port 3210]');
    return;
  }
  if (args.length !== 0 && (args.length !== 2 || args[0] !== '--port' || !/^\d+$/u.test(args[1]))) {
    throw new Error('Use --port followed by a number between 1 and 65535.');
  }
  const port = args.length ? Number(args[1]) : 3210;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Choose a port between 1 and 65535.');
  const server = await createApp();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  console.log(`MobMentality host console: http://127.0.0.1:${port}`);
  console.log('Preview by default. Start Live Party or confirm a prepared list to play audio. Credentials stay in memory. Press Ctrl+C to exit.');
  const stop = () => { server.close(); server.closeAllConnections(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Unable to start. Check that the port is valid and available; use --help for usage.');
    process.exitCode = 1;
  });
}
