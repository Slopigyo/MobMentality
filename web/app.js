const ui = Object.fromEntries(
  [
    "connection-form", "connection-fields", "address", "username", "password",
    "connect-button", "connection-indicator", "connection-status", "connection-details",
    "player-name", "player-version", "plugin-version", "connected-address",
    "disconnect-button", "source-form", "source-fields", "playlist-select",
    "playlist-summary", "select-source-button", "refresh-button", "selected-summary",
    "source-status", "error-panel", "error-message", "disconnect-recovery", "clear-local-button",
    "load-catalog-button", "catalog-status", "catalog-details", "catalog-counts", "catalog-coverage",
    "catalog-artists", "catalog-genres", "simulator-panel", "scenario-form", "simulation-fields",
    "groups", "empty-groups", "draft-attendees", "add-group-button", "host-preferences", "policy",
    "host-influence", "host-influence-value", "variety", "variety-value", "draft-status",
    "apply-simulation-button", "simulation-status", "simulation-facts", "simulation-notice-panel",
    "simulation-notices", "queue-list", "queue-empty", "history-list", "history-empty",
    "next-track-button", "reset-simulation-button", "cancel-catalog-button", "catalog-progress",
    "generate-guests-button", "quick-status", "quick-guests", "quick-preview",
    "source-panel", "source-heading", "change-source", "source-picker", "mix-tools", "taste-tools", "preview-tools",
    "load-all-button", "live-panel", "live-info", "live-release-help", "live-badge", "live-start", "live-release", "live-check",
    "live-status", "live-tracks", "live-current", "live-next", "live-output",
    "catalog-choices-note", "playback-panel", "playback-status", "playback-list", "playback-empty",
    "playback-playlist", "playback-draft-status", "prepare-playback-button", "start-playback-button",
    "release-playback-button", "check-playback-button", "playback-confirm",
  ].map((id) => [id, document.getElementById(id)]),
);

// This module is the only browser-side session store. Nothing is restored on load.
const state = {
  sessionToken: null,
  playlists: [],
  selectedPlaylist: null,
  sourceOpen: false,
  operation: null,
  selectionUncertain: false,
  disconnectUnconfirmed: false,
  catalog: null,
  catalogMessage: "",
  catalogLoad: null,
  preferenceKeys: { artists: new Set(), genres: new Set() },
  simulation: null,
  draft: null,
  draftDirty: false,
  manualDraftDirty: false,
  simulationUncertain: false,
  simulationMessage: "",
  guests: [],
  live: null,
  liveUncertain: false,
  liveRevision: 0,
  liveTimer: null,
  liveReading: false,
  liveReleasePending: null,
  playback: null,
  playbackUncertain: false,
  playbackRevoked: false,
  playbackMessage: "",
  playbackRevision: 0,
  playbackReleasePending: null,
  playbackReleaseRequested: false,
};
const numberFormat = new Intl.NumberFormat();
const scoreFormat = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const requestTimeoutMs = 30_000;
const playbackRequestTimeoutMs = 180_000;
const catalogLoadBudgetMs = 5 * 60_000;
const maxCatalogEntries = 100_000;
const controlCharacters = /[\u0000-\u001f\u007f-\u009f]/u;
const simulationOperations = new Set(["apply", "next", "reset", "attendance"]);
const playbackOperations = new Set(["prepare", "start", "check-playback", "release-playback"]);
const liveOperations = new Set(["start-live", "check-live", "release-live"]);
let groupCounter = 0;

class ApiError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidResponse() {
  return new ApiError("INVALID_RESPONSE", "The local service returned an unexpected response. No result could be confirmed.");
}

async function request(path, { method = "GET", body, authenticated = true } = {}) {
  const headers = { Accept: "application/json", "X-MobMentality-Client": "1" };
  if (authenticated) {
    if (!state.sessionToken) {
      throw new ApiError("SESSION_EXPIRED", "There is no session in this tab. Connect again to continue.");
    }
    headers["X-MobMentality-Session"] = state.sessionToken;
  }
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const controller = new AbortController();
  // Preparation/start may finish a bounded sequence of up to ten reads/copies.
  const timeoutMs = ["/api/playback/prepare", "/api/playback/start", "/api/live/start"].includes(path)
    ? playbackRequestTimeoutMs : requestTimeoutMs;
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      // Only fixed, same-origin paths reach this helper; redirects must not forward secrets.
      response = await fetch(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        mode: "same-origin",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        // Firefox otherwise strips the POST Origin needed by the local CSRF check.
        referrerPolicy: "same-origin",
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) {
        throw new ApiError("CLIENT_TIMEOUT", `The local service did not finish within ${timeoutMs / 1000} seconds. The request was not retried.`);
      }
      throw new ApiError("LOCAL_SERVICE_UNREACHABLE", "This tab could not reach the local MobMentality service. Check that it is running, then try again when ready.");
    }

    let data;
    try {
      data = await response.json();
    } catch {
      if (controller.signal.aborted) {
        throw new ApiError("CLIENT_TIMEOUT", `The local service did not finish within ${timeoutMs / 1000} seconds. The request was not retried.`);
      }
      throw invalidResponse();
    }
    if (!response.ok) {
      const error = isRecord(data?.error) ? data.error : {};
      const failure = new ApiError(
        typeof error.code === "string" ? error.code : "HTTP_ERROR",
        typeof error.message === "string" && error.message.trim()
          ? error.message
          : `The local service returned HTTP ${response.status}.`,
        response.status,
      );
      if (path === "/api/live/start" && response.status !== 401 && data?.live) failure.live = readLive(data.live);
      throw failure;
    }
    if (!isRecord(data)) throw invalidResponse();
    return data;
  } finally {
    window.clearTimeout(timer);
  }
}

function readPlaylist(value) {
  if (
    !isRecord(value)
    || !((typeof value.id === "string" && value.id.length > 0) || Number.isSafeInteger(value.id))
    || typeof value.title !== "string"
    || !Number.isSafeInteger(value.itemCount)
    || value.itemCount < 0
  ) {
    throw invalidResponse();
  }
  return { id: value.id, title: value.title, itemCount: value.itemCount };
}

function readPlaylists(value) {
  if (!Array.isArray(value)) throw invalidResponse();
  const playlists = value.map(readPlaylist);
  if (new Set(playlists.map((playlist) => String(playlist.id))).size !== playlists.length) {
    throw invalidResponse();
  }
  return playlists;
}

function readSelected(value, playlists) {
  if (value === null) return null;
  const selected = readPlaylist(value);
  const match = playlists.find((playlist) => String(playlist.id) === String(selected.id));
  if (!match || match.itemCount === 0) throw invalidResponse();
  return match;
}

function boundedInteger(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function validText(value, max, allowEmpty = false) {
  return typeof value === "string" && value.length <= max && !controlCharacters.test(value)
    && (allowEmpty || value.trim().length > 0);
}

function preferenceKey(value) {
  return value.trim().toLowerCase();
}

function readPreferences(value, limit = 16) {
  if (!Array.isArray(value) || value.length > limit || value.some((item) => !validText(item, 1024))) {
    throw invalidResponse();
  }
  return [...value];
}

function readTastes(value) {
  if (!isRecord(value)) throw invalidResponse();
  return { artists: readPreferences(value.artists), genres: readPreferences(value.genres) };
}

function readGroup(group) {
  if (!isRecord(group) || typeof group.id !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(group.id)
    || !validText(group.name, 80) || !boundedInteger(group.count, 1, 500)) throw invalidResponse();
  return { id: group.id, name: group.name, count: group.count, ...readTastes(group) };
}

function readGuests(value) {
  if (!Array.isArray(value) || value.length > 6) throw invalidResponse();
  const guests = value.map(readGroup);
  if (guests.some((g, i) => g.id !== `quick-${i + 1}` || g.count !== 1
    || g.artists.length > 1 || g.genres.length > 1 || !(g.artists.length || g.genres.length))) throw invalidResponse();
  return guests;
}

function readScenario(value) {
  if (!isRecord(value) || !Array.isArray(value.groups) || value.groups.length > 12 || !isRecord(value.settings)) {
    throw invalidResponse();
  }
  const groups = value.groups.map(readGroup);
  const { policy, hostInfluence, variety } = value.settings;
  if (new Set(groups.map((group) => group.id)).size !== groups.length
    || groups.reduce((total, group) => total + group.count, 0) > 2000
    || !["democracy", "diplomacy"].includes(policy)
    || !boundedInteger(hostInfluence, 0, 100) || !boundedInteger(variety, 0, 100)) throw invalidResponse();
  return { groups, host: readTastes(value.host), settings: { policy, hostInfluence, variety } };
}

function readCatalog(value, selected) {
  if (!isRecord(value) || String(value.sourceId) !== String(selected.id)
    || !validText(value.sourceTitle, 4096, true)
    || !boundedInteger(value.sourceEntries, 1, maxCatalogEntries) || value.sourceEntries !== selected.itemCount
    || !boundedInteger(value.trackCount, 1, value.sourceEntries)
    || !boundedInteger(value.duplicateCount, 0, value.sourceEntries)
    || value.trackCount + value.duplicateCount !== value.sourceEntries || !isRecord(value.missing)
    || !isRecord(value.choiceCounts) || typeof value.choicesLimited !== "boolean"
    || !boundedInteger(value.playbackEligibleCount, 0, value.trackCount)) {
    throw invalidResponse();
  }
  const missing = {};
  for (const field of ["artist", "title", "genre", "duration"]) {
    if (!boundedInteger(value.missing[field], 0, value.trackCount)) throw invalidResponse();
    missing[field] = value.missing[field];
  }
  const choices = {};
  const choiceCounts = {};
  for (const kind of ["artists", "genres"]) {
    choices[kind] = readPreferences(value[kind], 1000);
    if (!boundedInteger(value.choiceCounts[kind], choices[kind].length, value.trackCount)
      || (!value.choicesLimited && value.choiceCounts[kind] !== choices[kind].length)) throw invalidResponse();
    choiceCounts[kind] = value.choiceCounts[kind];
  }
  return {
    sourceId: selected.id, sourceTitle: value.sourceTitle, sourceEntries: value.sourceEntries,
    trackCount: value.trackCount, duplicateCount: value.duplicateCount, missing, ...choices,
    choiceCounts, choicesLimited: value.choicesLimited, playbackEligibleCount: value.playbackEligibleCount,
  };
}

function validLoadId(value) {
  return typeof value === "string" && /^[a-f0-9]{1,256}$/i.test(value);
}

function readCatalogLoading(value, previous) {
  if (!isRecord(value) || !validLoadId(value.id) || value.maxEntries !== maxCatalogEntries
    || !boundedInteger(value.totalEntries, 1, maxCatalogEntries)
    || !boundedInteger(value.loadedEntries, 1, value.totalEntries)
    || (previous.id && value.id !== previous.id)
    || (previous.loadedEntries > 0 && (value.loadedEntries <= previous.loadedEntries
      || value.totalEntries !== previous.totalEntries))) throw invalidResponse();
  return { id: value.id, loadedEntries: value.loadedEntries, totalEntries: value.totalEntries };
}

function readPlayback(value) {
  if (!isRecord(value) || !["none", "preparing", "prepared", "starting", "started", "uncertain", "released"].includes(value.status)
    || !validText(value.message, 4096, true) || !Array.isArray(value.tracks) || value.tracks.length > 10) {
    throw invalidResponse();
  }
  const playlist = value.playlist === null ? null : readPlaylist(value.playlist);
  const tracks = value.tracks.map(readTrack);
  if ((playlist && !boundedInteger(playlist.itemCount, 0, 10))
    || new Set(tracks.map((track) => track.id)).size !== tracks.length
    || (["prepared", "started"].includes(value.status) && (!playlist || tracks.length === 0 || playlist.itemCount !== tracks.length))) {
    throw invalidResponse();
  }
  return { status: value.status, playlist, tracks, message: value.message };
}

function readTrack(value) {
  if (!isRecord(value) || !validText(value.id, 256)
    || ["artist", "title", "genre"].some((field) => !validText(value[field], 1024, true))
    || (value.durationSeconds !== null && (!Number.isFinite(value.durationSeconds) || value.durationSeconds <= 0))) {
    throw invalidResponse();
  }
  return { id: value.id, artist: value.artist, title: value.title, genre: value.genre, durationSeconds: value.durationSeconds };
}

function readLive(value) {
  if (!isRecord(value) || !["none", "starting", "running", "yielded", "uncertain", "released"].includes(value.status)
    || !validText(value.message, 4096) || !boundedInteger(value.playedCount, 0, 10_000)) throw invalidResponse();
  const playlist = value.playlist === null ? null : readPlaylist(value.playlist);
  const current = value.current === null ? null : readTrack(value.current);
  const next = value.next === null ? null : readTrack(value.next);
  const { status, message, playedCount } = value;
  if ((playlist && (!validText(playlist.id, 256) || !validText(playlist.title, 4096)
      || !boundedInteger(playlist.itemCount, playedCount, 10_000)))
    || (!playlist && playedCount) || (status === "none" && playlist)
    || (status === "running" ? !current || !playedCount || playlist.itemCount !== playedCount + Number(Boolean(next))
      : current || next)) throw invalidResponse();
  return { status, message, playlist, current, next, playedCount };
}

function readSimulation(value) {
  if (!isRecord(value)) throw invalidResponse();
  const scenario = readScenario(value.scenario);
  const attendeeCount = scenario.groups.reduce((total, group) => total + group.count, 0);
  if (value.attendeeCount !== attendeeCount || !boundedInteger(value.effectiveHostInfluence, 0, 100)
    || !Array.isArray(value.queue) || value.queue.length > 10
    || !Array.isArray(value.history) || value.history.length > 50
    || !Array.isArray(value.notices) || value.notices.some((notice) => typeof notice !== "string")) {
    throw invalidResponse();
  }
  const queue = value.queue.map((item) => {
    if (!isRecord(item) || !Number.isFinite(item.score)
      || ["crowdScore", "hostScore", "varietyPenalty"].some((field) => !Number.isFinite(item[field]) || item[field] < 0 || item[field] > 1)
      || !boundedInteger(item.matchedAttendees, 0, attendeeCount) || typeof item.reason !== "string") throw invalidResponse();
    return {
      track: readTrack(item.track), score: item.score, crowdScore: item.crowdScore, hostScore: item.hostScore,
      varietyPenalty: item.varietyPenalty, matchedAttendees: item.matchedAttendees, reason: item.reason,
    };
  });
  if (new Set(queue.map((item) => item.track.id)).size !== queue.length) throw invalidResponse();
  return {
    scenario, attendeeCount, effectiveHostInfluence: value.effectiveHostInfluence, queue,
    history: value.history.map(readTrack), notices: [...value.notices],
  };
}

function playlistTitle(playlist) {
  return playlist.title.trim() ? playlist.title : "Untitled playlist";
}

function entryCount(count) {
  return `${numberFormat.format(count)} ${count === 1 ? "entry" : "entries"}`;
}

function candidatePlaylist() {
  return state.playlists.find((playlist) => String(playlist.id) === ui["playlist-select"].value);
}

function allMusicPlaylist() {
  const matches = state.playlists.filter((list) => list.itemCount > 0 && list.title.toLowerCase() === "all music");
  return matches.length === 1 ? matches[0] : null;
}

function clearCredentialFields() {
  ui.username.value = "";
  ui.password.value = "";
}

function connectionStatus(message, kind) {
  ui["connection-status"].textContent = message;
  ui["connection-indicator"].dataset.state = kind;
}

function updateControls() {
  const connected = state.sessionToken !== null;
  const busy = state.operation !== null;
  const candidate = candidatePlaylist();
  const sourceLocked = busy || !connected || state.disconnectUnconfirmed || liveControlsPlayer();

  ui["connection-form"].hidden = connected;
  ui["connection-details"].hidden = !connected;
  ui["connection-fields"].disabled = busy || connected;
  ui["connect-button"].disabled = busy || connected;
  ui["disconnect-button"].disabled = busy || !connected;
  const loading = state.operation === "catalog";
  ui["source-panel"].hidden = !connected || state.disconnectUnconfirmed;
  ui["source-panel"].classList.toggle("loaded", Boolean(state.catalog));
  ui["source-heading"].hidden = Boolean(state.catalog) || loading;
  ui["source-picker"].hidden = loading || Boolean(state.catalog && (!state.sourceOpen || liveControlsPlayer()));
  ui["change-source"].hidden = !state.catalog || liveControlsPlayer() || loading;
  ui["change-source"].disabled = sourceLocked;
  ui["change-source"].setAttribute("aria-expanded", String(state.sourceOpen));
  setText(ui["change-source"], state.sourceOpen ? "Done" : "Change source");
  ui["source-fields"].disabled = sourceLocked;
  ui["playlist-select"].disabled = sourceLocked || state.playlists.length === 0;
  ui["select-source-button"].disabled = sourceLocked
    || state.selectionUncertain
    || !candidate
    || candidate.itemCount === 0
    || (state.selectedPlaylist !== null && String(candidate.id) === String(state.selectedPlaylist.id));
  ui["load-all-button"].hidden = Boolean(state.catalog) || !candidate || candidate !== allMusicPlaylist();
  ui["load-all-button"].disabled = sourceLocked || state.selectionUncertain || ui["load-all-button"].hidden;
  const selected = candidate && state.selectedPlaylist?.id === candidate.id;
  ui["select-source-button"].hidden = !ui["load-all-button"].hidden || Boolean(selected);
  ui["load-catalog-button"].hidden = !selected || !ui["load-all-button"].hidden;
  ui["selected-summary"].hidden = !state.selectionUncertain && !state.selectedPlaylist && candidate !== undefined;
  ui["catalog-status"].hidden = !loading && !state.catalog && !state.catalogMessage;
  ui["refresh-button"].disabled = sourceLocked;
  ui["clear-local-button"].disabled = busy || !connected;
  ui["disconnect-recovery"].hidden = !connected || !state.disconnectUnconfirmed;

  ui["connect-button"].textContent = state.operation === "connect" ? "Connecting…" : "Connect";
  ui["select-source-button"].textContent = state.operation === "source" ? "Selecting source…" : "Select source";
  ui["refresh-button"].textContent = state.operation === "refresh" ? "Refreshing…" : "Refresh playlists";
  ui["disconnect-button"].textContent = state.operation === "disconnect" ? "Disconnecting…" : "Disconnect";
  ui["connection-form"].setAttribute("aria-busy", String(state.operation === "connect"));
  ui["source-form"].setAttribute("aria-busy", String(busy));
  ui["connection-details"].setAttribute("aria-busy", String(state.operation === "disconnect"));
  updateSimulatorControls();
}

function renderPlaylists(preferredId = "") {
  const connected = state.sessionToken !== null;
  const usableCount = state.playlists.filter((playlist) => playlist.itemCount > 0).length;
  const fragment = document.createDocumentFragment();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.disabled = true;
  placeholder.textContent = !connected ? "Connect to load playlists"
    : state.playlists.length === 0 ? "No playlists available"
      : usableCount === 0 ? "No usable playlists" : "Choose a source playlist";
  fragment.append(placeholder);

  for (const playlist of state.playlists) {
    const option = document.createElement("option");
    option.value = String(playlist.id);
    option.textContent = `${playlistTitle(playlist)} — ${entryCount(playlist.itemCount)}${playlist.itemCount === 0 ? " (empty; unavailable)" : ""}`;
    option.disabled = playlist.itemCount === 0;
    fragment.append(option);
  }
  ui["playlist-select"].replaceChildren(fragment);
  const suggested = allMusicPlaylist();
  const preferred = state.playlists.find((playlist) => String(playlist.id) === String(preferredId) && playlist.itemCount > 0) ?? suggested;
  // A dropdown suggestion is not an app source selection or a catalog load.
  ui["playlist-select"].value = preferred ? String(preferred.id) : "";

  ui["playlist-summary"].textContent = !connected
    ? "Connect to see a read-only snapshot of your playlists."
    : state.playlists.length === 0
      ? "No playlists were returned. Add a playlist in foobar2000, then refresh here."
      : usableCount === 0
        ? `All ${numberFormat.format(state.playlists.length)} ${state.playlists.length === 1 ? "playlist is" : "playlists are"} empty. Add entries in foobar2000, then refresh here.`
        : `${numberFormat.format(state.playlists.length)} ${state.playlists.length === 1 ? "playlist" : "playlists"} available · ${numberFormat.format(usableCount)} usable. Counts are playlist entries, not unique songs.`;
  updateControls();
}

function renderSource(prefix = "") {
  const selected = state.selectedPlaylist;
  ui["selected-summary"].dataset.state = selected ? "selected" : "empty";
  ui["source-status"].textContent = prefix + (selected
    ? `Selected: “${playlistTitle(selected)}” · ${entryCount(selected.itemCount)}`
    : !state.sessionToken
      ? "No source selected. Connect to load your playlists."
      : state.playlists.some((playlist) => playlist.itemCount > 0)
        ? "Choose a nonempty playlist."
        : "No usable source yet. A playlist needs at least one entry before you can select it.");
}

function resetLocalConnection() {
  invalidateLiveRequests();
  state.live = null;
  state.liveUncertain = false;
  state.sessionToken = null;
  state.playlists = [];
  state.selectedPlaylist = null;
  state.selectionUncertain = false;
  state.disconnectUnconfirmed = false;
  clearSimulator();
  resetPlayback();
  ui["connection-form"].reset();
  ui.address.setCustomValidity("");
  clearCredentialFields();
  ui["player-name"].textContent = "Not connected";
  ui["player-version"].textContent = "—";
  ui["plugin-version"].textContent = "—";
  ui["connected-address"].textContent = "—";
  renderPlaylists();
  renderSource();
}

function clearError() {
  ui["error-panel"].hidden = true;
  ui["error-message"].textContent = "";
}

function errorDescription(error) {
  const guidanceByCode = {
    SESSION_EXPIRED: "Your session has expired. Re-enter your connection details to continue.",
    BEEFWEB_AUTHENTICATION_FAILED: "Beefweb rejected the credentials. The local connection has been cleared; re-enter your connection details.",
    BEEFWEB_FORBIDDEN: "Beefweb denied the requested access (403). This is a permission refusal, not a rejected-password response. Verify the endpoint’s access policy before trying again.",
    BEEFWEB_TIMEOUT: "Beefweb did not respond in time. Check the endpoint before trying again.",
    BEEFWEB_UNREACHABLE: "The local service could not reach Beefweb. Check its address and availability before trying again.",
    SOURCE_CHANGED: "The source changed. Refresh playlists to verify the selection, then reload its catalog. The previous scenario and simulated history have been cleared.",
    SOURCE_REQUIRED: "Refresh playlists and select a usable source, then load its catalog.",
    CATALOG_REQUIRED: "Reload the selected source catalog before simulating. The previous scenario and simulated history have been cleared.",
  };
  const guidance = Object.hasOwn(guidanceByCode, error.code) ? guidanceByCode[error.code] : "";
  return guidance ? `${guidance} ${error.message}` : error.status === 504
    ? `The request timed out. ${error.message}` : error.message;
}

function handleFailure(cause, operation) {
  const error = cause instanceof ApiError ? cause : invalidResponse();
  let message = errorDescription(error);
  const needsCatalog = ["SOURCE_CHANGED", "SOURCE_REQUIRED", "CATALOG_REQUIRED"].includes(error.code);
  if (["source", "refresh", "disconnect", "catalog"].includes(operation) || needsCatalog
    || (error.code === "BEEFWEB_FORBIDDEN" && !playbackOperations.has(operation) && !liveOperations.has(operation))) {
    clearSimulator("Catalog unavailable. Verify the source selection if needed, then load its catalog again. The previous scenario and simulated history have been cleared.");
  }
  if (error.code === "SESSION_EXPIRED" || error.code === "BEEFWEB_AUTHENTICATION_FAILED") {
    resetLocalConnection();
    connectionStatus("Not connected. Re-enter your connection details to continue.", "attention");
  } else if (liveOperations.has(operation)) {
    state.liveUncertain = true;
    ui["live-info"].open = true;
    connectionStatus("Live Party status unconfirmed.", "attention");
  } else if (playbackOperations.has(operation)) {
    state.playbackUncertain = true;
    state.playbackMessage = "Result unconfirmed. Use Check preparation status before deciding what to do next; nothing is retried or started automatically. Release stops further commands, not audio, and does not delete the output.";
    ui["playback-confirm"].checked = false;
    renderPlayback();
    connectionStatus("Session retained. Playback outcome unconfirmed; check its status explicitly.", "attention");
    message += operation === "prepare"
      ? " A playlist may have been created despite the failed response; Prepare itself never starts audio."
      : operation === "start" ? " Audio may have started despite the failed response."
        : " The last playback outcome or release could not be confirmed.";
    message += " Check preparation status to read this session’s server snapshot, or Release. Do not retry Prepare or Start blindly.";
  } else if (operation === "connect") {
    connectionStatus("Not connected. The connection test did not succeed.", "attention");
    message += " If the service created a session before the failure, that unconfirmed session will expire after 30 minutes of inactivity.";
  } else if (error.code === "CATALOG_REQUIRED") {
    connectionStatus("Session retained. Reload the selected source catalog to continue.", "attention");
  } else if (simulationOperations.has(operation) && !needsCatalog && error.code !== "BEEFWEB_FORBIDDEN") {
    // A POST may have committed even if its response was lost. Never retry a step automatically.
    state.simulation = null;
    state.simulationUncertain = true;
    state.simulationMessage = "";
    renderSimulation();
    connectionStatus("Session retained. The simulation result is unconfirmed; Apply changes to synchronize.", "attention");
    message += " Preview and history are hidden because the request may have reached the service. Your draft is kept. Use Apply changes to synchronize with the service’s current history before Next or Restart; no step was automatically retried.";
  } else if (operation === "guests" && !needsCatalog && error.code !== "BEEFWEB_FORBIDDEN") {
    connectionStatus("Could not generate a new roster. Your current crowd, history and playback are unchanged.", "attention");
  } else if (operation === "catalog" && !needsCatalog && error.code !== "BEEFWEB_FORBIDDEN") {
    connectionStatus("Session retained. No catalog is loaded; the player is unchanged.", "attention");
    message += " Loading cleared the old catalog, scenario and simulated history before the attempt. Nothing was restored or automatically retried.";
  } else {
    state.selectionUncertain = true;
    ui["selected-summary"].dataset.state = "uncertain";
    if (operation === "disconnect") {
      state.disconnectUnconfirmed = true;
      connectionStatus("Disconnect not confirmed. Retry Disconnect or clear this tab only.", "attention");
      ui["source-status"].textContent = "Disconnection was not confirmed. The previous source choice is no longer verified; resolve the disconnect before making another choice.";
    } else {
      connectionStatus("Session retained locally; the latest request could not be verified.", "attention");
      ui["source-status"].textContent = "The current source selection could not be confirmed. Refresh playlists to check the app’s selection before choosing a source again.";
    }
  }
  ui["error-panel"].hidden = false;
  ui["error-message"].textContent = message;
}

async function runOperation(operation, task) {
  if (state.operation !== null) return;
  state.operation = operation;
  clearError();
  const progress = {
    connect: "Testing read-only access to Beefweb…",
    source: "Selecting a source in app memory only…",
    refresh: "Refreshing playlists and checking the current source…",
    disconnect: "Asking the local service to clear this session…",
    catalog: "Reading the selected source’s metadata; no playback commands…",
    guests: "Drawing fictional guests from the loaded catalog…",
    attendance: "Updating attendance and scoring the preview…",
    apply: "Applying preferences to future picks…",
    "start-live": "Preparing two songs and starting real audio…",
    "check-live": "Reading the local Live Party snapshot…",
    "release-live": "Ending automatic picks without stopping audio…",
    next: "Simulating the first preview track; no audio…",
    reset: "Clearing simulated history only; keeping the applied scenario…",
    prepare: "Preparing a dedicated output playlist; no audio…",
    start: "Requesting real playback of the reviewed output…",
    "check-playback": "Checking this session’s playback status; no player request…",
    "release-playback": "Releasing further playback commands; this does not stop audio…",
  };
  if (simulationOperations.has(operation) || ["source", "catalog", "disconnect"].includes(operation)) {
    invalidatePlayback();
  }
  connectionStatus(progress[operation], "busy");
  updateControls();
  let focusTarget;
  try {
    focusTarget = await task();
  } catch (error) {
    handleFailure(error, operation);
    focusTarget = ui["error-message"];
  } finally {
    // Release is allowed alongside a long playback request; keep other forms locked until both settle.
    if (playbackOperations.has(operation)) await state.playbackReleasePending;
    if (liveOperations.has(operation)) await state.liveReleasePending;
    state.operation = null;
    updateControls();
    focusTarget?.focus();
  }
}

function element(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = text;
  return node;
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function appendFact(list, label, value) {
  const row = element("div");
  row.append(element("dt", "", label), element("dd", "", value));
  list.append(row);
}

function simulatorReady() {
  return Boolean(state.sessionToken && state.catalog && state.draft
    && !state.selectionUncertain && !state.disconnectUnconfirmed);
}

function updateSimulatorControls() {
  const busy = state.operation !== null;
  const locked = busy || !simulatorReady();
  const synchronized = !state.draftDirty && !state.simulationUncertain && state.simulation !== null;
  ui["simulator-panel"].hidden = !state.catalog && !liveControlsPlayer();
  ui["load-catalog-button"].disabled = busy || liveControlsPlayer() || !state.sessionToken || !state.selectedPlaylist
    || state.selectionUncertain || state.disconnectUnconfirmed;
  ui["load-catalog-button"].textContent = state.operation === "catalog" ? "Loading catalog…"
    : state.catalog ? "Reload catalog (clears scenario)" : "Load source catalog";
  const load = state.catalogLoad;
  ui["cancel-catalog-button"].hidden = !load;
  ui["cancel-catalog-button"].disabled = state.operation !== "catalog" || !load || load.cancelRequested || load.stopping;
  ui["cancel-catalog-button"].textContent = load?.cancelRequested || load?.stopping ? "Cancelling…" : "Cancel load";
  ui["catalog-progress"].hidden = !load;
  ui["catalog-progress"].max = load?.totalEntries || maxCatalogEntries;
  ui["catalog-progress"].value = load?.loadedEntries ?? 0;
  ui["simulation-fields"].disabled = locked;
  ui["add-group-button"].disabled = locked || state.draft.groups.length >= 12;
  ui["apply-simulation-button"].disabled = locked;
  ui["next-track-button"].disabled = locked || !synchronized || state.simulation.queue.length === 0;
  ui["reset-simulation-button"].disabled = locked || !synchronized || state.simulation.history.length === 0;
  ui["apply-simulation-button"].textContent = state.operation === "apply" ? "Applying changes…" : "Apply changes";
  ui["next-track-button"].textContent = state.operation === "next" ? "Simulating…" : "Simulate next track";
  ui["reset-simulation-button"].textContent = state.operation === "reset" ? "Restarting…" : "Restart simulation";
  ui["simulator-panel"].setAttribute("aria-busy", String(busy));
  ui["scenario-form"].setAttribute("aria-busy", String(busy));
  ui["simulator-panel"].dataset.state = !state.catalog ? "empty"
    : state.simulationUncertain ? "uncertain" : state.draftDirty ? "draft" : "applied";

  setText(ui["catalog-status"], load
    ? `${load.cancelRequested ? "Cancelling" : load.stopping ? "Stopping" : "Loading music"} · ${numberFormat.format(load.loadedEntries)} / ${numberFormat.format(load.totalEntries)}`
    : state.catalog
      ? `${state.catalog.sourceTitle.trim() || "Untitled playlist"} · ${numberFormat.format(state.catalog.trackCount)} tracks`
      : state.catalogMessage || (state.selectedPlaylist
        ? "Source selected. Load its catalog explicitly to begin; no metadata is loaded in the background."
        : "Select a source above, then explicitly load its metadata."));
  setText(ui["draft-status"], !state.catalog ? "Load a catalog to edit a scenario."
    : state.simulationUncertain ? "Draft kept. Apply changes to synchronize before simulation or playback preparation."
      : state.draftDirty ? "Unapplied draft — Apply changes before simulation or playback preparation/start."
        : liveRunning() ? "Live settings apply automatically. Use Apply changes for groups and tastes."
          : "Scenario applied. Edits remain a draft until you apply again.");

  const progress = {
    catalog: "Loading a new catalog. The previous scenario and history are cleared; nothing will play.",
    apply: "Applying the draft and retrieving the service’s current simulated history…",
    next: "Adding only the first preview track to simulated history, then recomputing… No audio.",
    reset: "Clearing simulated history, keeping the applied scenario… No audio.",
  };
  setText(ui["simulation-status"], progress[state.operation] || (!state.catalog
    ? "Load a catalog to preview selections. Nothing will play."
    : state.simulationUncertain
      ? "Preview and history are unconfirmed and hidden. Apply changes to synchronize; Next and Restart are blocked. No automatic retry occurred."
      : state.draftDirty
        ? "Draft not applied. Results below still describe the last applied scenario; Next and Restart are blocked. Add or clear any unfinished preference, then Apply changes."
        : state.simulationMessage || "Preview ready. Simulate next track records one selection in memory only; nothing plays."));

  const groups = state.draft?.groups ?? [];
  const validCounts = groups.every((group) => boundedInteger(group.count, 1, 500));
  const total = groups.reduce((sum, group) => sum + (Number.isFinite(group.count) ? group.count : 0), 0);
  setText(ui["draft-attendees"], `${groups.length} / 12 groups · ${validCounts ? numberFormat.format(total) : "Check counts"} / 2,000 attendees${total > 2000 ? " — limit exceeded" : ""} (draft)`);
  ui["empty-groups"].hidden = ui.groups.childElementCount > 0;
  updateQuickParty(locked, synchronized);
  ui["host-influence-value"].value = `${state.draft?.settings.hostInfluence ?? 20}%`;
  ui["variety-value"].value = `${state.draft?.settings.variety ?? 50}%`;
  updateLiveControls();
  updatePlaybackControls();
}

function updateQuickParty(locked, synchronized) {
  const sim = state.simulation;
  const ready = !locked && synchronized;
  const present = new Set(sim?.scenario.groups.map((group) => group.id));
  const here = state.guests.filter((guest) => present.has(guest.id)).length;
  const full = sim && (present.size >= 12 || sim.attendeeCount >= 2000);
  const tagged = state.catalog && (state.catalog.choiceCounts.artists || state.catalog.choiceCounts.genres);
  ui["generate-guests-button"].disabled = !ready || !tagged || here > 0;
  setText(ui["generate-guests-button"], state.guests.length ? "Replace guest roster" : "Generate guests");
  for (const row of ui["quick-guests"].children) {
    const guest = state.guests.find((g) => g.id === row.dataset.guestId);
    const inside = present.has(guest.id);
    row.dataset.attendance = !sim ? "unknown" : inside ? "here" : "outside";
    setText(row.querySelector(".guest-place"), !sim ? "Unconfirmed" : inside ? "Here" : "Outside");
    const button = row.querySelector("button");
    button.disabled = !ready || (!inside && full);
    setText(button, !sim ? "Unconfirmed" : inside ? "Leave" : "Join");
    button.setAttribute("aria-label", `${button.textContent}: ${guest.name}`);
  }
  const count = `${here} of ${state.guests.length} here${sim?.attendeeCount > here ? ` · ${numberFormat.format(sim.attendeeCount)} total` : ""}`;
  setText(ui["quick-status"], !state.catalog ? "Load a catalog to generate guests."
    : state.simulationUncertain ? "Attendance is unconfirmed. Use Apply changes below to synchronize the retained draft."
    : state.draftDirty ? "Apply your draft in Mix settings before moving guests."
    : !tagged ? "No artist or genre tags in this catalog. Use manual groups or load a tagged source."
    : state.operation === "guests" ? "Generating a roster from catalog tags…"
    : state.operation === "attendance" ? "Updating the crowd…"
    : !state.guests.length ? "Optional · Add fictional guests to shape the mix."
    : full ? `${count} · Crowd full` : count);
  ui["generate-guests-button"].hidden = here > 0;
  const pick = sim?.queue[0];
  ui["quick-preview"].hidden = !pick || !state.guests.length;
  setText(ui["quick-preview"], pick && state.guests.length
    ? `Next simulated pick: ${displayTag(pick.track.title, "Title not tagged")} — ${displayTag(pick.track.artist, "Artist not tagged")} · matched ${pick.matchedAttendees} of ${sim.attendeeCount} attendees.` : "");
}

function appliedScenarioReady() {
  return simulatorReady() && state.simulation !== null && !state.draftDirty && !state.simulationUncertain;
}

function liveRunning() {
  return !state.liveUncertain && state.live?.status === "running";
}

function liveControlsPlayer() {
  return state.liveUncertain || ["starting", "running", "uncertain"].includes(state.live?.status);
}

function updateLiveControls() {
  const live = state.live;
  const connected = Boolean(state.sessionToken && !state.disconnectUnconfirmed);
  const starting = state.operation === "start-live" && !live && !state.liveUncertain;
  const releasing = state.operation === "release-live" || Boolean(state.liveReleasePending);
  const status = state.liveUncertain ? "uncertain" : starting ? "starting" : live?.status ?? "none";
  const fixed = state.playbackUncertain || (!state.playbackRevoked && !["none", "released"].includes(state.playback?.status ?? "none"));
  const blocked = !state.catalog ? "Load a catalog first."
    : !state.catalog.playbackEligibleCount ? "No tracks have a unique, verifiable path. Choose another source."
    : fixed ? "Release fixed playback control before starting Live Party."
    : !appliedScenarioReady() ? "Apply your draft before starting Live Party." : "";
  const controlling = starting || liveControlsPlayer();
  ui["live-start"].hidden = controlling;
  ui["live-release"].hidden = !controlling;
  ui["live-release-help"].hidden = !controlling;
  ui["live-check"].hidden = !controlling || starting;
  ui["live-start"].disabled = !connected || Boolean(state.operation || blocked) || liveControlsPlayer();
  ui["live-release"].disabled = !connected || releasing || (!starting && (!liveControlsPlayer() || Boolean(state.operation)));
  ui["live-check"].disabled = !connected || Boolean(state.operation) || state.liveReading;
  ui["live-panel"].dataset.state = status;
  ui["live-panel"].setAttribute("aria-busy", String(liveOperations.has(state.operation)));
  setText(ui["live-badge"], { none: blocked ? "Not started" : "Ready", starting: "Starting…", running: "Live",
    uncertain: state.liveUncertain ? "Check status" : "Refills off", yielded: "Refills off", released: "Released" }[status]);
  setText(ui["live-status"], releasing ? "Releasing Live Party… A request already sent may finish."
    : state.liveUncertain ? "Audio or refills may still be active. Check live status or release control."
    : starting ? "Preparing the first two songs…"
    : status === "none" ? blocked || "Starts real audio in a new playlist. Stop foobar2000 first."
    : live.message);
  const label = (track) => track
    ? `${displayTag(track.title, "Title not tagged")} — ${displayTag(track.artist, "Artist not tagged")}${track.durationSeconds ? ` · ${durationLabel(track.durationSeconds)}` : ""}` : "Choosing…";
  ui["live-tracks"].hidden = !liveRunning();
  setText(ui["live-current"], liveRunning() ? label(live.current) : "");
  setText(ui["live-next"], liveRunning() ? label(live.next) : "");
  ui["live-output"].hidden = !live?.playlist;
  setText(ui["live-output"], live?.playlist
    ? `${playlistTitle(live.playlist)} · ${entryCount(live.playlist.itemCount)} · ${numberFormat.format(live.playedCount)} starts verified` : "");
}

function invalidateLiveRequests() {
  window.clearTimeout(state.liveTimer);
  state.liveTimer = null;
  state.liveReading = false;
  return ++state.liveRevision;
}

async function liveRequest(operation, background = false) {
  const revision = invalidateLiveRequests();
  const starting = operation === "start-live";
  const releasing = operation === "release-live";
  if (starting) {
    state.live = null;
    state.sourceOpen = false;
    ui["live-info"].open = false;
    ui["preview-tools"].open = false;
    ui["playback-panel"].open = false;
  }
  state.liveReading = background;
  updateLiveControls();
  try {
    const data = starting ? await request("/api/live/start", { method: "POST", body: { confirm: true } })
      : releasing ? await request("/api/live/release", { method: "POST", body: {} }) : await request("/api/live");
    if (revision !== state.liveRevision) return;
    const live = readLive(data.live);
    if ((starting && live.status !== "running") || (releasing && live.status !== "released")) throw invalidResponse();
    state.live = live;
    state.liveUncertain = false;
    if (!background || !liveRunning()) {
      connectionStatus(`Connected. Live Party: ${live.status}.`, ["yielded", "uncertain"].includes(live.status) ? "attention" : "connected");
    }
    // Chain snapshot reads after completion. Only the service checks or refills the player.
    if (liveRunning()) {
      state.liveTimer = window.setTimeout(() => {
        if (revision === state.liveRevision) void liveRequest("check-live", true);
      }, 6000);
    }
    return ui["live-status"];
  } catch (error) {
    if (revision === state.liveRevision) {
      if (starting && ["yielded", "uncertain"].includes(error.live?.status)) {
        state.live = error.live;
        state.liveUncertain = false;
        connectionStatus("Live Party did not start normally.", "attention");
        return ui["live-status"];
      }
      handleFailure(error, operation);
      return ui["error-message"];
    }
  } finally {
    if (revision === state.liveRevision) {
      state.liveReading = false;
      if (background && liveRunning()) updateLiveControls();
      else updateControls();
    }
  }
}

ui["live-start"].addEventListener("click", () => {
  if (!ui["live-start"].disabled) void runOperation("start-live", () => liveRequest("start-live"));
});
ui["live-check"].addEventListener("click", () => {
  if (!ui["live-check"].disabled) void runOperation("check-live", () => liveRequest("check-live"));
});
ui["live-release"].addEventListener("click", () => {
  if (ui["live-release"].disabled) return;
  if (state.operation === "start-live") {
    // Release supersedes the pending Start response, but both must settle before a new Start.
    state.liveReleasePending = liveRequest("release-live").finally(() => {
      state.liveReleasePending = null;
      updateControls();
    });
    updateLiveControls();
  } else void runOperation("release-live", () => liveRequest("release-live"));
});

function updatePlaybackControls() {
  const busy = state.operation !== null;
  const connected = Boolean(state.sessionToken && !state.disconnectUnconfirmed);
  const status = state.playback?.status ?? "none";
  ui["playback-panel"].hidden = !connected || liveControlsPlayer()
    || (!state.catalog && !state.playbackUncertain && ["none", "released"].includes(status));
  const ready = connected && !busy && !liveControlsPlayer() && appliedScenarioReady() && !state.playbackUncertain && status !== "uncertain";
  const canConfirm = ready && !state.playbackRevoked && status === "prepared";
  ui["prepare-playback-button"].disabled = !ready || !state.catalog.playbackEligibleCount
    || (!state.playbackRevoked && !["none", "released"].includes(status));
  ui["playback-confirm"].disabled = !canConfirm;
  if (!canConfirm) ui["playback-confirm"].checked = false;
  ui["start-playback-button"].disabled = !canConfirm || !ui["playback-confirm"].checked;
  ui["check-playback-button"].disabled = !connected || busy;
  const releaseDuringOperation = playbackOperations.has(state.operation)
    && state.operation !== "release-playback" && !state.playbackReleaseRequested;
  ui["release-playback-button"].disabled = !connected || Boolean(state.playbackReleasePending)
    || (busy ? !releaseDuringOperation : !state.playbackUncertain && ["none", "released"].includes(status));
  ui["prepare-playback-button"].textContent = state.operation === "prepare" ? "Preparing output…" : "Prepare playback playlist";
  ui["start-playback-button"].textContent = state.operation === "start" ? "Starting playback…" : "Start playback";
  ui["release-playback-button"].textContent = state.playbackReleasePending ? "Releasing…" : "Release playback control";
  ui["check-playback-button"].textContent = state.operation === "check-playback" ? "Checking status…" : "Check preparation status";
  ui["playback-panel"].setAttribute("aria-busy", String(playbackOperations.has(state.operation)));
  const pendingStatus = !state.playbackReleaseRequested
    && (state.operation === "prepare" ? "preparing" : state.operation === "start" ? "starting" : null);
  ui["playback-panel"].dataset.state = state.playbackUncertain ? "uncertain"
    : pendingStatus || (state.playbackRevoked ? "revoked" : status);
  const label = state.playbackUncertain ? "Unconfirmed outcome"
    : pendingStatus ? `Playback request: ${pendingStatus}`
      : state.playbackRevoked ? `Start revoked (last reported: ${status})` : `Playback status: ${status}`;
  setText(ui["playback-status"], `${label}. ${state.playbackMessage || state.playback?.message || "No output prepared. Load a catalog and apply a scenario, then prepare a separate playlist for review. Nothing starts automatically."}`);
  setText(ui["playback-draft-status"], liveControlsPlayer() ? "Release Live Party before preparing a fixed list."
    : !state.catalog ? "Load a catalog and apply a scenario before preparing output."
    : state.draftDirty || state.simulationUncertain ? "Apply changes to synchronize your draft before Prepare or Start. Draft edits do not affect a static list already playing."
      : !state.catalog.playbackEligibleCount ? "No playback-eligible tracks in this catalog. Missing or shared path identities are skipped."
        : state.playbackUncertain || status === "uncertain" ? "Prepare and Start are blocked. Check preparation status or Release; neither action starts audio."
          : state.playbackRevoked ? "Source or simulation changes revoke the previous Start permission. Prepare a new list for review."
            : status === "started" ? "Start is one-time. Release before preparing another list, and stop foobar2000 yourself before another Start."
              : status === "prepared" ? "Review the actual list below. The server must verify stopped playback and all safety guards again at Start."
                : "Prepare uses the applied preferences and simulated history, not an unapplied draft. Release before replacing an existing preparation.");
}

function renderPlayback() {
  const playback = state.playback;
  ui["playback-list"].replaceChildren();
  for (const track of playback?.tracks ?? []) ui["playback-list"].append(trackCard(track));
  ui["playback-empty"].hidden = Boolean(playback?.tracks.length);
  ui["playback-playlist"].textContent = playback?.playlist
    ? `Dedicated output: “${playlistTitle(playback.playlist)}” — ${entryCount(playback.playlist.itemCount)} (last confirmed snapshot).`
    : "No dedicated output playlist confirmed in this tab.";
  updatePlaybackControls();
}

function invalidatePlayback() {
  state.playbackRevision += 1;
  ui["playback-confirm"].checked = false;
  if (state.playback || state.playbackUncertain) {
    state.playbackRevoked = true;
    state.playbackMessage = "Local Start permission revoked by a source, catalog, simulation or session change. The last snapshot may be out of date. Any created playlist persists; this does not stop audio or delete output.";
  }
  updatePlaybackControls();
}

function resetPlayback() {
  state.playbackRevision += 1;
  state.playback = null;
  state.playbackUncertain = false;
  state.playbackRevoked = false;
  state.playbackMessage = "";
  state.playbackReleaseRequested = false;
  ui["playback-panel"].open = false;
  ui["playback-confirm"].checked = false;
  renderPlayback();
}

async function playbackRequest(operation, path, options) {
  const revision = ++state.playbackRevision;
  if (operation !== "release-playback") state.playbackReleaseRequested = false;
  ui["playback-confirm"].checked = false;
  if (operation === "prepare") state.playback = null;
  state.playbackMessage = {
    prepare: "Preparing up to 10 tracks in a new dedicated playlist without audio. Service budget: two minutes plus a bounded in-flight request; browser wait: up to three minutes. Release remains available.",
    start: "Start requested for the reviewed list. Do not retry blindly. Release stops further commands, but a request already in flight may complete and audio may start.",
    "check-playback": "Reading this session’s server snapshot only; this does not contact the player or automatically start anything.",
    "release-playback": "Requesting release of further commands. An in-flight request may complete. This does not stop audio or delete output.",
  }[operation];
  renderPlayback();
  try {
    const data = await request(path, options);
    // A concurrent Release supersedes a late prepare/start/check response, including failures.
    if (revision !== state.playbackRevision) return ui["playback-status"];
    const playback = readPlayback(data.playback);
    if (operation === "release-playback" && playback.status !== "released") throw invalidResponse();
    state.playback = playback;
    state.playbackUncertain = false;
    state.playbackRevoked = false;
    state.playbackMessage = "";
    renderPlayback();
    connectionStatus(`Connected. Playback status: ${playback.status}. No automatic follow-up commands.`, playback.status === "uncertain" ? "attention" : "connected");
  } catch (error) {
    // Even a superseded request can report that the credential-bearing session has ended.
    if (revision === state.playbackRevision || ["SESSION_EXPIRED", "BEEFWEB_AUTHENTICATION_FAILED"].includes(error?.code)) throw error;
  }
  return ui["playback-status"];
}

async function releasePlayback() {
  state.playbackReleaseRequested = true;
  state.playbackReleasePending = playbackRequest("release-playback", "/api/playback/release", { method: "POST", body: {} })
    .catch((error) => handleFailure(error, "release-playback"))
    .finally(() => {
      state.playbackReleasePending = null;
      updateControls();
    });
  updateControls();
  await state.playbackReleasePending;
  return ui["playback-status"];
}

function clearSimulator(message = "") {
  invalidatePlayback();
  state.sourceOpen = false;
  for (const id of ["live-info", "mix-tools", "taste-tools", "preview-tools"]) ui[id].open = false;
  state.catalog = null;
  state.catalogMessage = message;
  state.preferenceKeys = { artists: new Set(), genres: new Set() };
  state.simulation = null;
  state.draft = null;
  state.draftDirty = false;
  state.manualDraftDirty = false;
  state.simulationUncertain = false;
  state.simulationMessage = "";
  state.guests = [];
  ui["quick-guests"].replaceChildren();
  groupCounter = 0;
  ui["scenario-form"].reset();
  renderCatalog();
  renderEditor();
  renderSimulation();
}

function renderCatalog() {
  ui["catalog-details"].hidden = state.catalog === null;
  ui["catalog-counts"].replaceChildren();
  ui["catalog-coverage"].replaceChildren();
  for (const kind of ["artists", "genres"]) {
    const fragment = document.createDocumentFragment();
    for (const value of state.catalog?.[kind] ?? []) {
      const option = element("option");
      option.value = value;
      fragment.append(option);
    }
    ui[`catalog-${kind}`].replaceChildren(fragment);
  }
  if (!state.catalog) return;
  const catalog = state.catalog;
  appendFact(ui["catalog-counts"], "Source entries", numberFormat.format(catalog.sourceEntries));
  appendFact(ui["catalog-counts"], "Catalog tracks", numberFormat.format(catalog.trackCount));
  appendFact(ui["catalog-counts"], "Duplicates collapsed", numberFormat.format(catalog.duplicateCount));
  appendFact(ui["catalog-counts"], "Artist / genre values (full catalog)", `${numberFormat.format(catalog.choiceCounts.artists)} / ${numberFormat.format(catalog.choiceCounts.genres)}`);
  appendFact(ui["catalog-counts"], "Playback-eligible tracks", numberFormat.format(catalog.playbackEligibleCount));
  ui["catalog-choices-note"].textContent = `Suggestions show ${numberFormat.format(catalog.artists.length)} of ${numberFormat.format(catalog.choiceCounts.artists)} artists and ${numberFormat.format(catalog.genres.length)} of ${numberFormat.format(catalog.choiceCounts.genres)} genres. ${catalog.choicesLimited ? "Suggestions are limited to the first 1,000 values per list; a value not suggested may still match." : "All catalog values fit in these suggestions."} You can type any whole value. Scoring uses the full catalog, not just the suggestions.`;
  for (const [key, label] of [["artist", "Artist"], ["title", "Title"], ["genre", "Genre"], ["duration", "Duration"]]) {
    const missing = catalog.missing[key];
    appendFact(ui["catalog-coverage"], label, `${numberFormat.format(catalog.trackCount - missing)} / ${numberFormat.format(catalog.trackCount)} known · ${numberFormat.format(missing)} missing`);
  }
}

function renderEditor() {
  ui.groups.replaceChildren();
  ui["host-preferences"].replaceChildren();
  ui.policy.value = state.draft?.settings.policy ?? "democracy";
  ui["host-influence"].value = state.draft?.settings.hostInfluence ?? 20;
  ui.variety.value = state.draft?.settings.variety ?? 50;
  if (state.draft) {
    for (const group of state.draft.groups) {
      if (!state.guests.some((guest) => guest.id === group.id)) ui.groups.append(createGroupEditor(group));
    }
    for (const kind of ["artists", "genres"]) {
      ui["host-preferences"].append(createPreferenceEditor(state.draft.host, "host", kind));
    }
  }
  updateSimulatorControls();
}

function displayTag(value, fallback) {
  return value.trim() && value.trim() !== "?" ? value : fallback;
}

function durationLabel(seconds) {
  if (seconds === null) return "Duration not tagged";
  const rounded = Math.round(seconds);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor(rounded / 60) % 60;
  const remainder = String(rounded % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}` : `${minutes}:${remainder}`;
}

function trackCard(track) {
  const item = element("li", "track-card");
  item.dataset.trackId = track.id;
  item.append(element("h4", "track-title", displayTag(track.title, "Title not tagged")));
  item.append(element("p", "track-metadata", `${displayTag(track.artist, "Artist not tagged")} · ${displayTag(track.genre, "Genre not tagged")} · ${durationLabel(track.durationSeconds)}`));
  return item;
}

function renderSimulation() {
  const simulation = state.simulation;
  ui["simulation-facts"].replaceChildren();
  ui["simulation-facts"].hidden = simulation === null;
  ui["queue-list"].replaceChildren();
  ui["history-list"].replaceChildren();
  ui["simulation-notices"].replaceChildren();
  ui["simulation-notice-panel"].hidden = !simulation?.notices.length;
  ui["queue-empty"].hidden = Boolean(simulation?.queue.length);
  ui["history-empty"].hidden = Boolean(simulation?.history.length);
  ui["history-list"].hidden = !simulation?.history.length;
  ui["queue-empty"].textContent = state.simulationUncertain ? "Preview unconfirmed. Apply changes to synchronize."
    : state.catalog ? "No tracks available to preview." : "No preview loaded.";
  ui["history-empty"].textContent = state.simulationUncertain ? "History unconfirmed. Apply changes to retrieve the service’s current history."
    : "No simulated selections yet.";
  if (simulation) {
    appendFact(ui["simulation-facts"], "Applied policy", simulation.scenario.settings.policy === "democracy" ? "Democracy" : "Diplomacy");
    appendFact(ui["simulation-facts"], "Applied attendees", numberFormat.format(simulation.attendeeCount));
    appendFact(ui["simulation-facts"], "Effective host influence", `${simulation.effectiveHostInfluence}% (requested ${simulation.scenario.settings.hostInfluence}%)`);
    appendFact(ui["simulation-facts"], "Applied variety", `${simulation.scenario.settings.variety}%`);
    for (const notice of simulation.notices) ui["simulation-notices"].append(element("li", "", notice));
    for (const [index, pick] of simulation.queue.entries()) {
      const item = trackCard(pick.track);
      if (index === 0) item.prepend(element("p", "eyebrow", "Next simulated selection"));
      const scores = element("dl", "score-grid");
      appendFact(scores, "Total score", scoreFormat.format(pick.score));
      appendFact(scores, "Crowd", scoreFormat.format(pick.crowdScore));
      appendFact(scores, "Host", scoreFormat.format(pick.hostScore));
      appendFact(scores, "Penalty (subtract)", scoreFormat.format(pick.varietyPenalty));
      appendFact(scores, "Matched attendees", `${numberFormat.format(pick.matchedAttendees)} / ${numberFormat.format(simulation.attendeeCount)}`);
      item.append(scores, element("p", "track-reason", pick.reason));
      ui["queue-list"].append(item);
    }
    for (const [index, track] of simulation.history.entries()) {
      const item = trackCard(track);
      if (index === simulation.history.length - 1) item.append(element("p", "eyebrow", "Most recent simulated pick"));
      ui["history-list"].append(item);
    }
  }
  updateSimulatorControls();
}

function acceptSimulation(simulation, message, replaceEditor = true) {
  state.simulation = simulation;
  state.draftDirty = false;
  state.manualDraftDirty = false;
  state.simulationUncertain = false;
  state.simulationMessage = message;
  if (replaceEditor) {
    state.draft = structuredClone(simulation.scenario);
    renderEditor();
  }
  renderSimulation();
  connectionStatus(liveRunning() ? "Live Party uses the applied crowd and settings for the next open spot."
    : "Connected. Simulation updated in app memory only; foobar2000 is unchanged.", "connected");
}

function markDraftChanged(manual = true) {
  if (manual) state.manualDraftDirty = true;
  ui["playback-confirm"].checked = false;
  state.draftDirty = true;
  updateSimulatorControls();
}

function createPreferenceEditor(owner, prefix, kind) {
  const singular = kind === "artists" ? "artist" : "genre";
  const label = kind === "artists" ? "Artist preferences" : "Genre preferences";
  const root = element("div", "field preference-editor");
  root.dataset.preferenceKind = kind;
  const input = element("input");
  input.id = `${prefix}-${kind}-input`;
  input.type = "text";
  input.maxLength = 1024;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("autocapitalize", "none");
  input.setAttribute("list", `catalog-${kind}`);
  input.setAttribute("aria-describedby", `preferences-help ${prefix}-${kind}-help`);
  input.dataset.preferenceInput = kind;
  const inputLabel = element("label", "", label);
  inputLabel.htmlFor = input.id;
  const addButton = element("button", "button button-secondary", `Add ${singular}`);
  addButton.type = "button";
  addButton.dataset.action = "add-preference";
  addButton.dataset.kind = kind;
  const inputRow = element("div", "preference-input-row");
  inputRow.append(input, addButton);
  const help = element("p", "field-help");
  help.id = `${prefix}-${kind}-help`;
  const chips = element("ul", "preference-chips");
  chips.setAttribute("aria-label", label);
  root.append(inputLabel, inputRow, help, chips);

  function renderChips() {
    chips.replaceChildren();
    help.textContent = `${owner[kind].length} / 16 added${owner[kind].length === 0 ? " — no preferences in this dimension" : ""}.`;
    input.disabled = owner[kind].length >= 16;
    addButton.disabled = owner[kind].length >= 16;
    for (const [index, value] of owner[kind].entries()) {
      const chip = element("li", "preference-chip");
      const matched = state.preferenceKeys[kind].has(preferenceKey(value));
      chip.dataset.matched = !matched && state.catalog.choicesLimited ? "unknown" : String(matched);
      const text = element("span", "chip-label", value);
      if (!matched) text.append(element("span", "unmatched-label", state.catalog.choicesLimited ? " (not in suggestions)" : " (no catalog match)"));
      const remove = element("button", "button chip-remove", "Remove");
      remove.type = "button";
      remove.setAttribute("aria-label", `Remove ${singular} preference: ${value}`);
      remove.dataset.action = "remove-preference";
      remove.dataset.kind = kind;
      remove.dataset.index = String(index);
      remove.addEventListener("click", () => {
        if (state.operation !== null || !simulatorReady()) return;
        owner[kind].splice(index, 1);
        input.setCustomValidity("");
        renderChips();
        markDraftChanged();
        (chips.querySelectorAll("button")[index] ?? input).focus();
      });
      chip.append(text, remove);
      chips.append(chip);
    }
  }

  function addPreference() {
    if (state.operation !== null || !simulatorReady()) return;
    const value = input.value.trim();
    let error = "";
    if (!validText(value, 1024)) error = `Enter one ${singular}, 1–1,024 characters, without control characters. Commas stay part of the value.`;
    else if (owner[kind].length >= 16) error = "Remove a preference before adding another; the limit is 16 per list.";
    else if (owner[kind].some((item) => preferenceKey(item) === preferenceKey(value))) error = "That whole value is already added (ignoring case and surrounding spaces).";
    input.setCustomValidity(error);
    if (error) {
      input.focus();
      input.reportValidity();
      return;
    }
    owner[kind].push(value);
    input.value = "";
    renderChips();
    markDraftChanged();
    (input.disabled ? chips.lastElementChild.querySelector("button") : input).focus();
  }

  input.addEventListener("input", () => {
    input.setCustomValidity("");
    markDraftChanged();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      addPreference();
    }
  });
  addButton.addEventListener("click", addPreference);
  renderChips();
  return root;
}

function createGroupEditor(group) {
  const root = element("fieldset", "group-card");
  root.dataset.groupId = group.id;
  const legend = element("legend", "group-legend", group.name.trim() || "Unnamed group");
  const fields = element("div", "group-fields");
  const nameField = element("div", "field");
  const name = element("input");
  name.id = `group-${group.id}-name`;
  name.type = "text";
  name.required = true;
  name.maxLength = 80;
  name.value = group.name;
  name.dataset.field = "name";
  name.setAttribute("aria-describedby", "scenario-help");
  const nameLabel = element("label", "", "Group name (1–80 characters)");
  nameLabel.htmlFor = name.id;
  nameField.append(nameLabel, name);
  const countField = element("div", "field");
  const count = element("input");
  count.id = `group-${group.id}-count`;
  count.type = "number";
  count.required = true;
  count.min = "1";
  count.max = "500";
  count.step = "1";
  count.value = group.count;
  count.dataset.field = "count";
  count.setAttribute("aria-describedby", "scenario-help draft-attendees");
  const countLabel = element("label", "", "People (1–500)");
  countLabel.htmlFor = count.id;
  countField.append(countLabel, count);
  fields.append(nameField, countField);
  const preferences = element("div", "preference-grid");
  for (const kind of ["artists", "genres"]) preferences.append(createPreferenceEditor(group, `group-${group.id}`, kind));
  const remove = element("button", "button button-secondary remove-group", "Remove group");
  remove.type = "button";
  remove.dataset.action = "remove-group";
  remove.addEventListener("click", () => {
    if (state.operation !== null || !simulatorReady()) return;
    state.draft.groups = state.draft.groups.filter((item) => item.id !== group.id);
    root.remove();
    clearCountValidity();
    markDraftChanged();
    ui["add-group-button"].focus();
  });
  name.addEventListener("input", () => {
    group.name = name.value;
    name.setCustomValidity("");
    legend.textContent = name.value.trim() || "Unnamed group";
    markDraftChanged();
  });
  count.addEventListener("input", () => {
    group.count = count.valueAsNumber;
    clearCountValidity();
    markDraftChanged();
  });
  root.append(legend, fields, preferences, remove);
  return root;
}

function clearCountValidity() {
  for (const input of ui.groups.querySelectorAll('[data-field="count"]')) input.setCustomValidity("");
}

function fitsScenarioBody(scenario) {
  if (new TextEncoder().encode(JSON.stringify(scenario)).byteLength <= 64 * 1024) return true;
  ui["error-panel"].hidden = false;
  ui["error-message"].textContent = "This scenario exceeds the 64 KiB request limit. Remove or shorten some preferences first. Your draft is kept; nothing was sent.";
  ui["error-message"].focus();
  return false;
}

function validateDraft() {
  clearCountValidity();
  for (const input of ui.groups.querySelectorAll('[data-field="name"]')) {
    input.setCustomValidity(validText(input.value.trim(), 80) ? "" : "Enter a group name of 1–80 characters without control characters.");
  }
  const counts = [...ui.groups.querySelectorAll('[data-field="count"]')];
  const total = state.draft.groups.reduce((sum, group) => sum + (Number.isFinite(group.count) ? group.count : 0), 0);
  if (total > 2000) counts.at(-1)?.setCustomValidity("The entire crowd may have at most 2,000 attendees. Reduce group counts before applying.");
  for (const input of ui["scenario-form"].querySelectorAll("[data-preference-input]")) {
    input.setCustomValidity(input.value.trim() ? "Choose Add for this preference (or clear the field) before applying the scenario." : "");
  }
  if (!ui["scenario-form"].reportValidity()) return false;
  return fitsScenarioBody(state.draft);
}

function cancelCatalogLoad(load) {
  if (!load.id) return null;
  if (!load.cancelPromise) {
    load.cancelPromise = request("/api/catalog/cancel", { method: "POST", body: { loadId: load.id } })
      .then((data) => {
        if (data.cancelled !== true) throw invalidResponse();
        load.cancelled = true;
      })
      .catch((error) => { load.cancelError = error; });
  }
  return load.cancelPromise;
}

ui["cancel-catalog-button"].addEventListener("click", () => {
  const load = state.catalogLoad;
  if (state.operation !== "catalog" || !load || load.cancelRequested) return;
  load.cancelRequested = true;
  // Do not abort the response: the first page may still supply the job ID needed to cancel it.
  void cancelCatalogLoad(load);
  updateControls();
});

function loadCatalog() {
  if (state.operation !== null || liveControlsPlayer() || !state.sessionToken || !state.selectedPlaylist
    || state.selectionUncertain || state.disconnectUnconfirmed) return;
  const sourceId = state.selectedPlaylist.id;
  void runOperation("catalog", async () => {
    const load = {
      id: null, loadedEntries: 0, totalEntries: state.selectedPlaylist.itemCount,
      cancelRequested: false, cancelPromise: null, cancelError: null, cancelled: false, stopping: false,
    };
    state.catalogLoad = load;
    const deadline = performance.now() + catalogLoadBudgetMs;
    // A reload discards the scenario on the service even when the read fails.
    clearSimulator();
    updateControls();
    let result;
    let failure;
    try {
      let data = await request("/api/catalog", { method: "POST", body: {} });
      while (true) {
        // Retain a known ID even if other response fields are invalid, so cleanup is still possible.
        if (!load.id && isRecord(data.loading) && validLoadId(data.loading.id)) load.id = data.loading.id;
        if (!load.id && validLoadId(data.loadId)) load.id = data.loadId;
        if (load.cancelRequested) break;
        if (data.loading === null) {
          const selected = readPlaylist(data.selectedPlaylist);
          if (String(selected.id) !== String(sourceId)) throw invalidResponse();
          result = { selected, catalog: readCatalog(data.catalog, selected), simulation: readSimulation(data.simulation) };
          break;
        }
        Object.assign(load, readCatalogLoading(data.loading, load));
        updateControls();
        if (performance.now() >= deadline) throw new ApiError("CATALOG_TIMEOUT", "The five-minute catalog budget was reached. Load again when ready.");
        // Sequential pages belong only to this explicit load operation, never to background polling.
        if (load.cancelRequested) break;
        data = await request("/api/catalog/step", { method: "POST", body: { loadId: load.id } });
      }
    } catch (error) {
      failure = error;
      load.stopping = true;
      updateControls();
    } finally {
      // Send/settle cancellation before forgetting the job, even after a lost step response.
      if (load.cancelRequested || failure) await cancelCatalogLoad(load);
      state.catalogLoad = null;
    }
    if (load.cancelRequested) {
      const expired = [failure, load.cancelError].some((error) => ["SESSION_EXPIRED", "BEEFWEB_AUTHENTICATION_FAILED"].includes(error?.code));
      if (expired) resetLocalConnection();
      const unconfirmed = !load.cancelled && Boolean(load.cancelError || failure);
      state.catalogMessage = load.cancelled ? "Load cancelled. No partial catalog is used. Load again when ready."
        : unconfirmed ? "Loading cancelled in this tab; server cancellation could not be confirmed. No further pages or retries will be sent. No partial catalog is used; load again to replace any server result."
          : "Loading stopped in this tab. Any completed result was not adopted; no partial catalog is used. Load again to replace the server result.";
      clearError();
      connectionStatus(expired ? "Load stopped; the session ended. Reconnect to load again."
        : unconfirmed ? "Load stopped locally; cancellation on the service is unconfirmed."
          : "Load stopped. No further catalog pages will be requested.", expired || unconfirmed ? "attention" : "connected");
      return ui["catalog-status"];
    }
    if (failure) {
      const sessionFailure = [failure, load.cancelError].find((error) => ["SESSION_EXPIRED", "BEEFWEB_AUTHENTICATION_FAILED"].includes(error?.code));
      const error = sessionFailure ?? (failure instanceof ApiError ? failure : invalidResponse());
      const cleanup = load.id
        ? load.cancelled ? " The known load job was cancelled." : " Cancellation of the known job was attempted but could not be confirmed."
        : " No job ID was confirmed, so this tab could not cancel a possible server job.";
      throw new ApiError(error.code, `${error.message}${cleanup} No page was retried. Load again; no partial catalog is used.`, error.status);
    }
    const { selected, catalog, simulation } = result;
    state.selectedPlaylist = selected;
    state.playlists = state.playlists.map((playlist) => String(playlist.id) === String(selected.id) ? selected : playlist);
    state.catalog = catalog;
    state.preferenceKeys = {
      artists: new Set(catalog.artists.map(preferenceKey)), genres: new Set(catalog.genres.map(preferenceKey)),
    };
    renderCatalog();
    acceptSimulation(simulation, "Catalog ready. Start Live Party now or try the simulation first. The default preview uses source order and variety only.");
    renderPlaylists(ui["playlist-select"].value);
    renderSource();
    return ui["live-status"];
  });
}

ui["load-catalog-button"].addEventListener("click", loadCatalog);

ui["prepare-playback-button"].addEventListener("click", () => {
  if (state.operation !== null || ui["prepare-playback-button"].disabled) return;
  void runOperation("prepare", () => playbackRequest("prepare", "/api/playback/prepare", { method: "POST", body: {} }));
});

ui["playback-confirm"].addEventListener("change", () => updatePlaybackControls());
ui["start-playback-button"].addEventListener("click", () => {
  if (state.operation !== null || ui["start-playback-button"].disabled || !ui["playback-confirm"].checked) return;
  void runOperation("start", () => playbackRequest("start", "/api/playback/start", { method: "POST", body: { confirm: true } }));
});

ui["check-playback-button"].addEventListener("click", () => {
  if (state.operation !== null || ui["check-playback-button"].disabled) return;
  void runOperation("check-playback", () => playbackRequest("check-playback", "/api/playback"));
});

ui["release-playback-button"].addEventListener("click", () => {
  if (ui["release-playback-button"].disabled) return;
  if (playbackOperations.has(state.operation)) void releasePlayback();
  else void runOperation("release-playback", releasePlayback);
});

function renderGuests() {
  ui["quick-guests"].replaceChildren(...state.guests.map((guest) => {
    const row = element("li", "guest-row");
    row.dataset.guestId = guest.id;
    const detail = element("div");
    const tastes = [...guest.artists.map((v) => `Artist: ${v}`), ...guest.genres.map((v) => `Genre: ${v}`)];
    detail.append(element("strong", "", guest.name), element("span", "guest-place"), element("p", "field-help", tastes.join(" · ")));
    const button = element("button", "button button-secondary", "Join");
    button.type = "button";
    button.addEventListener("click", () => {
      if (button.disabled || state.operation !== null || !appliedScenarioReady()) return;
      // Submit an absolute scenario, not a toggle. Keep the last confirmed draft until acknowledged.
      const current = state.simulation.scenario;
      const leaving = current.groups.some((group) => group.id === guest.id);
      const groups = leaving ? current.groups.filter((group) => group.id !== guest.id) : [...current.groups, guest];
      const scenario = { ...current, groups };
      if (!fitsScenarioBody(scenario)) return;
      void runOperation("attendance", async () => {
        const data = await request("/api/simulation", { method: "POST", body: scenario });
        acceptSimulation(readSimulation(data.simulation), `${guest.name} ${leaving ? "left" : "joined"}. Picks updated; simulated history is unchanged.`);
        return button;
      });
    });
    row.append(detail, button);
    return row;
  }));
}

ui["generate-guests-button"].addEventListener("click", () => {
  if (ui["generate-guests-button"].disabled || state.operation !== null) return;
  void runOperation("guests", async () => {
    const data = await request("/api/simulation/guests");
    state.guests = readGuests(data.guests);
    renderGuests();
    connectionStatus("Roster ready. Generating guests does not change attendance or playback.", "connected");
    return ui["quick-guests"].querySelector("button") ?? ui["quick-status"];
  });
});

ui["add-group-button"].addEventListener("click", () => {
  if (state.operation !== null || !simulatorReady() || state.draft.groups.length >= 12) return;
  groupCounter += 1;
  const id = globalThis.crypto?.randomUUID ? `g-${globalThis.crypto.randomUUID()}` : `g-${groupCounter}`;
  const group = { id, name: `Group ${groupCounter}`, count: 1, artists: [], genres: [] };
  state.draft.groups.push(group);
  const editor = createGroupEditor(group);
  ui.groups.append(editor);
  markDraftChanged();
  const name = editor.querySelector('[data-field="name"]');
  name.focus();
  name.select();
});

for (const [id, key] of [["policy", "policy"], ["host-influence", "hostInfluence"], ["variety", "variety"]]) {
  function updateSetting() {
    if (state.operation !== null || !simulatorReady()) return;
    state.draft.settings[key] = key === "policy" ? ui[id].value : Number(ui[id].value);
    markDraftChanged(false);
  }
  if (key !== "policy") ui[id].addEventListener("input", updateSetting);
  ui[id].addEventListener("change", () => {
    updateSetting();
    if (liveRunning() && !state.manualDraftDirty && !state.simulationUncertain && state.simulation) {
      ui["scenario-form"].requestSubmit();
    }
  });
}

ui["scenario-form"].addEventListener("invalid", (event) => {
  if (ui["taste-tools"].contains(event.target)) ui["taste-tools"].open = true;
}, true);

ui["scenario-form"].addEventListener("submit", (event) => {
  event.preventDefault();
  if (state.operation !== null || !simulatorReady() || !validateDraft()) return;
  const focused = document.activeElement;
  const focusedId = focused?.id;
  const selection = focused?.type === "text" ? [focused.selectionStart, focused.selectionEnd] : null;
  void runOperation("apply", async () => {
    const data = await request("/api/simulation", { method: "POST", body: state.draft });
    acceptSimulation(readSimulation(data.simulation), "Changes applied. Simulated history is preserved. Simulate next track only advances this preview.");
    const target = document.getElementById(focusedId) ?? ui["apply-simulation-button"];
    if (selection && target.type === "text") target.setSelectionRange(...selection);
    return target;
  });
});

for (const [id, operation, path] of [
  ["next-track-button", "next", "/api/simulation/next"],
  ["reset-simulation-button", "reset", "/api/simulation/reset"],
]) {
  ui[id].addEventListener("click", () => {
    if (state.operation !== null || !simulatorReady() || state.draftDirty || state.simulationUncertain || !state.simulation
      || (operation === "next" ? state.simulation.queue.length === 0 : state.simulation.history.length === 0)) return;
    void runOperation(operation, async () => {
      const data = await request(path, { method: "POST", body: {} });
      acceptSimulation(readSimulation(data.simulation), operation === "next"
        ? "One selection added to simulated history; the preview was recomputed. No audio or player queue changes."
        : "Simulated history cleared. The applied scenario is unchanged; compare policies from this fresh history.", false);
      return operation === "next" && state.simulation.queue.length ? ui[id] : ui["simulation-status"];
    });
  });
}

ui.address.addEventListener("input", () => ui.address.setCustomValidity(""));
ui["connection-form"].addEventListener("submit", (event) => {
  event.preventDefault();
  if (state.operation !== null || state.sessionToken) return;

  ui.address.setCustomValidity("");
  try {
    const address = new URL(ui.address.value.trim());
    if (!["http:", "https:"].includes(address.protocol) || address.username || address.password || address.search || address.hash) {
      ui.address.setCustomValidity("Use an HTTP or HTTPS base address without embedded credentials, query parameters or a fragment.");
    }
  } catch {
    ui.address.setCustomValidity("Enter a complete Beefweb address, starting with http:// or https://.");
  }
  if (!ui["connection-form"].reportValidity()) return;

  const credentials = { address: ui.address.value.trim(), username: ui.username.value, password: ui.password.value };
  clearCredentialFields();
  void runOperation("connect", async () => {
    clearSimulator();
    const pending = request("/api/connect", { method: "POST", body: credentials, authenticated: false });
    // request() serializes synchronously, so do not retain a second credential copy while awaiting it.
    credentials.username = "";
    credentials.password = "";
    const data = await pending;
    const playlists = readPlaylists(data.playlists);
    if (
      typeof data.sessionToken !== "string" || !data.sessionToken
      || !isRecord(data.connection) || typeof data.connection.address !== "string"
      || !isRecord(data.connection.player) || data.selectedPlaylist !== null
    ) {
      throw invalidResponse();
    }
    state.sessionToken = data.sessionToken;
    state.playlists = playlists;
    state.selectedPlaylist = null;
    state.selectionUncertain = false;
    state.disconnectUnconfirmed = false;
    const player = data.connection.player;
    const label = (value) => typeof value === "string" && value.trim() ? value : "Not reported";
    ui["player-name"].textContent = label(player.name);
    ui["player-version"].textContent = label(player.version);
    ui["plugin-version"].textContent = label(player.pluginVersion);
    ui["connected-address"].textContent = data.connection.address;
    renderPlaylists();
    renderSource();
    connectionStatus("Connected. Read-only access verified; foobar2000 is unchanged.", "connected");
    return playlists.some((playlist) => playlist.itemCount > 0) ? ui["playlist-select"] : ui["source-status"];
  });
});

ui["change-source"].addEventListener("click", () => {
  if (ui["change-source"].disabled) return;
  state.sourceOpen = !state.sourceOpen;
  updateControls();
  if (state.sourceOpen) ui["playlist-select"].focus();
});

ui["playlist-select"].addEventListener("change", updateControls);
ui["source-form"].addEventListener("submit", async (event) => {
  event.preventDefault();
  const candidate = candidatePlaylist();
  const shortcut = event.submitter === ui["load-all-button"];
  if (state.operation !== null || liveControlsPlayer() || !state.sessionToken || state.selectionUncertain
    || state.disconnectUnconfirmed || !candidate || !candidate.itemCount
    || (shortcut && (state.catalog || candidate !== allMusicPlaylist()))) return;
  if (state.selectedPlaylist?.id === candidate.id) {
    if (shortcut) loadCatalog();
    return;
  }

  await runOperation("source", async () => {
    const data = await request("/api/source", { method: "POST", body: { playlistId: candidate.id } });
    const selected = readPlaylist(data.selectedPlaylist);
    if (selected.itemCount === 0 || String(selected.id) !== String(candidate.id)
      || typeof data.catalogInvalidated !== "boolean") throw invalidResponse();
    if (data.catalogInvalidated || (state.catalog && String(state.catalog.sourceId) !== String(selected.id))) {
      clearSimulator("Source selected. Load its catalog to start a new scenario; the old catalog and simulated history were cleared.");
    }
    state.selectedPlaylist = selected;
    state.playlists = state.playlists.map((playlist) => String(playlist.id) === String(selected.id) ? selected : playlist);
    renderPlaylists(selected.id);
    renderSource();
    connectionStatus("Connected. Source selected in app memory only; foobar2000 is unchanged.", "connected");
    return ui["source-status"];
  });
  if (shortcut && state.selectedPlaylist?.id === candidate.id && !state.catalog) loadCatalog();
});

ui["refresh-button"].addEventListener("click", () => {
  if (state.operation !== null || liveControlsPlayer() || !state.sessionToken || state.disconnectUnconfirmed) return;
  const draftId = ui["playlist-select"].value;
  void runOperation("refresh", async () => {
    const data = await request("/api/playlists");
    const playlists = readPlaylists(data.playlists);
    const selected = readSelected(data.selectedPlaylist, playlists);
    if (typeof data.selectionCleared !== "boolean" || (data.selectionCleared && selected !== null)
      || typeof data.catalogInvalidated !== "boolean") throw invalidResponse();
    const cleared = data.selectionCleared || (state.selectedPlaylist !== null && selected === null);
    if (data.catalogInvalidated || cleared || (state.catalog && String(state.catalog.sourceId) !== String(selected?.id))) {
      clearSimulator("Refresh invalidated the catalog. Load a verified source again; the previous scenario and simulated history were cleared.");
    }
    state.playlists = playlists;
    state.selectedPlaylist = selected;
    state.selectionUncertain = false;
    renderPlaylists(draftId);
    renderSource();
    if (cleared) {
      ui["source-status"].textContent = "Refresh cleared the previous source selection because it is no longer usable. No source is selected. Choose another non-empty playlist when available.";
    }
    connectionStatus("Connected. Playlists refreshed; foobar2000 is unchanged.", "connected");
    return ui["refresh-button"];
  });
});

ui["disconnect-button"].addEventListener("click", () => {
  if (state.operation !== null || !state.sessionToken) return;
  void runOperation("disconnect", async () => {
    invalidateLiveRequests();
    if (liveControlsPlayer()) state.liveUncertain = true;
    clearSimulator();
    const data = await request("/api/disconnect", { method: "POST", body: {} });
    if (data.disconnected !== true) throw invalidResponse();
    resetLocalConnection();
    connectionStatus("Disconnected. The local service confirmed that it cleared this session and its credentials.", "disconnected");
    return ui.address;
  });
});

ui["clear-local-button"].addEventListener("click", () => {
  if (state.operation !== null || !state.disconnectUnconfirmed) return;
  resetLocalConnection();
  clearError();
  connectionStatus("Cleared this tab only. Deletion on the service was not confirmed; an abandoned session expires after 30 minutes of inactivity.", "attention");
  ui.address.focus();
});

// Clear any form values restored by browser history, including a back/forward cache return.
window.addEventListener("pageshow", () => {
  clearCredentialFields();
  ui["playback-confirm"].checked = false;
  updatePlaybackControls();
});
resetLocalConnection();
