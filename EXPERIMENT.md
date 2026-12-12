# First experiment: local policy lab

## Direction and approved scope

MobMentality explores one host's shared music session adapting to the people present. It uses the host's existing foobar2000 source playlist with **simulated attendees**, an explained read-only preview and two opt-in ways to play: **Live Party** or a **fixed sequence**.

**Implemented and approved:** Beefweb connection and source selection; bounded, cancellable catalog loading; Quick Party guests with one-click attendance, manual group/host preferences and Democracy/Diplomacy controls; simulated history; a one-click Live start with adaptive refill; and a separate fixed Prepare/review/confirmed Start workflow. The implementation uses Node.js 24+ built-ins and plain browser HTML/CSS/JavaScript, without third-party packages.

This does **not** authorize automatic guest arrivals, player/network configuration changes, real guest access, persistent attendee profiles, external AI, or the entire historical feature set. The numerical defaults and formulas below are transparent prototype choices for comparison, not owner-mandated algorithms, measured satisfaction, or a promised share of songs.

See [README.md](README.md) for setup, workflow, connection boundaries, and proportional validation. Tests use synthetic tracks and generated fictional credentials. Private installation details, library observations, transcripts, and preservation records are excluded.

## Catalog snapshot

1. Select a nonempty source playlist. Selection changes only app memory. A unique nonempty case-insensitive `ALL MUSIC` match is suggested in the dropdown. With no catalog loaded, **Load ALL MUSIC** explicitly selects that source and starts the normal cancellable load. Neither connecting nor changing the dropdown initiates a load. Beefweb 0.10 has no direct Media Library query endpoint; a playlist containing the desired library tracks is the bridge. A normal playlist needs manual maintenance, whereas an existing autoplaylist may update in foobar2000. Its name does not establish its type.
2. Explicitly load fixed columns `$meta(artist)`, `$meta(title)`, `$meta(genre)`, `%length_seconds%`, and `%path%` through playlist-items GET requests. Raw paths exist during adapter response processing and are hashed with SHA-256 without trimming, case-folding, or normalization (`''`/`'?'` mean missing). Hashes, source indices, and fingerprints stay in server memory; no raw paths or private references go to the browser, logs, or app files. This is not anonymization. The app does not read music-file contents or modify files/tags.
3. Recheck the selected playlist ID, entry count, and reported total duration before and after sequential pages of **100**. Every page must have the expected offset, total count, and item count. Reject inconsistent loads; expose no partial catalog. The browser requests one page step at a time with progress and Cancel, without automatic retries.
4. Reject sources above **100,000 raw entries** or **32 MiB estimated metadata** rather than sampling. Charge every raw row before deduplication: 128 bookkeeping bytes plus UTF-8 artist/title/genre/hash bytes. This is an estimate, **not a total process heap cap**. A **five-minute cumulative budget**, including time between steps, is checked around reads; an in-flight request can add up to five seconds. Each response remains capped at **2 MiB**.
5. Trim tags; empty strings and `?` mean missing. Missing/zero duration is unknown. Do not invent titles from paths. Artist and genre values stay whole: commas and multi-value representations are not split.
6. For known paths, collapse identical fingerprints of `[pathHash, artist, title, genre, durationSeconds]`, using the adapter's projected tags without further case-folding. Different known paths remain distinct even with identical tags. Only missing-path rows use equal case-folded artist/title/genre/duration tuples when artist, title, and duration are known; incomplete ones remain separate. Keep the first occurrence in source order. Opaque track IDs refer to snapshot positions, not immutable file identity.
7. Count every raw path occurrence before deduplication. **All missing or shared paths are excluded from playback**, even identical duplicate rows, because `%subsong%` support/identity was not established. They remain available to simulation. Eligibility does not prove file availability or eliminate path aliases. The server-only reference map stores `{sourceIndex, pathHash, fingerprint, playable}`; public tracks expose only ID, tags, and duration.
8. Coverage counts describe retained tracks. Suggestions contain at most the first **1,000 sorted, case-insensitively distinct artists and genres each**, while counts report the full distinct totals. An absent suggestion is not proof of no catalog match; typed values are scored against the full retained pool.

This is **not an atomic or live catalog**. Foobar2000's Beefweb 0.10 implementation always reports playlist `totalTime` as zero; it adds no meaningful change protection there. Same-count replacement/reordering can escape load checks. Keep the source unchanged while loading and reload after edits. Missing-path metadata fallback can still collapse distinct recordings. Later playback fingerprint rechecks reduce, but do not eliminate, concurrent-edit races.

## Scenario and matching

- Up to **12 groups**, with a name (1–80 characters), stable session-local ID, **1–500 people** each, and **2,000 attendees** in total. One person is a group of one.
- Each group and the host can select up to **16 artists and 16 genres**, each 1–1,024 characters. Preferences are trimmed and case-insensitively deduplicated. Typed values absent from the suggestion lists are allowed and marked as not in suggestions; suggestions may be capped even when a value exists in the catalog.
- A selected dimension contributes a binary match: does the track's whole artist or genre field match any value in that list? Average the selected dimensions. With only genre selected, a genre match scores 1; with both selected, matching just one scores 0.5. Empty preferences score 0. Longer lists do not multiply one person's vote.
- Groups without tastes count as attendees but have no active influence. Groups whose tastes match no candidate receive an explicit notice; there is no hidden fallback. Missing tags do not match nonempty preferences.
- Manual group edits and tastes remain drafts until **Apply changes**. Policy and slider edits also require Apply unless Live is running with a synchronized scenario and no manual edits. In that case the browser applies a policy change or slider release, not each slider movement. Quick Party is a shortcut for one-person groups: one click applies an arrival or departure to the already-applied crowd. Both paths keep existing history; neither modifies music already playing.

**Quick Party:** Generate up to six fictional guests by sampling the full retained catalog in random order, without changing source order. Prefer contrasting whole genres (or distinct artists on genre-less tracks), then fill from other distinct artist/genre combinations. Each guest's tastes come from the same track. Sparse/untagged catalogs produce fewer/no guests rather than invented tags. Only roster generation is random: with the same candidate order, applied scenario, and history, ranking is deterministic.

The roster lives in this tab's memory; only guests currently present are included in the applied scenario. Returning guests keep their ID and tastes. Replacement is explicit and allowed only when all generated guests are outside. Catalog reload/invalidation or ending the session discards the roster. There is no attendance log, real guest identity, persistent profile, or saved scenario.

## Policies and score explanation

Defaults: **Democracy**, **20% requested host influence**, **50% variety**. Scores rank candidates; they are not probabilities or listener-satisfaction measurements.

For group `g`, let `m_g(t)` be its match to track `t`, and `n_g` its people count. Only groups with preferences enter the crowd denominator.

### Democracy

`crowd(t) = sum(n_g * m_g(t)) / sum(n_g)`

Every active simulated person contributes equally; splitting an otherwise identical group does not grant extra influence. If no groups have tastes, the crowd score is zero.

### Diplomacy

Over the last **10 simulated selections**, calculate each current group's mean match `r_g`, then:

`weight_g = n_g / (0.1 + r_g)`

`crowd(t) = sum(weight_g * m_g(t)) / sum(weight_g)`

With no recent selections, use population weights, so the first selection agrees with Democracy at the same settings. Later preview positions include earlier hypothetical choices in their recent window.

This is a **recent-taste representation heuristic**, not a fairness guarantee. It compares current tastes with past selections regardless of when a group arrived or changed preferences. A large population still matters; unavailable tastes do not magically produce available music. It does not enforce equal song allocations.

### Host blend and variety

The host uses the same artist/genre matching. Convert effective host influence to `h` in 0–1:

- Host preferences empty: effective influence is **0%**, with a notice when the request was nonzero.
- Host has preferences but no active crowd: effective influence is **100%**, with a notice.
- Otherwise use the requested percentage. Unmatched host tastes receive a notice and still score zero; they do not fabricate a match.

For the last ten simulated selections, `repeatTrack` is 1 if the candidate ID appears, otherwise 0; `repeatArtist` is 1 if its nonempty, case-folded artist appears, otherwise 0.

`penalty(t) = (variety / 100) * min(1, repeatTrack + 0.35 * repeatArtist)`

`score(t) = (1 - h) * crowd(t) + h * host(t) - penalty(t)`

Variety discourages repeats rather than banning them; a small catalog can repeat. Totals may be negative. With no crowd or host tastes, only variety and source-order ties determine selection.

The preview chooses up to **10 unique track IDs**, sequentially updating a hypothetical recent window. Equal full-precision scores retain original source order. Displayed components are rounded, so tiny differences can look like ties. Every choice shows metadata, component scores, effective blend, penalty, and people with any positive match. “Matched attendees” is not a satisfaction percentage and includes partial matches.

## Opt-in playback contract

### Live Party

**Start Live Party is explicit consent to start real audio.** No simulated steps, guests, or fixed preparation are required. Both modes use the same service-wide lease, dedicated output naming and narrow Beefweb operations below. They cannot control the player concurrently.

1. Start with empty observed history. Favor tracks with a known duration of at least **60 seconds** for the opening pair, scoring them with the applied scenario. If only one qualifies, open with it and score the remaining pool for the second slot. If none qualify, use the full eligible pool. This is an opening preference, not a catalog filter. Prepare the pair in a fresh playlist and start item 0 once. Require stopped playback (not paused), named Default order, Stop after current off, an empty explicit queue and confirmed playlist-write permission before creating, copying and starting. Confirm output and active item 0 before scheduling checks.
2. Check about **three seconds after each completed operation**. Checks never overlap. Verify the source ID/count, output ID/title/count and last two output fingerprints, queue, permissions, options and active playback item. Only the same index or the expected next index on that output is accepted. If the next track is already buffered, send no command. The player advances naturally; the service does not issue Next or another Play.
3. Count observed starts once per index. Keep up to **50** observed IDs separately from simulation; use the last ten for policy scoring. Rotate observed tracks to the end of a private candidate order to prefer unheard, then least recently played, tracks on exact ties. Avoid immediately repeating the current track when alternatives exist. One eligible track can repeat.
4. Once the buffered song starts, choose just one new song using the latest applied scenario. Verify its source row, the output tail and player guards before a singleton append. If the scenario changed during verification, defer the pick to the next check. After copying, verify the old tail plus appended row, source and playback. Never replace the current or buffered item. At **10,000 output entries**, yield when the final track starts.
5. Stop issuing commands on observed pause, stop, playback outside the output, an unexpected index, changed guards, verification failure, or timeout. A yielded run drops the lease; an uncertain write keeps it until release or session disposal. Neither state triggers an automatic restart, retry, rollback, Stop or deletion. Release cancels future work but cannot undo an in-flight request. Playlists persist in foobar2000.

**Locating playback:** Beefweb 0.10 reads playback state separately from the playing item's location. A valid `playing` response with `playlistId: ""`, `playlistIndex: -1` and `index: -1` means the location is unavailable, not that item 0 is confirmed. Both modes can observe again after a successful Start while still stopped or waiting for that location; during Live playback only the exact unavailable-location state gets this allowance. At most four follow-up observations use 100, 250, 500 and 1,000 ms delays. Release and expiry still gate every read. Failed requests, malformed references, pause, a stop after confirmed playback, or a different playlist are not treated as startup delays. No write is repeated. Without a verified location, no further copies are sent.

A Start or check has a 120-second service budget, plus any bounded in-flight request. The browser waits up to 180 seconds for Start. While running it reads the local snapshot about every **six seconds**; this renews idle expiry but service checks do not. A failed browser request stops automatic status reads. Use **Check live status** or **Release Live Party** explicitly; a lost browser response does not mean the server stopped.

Checks are not atomic. Interventions between observations, a manual advance to the expected song, and edits outside the verified rows can go unnoticed. Slow connections or very short songs can run out of buffered music. Do not edit the source or output during a run. Inspect foobar2000 if the outcome is unclear.

### Fixed sequence

**Prepare is a write, but not a Play command.** It scores only playback-eligible tracks with the applied scenario and eligible entries from simulated history, then copies up to ten unique picks. This can differ from the full-catalog preview; the returned prepared list must be reviewed separately. Actual listening is not observed for ranking or added to simulated history.

- Create a fresh `MobMentality - <16 random hex characters>` output with `setCurrent:false`. Never adopt a playlist by name; reject returned IDs already present before creation or equal to the source ID. Existing playlists are not deliberately modified.
- Recheck the selected source row's fingerprint before each copy. Copy **one index per request**, because Beefweb sorts multi-index selections and could otherwise lose rank order. Verify output ID, title, count, fingerprints, and order around copies; check playlist-write permission and refuse further copies if the output is already active in playback. Another playlist may continue playing during preparation.
- Prepare/Start operations each have a **120-second service budget**, checked around requests, plus up to five seconds for an in-flight request. The browser waits up to 180 seconds. Release remains available while the operation is pending.
- **Start** requires a prepared output, `{confirm:true}`, and a fresh output verification. Require an empty explicit play queue, stopped (not paused/playing) player, playback order named exactly **`Default`**, Stop after current false, and confirmed playlist-write permission. Do not infer the order from numeric index zero or silently normalize settings; unknown/malformed options fail closed. The exact name is a conservative compatibility policy, not support for every localized/custom order.
- Send one Start request for output item 0, then verify output content and observe that item playing. Start activates the output playlist. Successful observation is a momentary check, not monitoring or a guarantee of the rest of the sequence.
- There is no automatic retry, delete, rollback, queue clearing, or compensating Stop. A lost acknowledgement may follow a completed write. A failed Start preflight with no write may leave the preparation available for review/confirmation again; an uncertain write blocks Start until release and a new preparation. Status checks read only service memory, not current player state.
- Keep source/output playlists and player controls unchanged during preparation/start. Beefweb has no revisions, conditional compare-and-copy/play, or idempotency keys; checks cannot close the gap between verification and mutation. Cancellation/release cannot undo a request already sent.
- **Release is not Stop.** It revokes further commands; created playlists and audio remain in foobar2000. Partial/uncertain output is retained for manual inspection, not automatically cleaned up. A fixed sequence does not refill or respond to group changes after Start.

### Beefweb contract

The adapter exposes only these operations, with bounded responses and no redirects, proxies, or retries:

| Upstream route | Use |
|---|---|
| `GET /api/player` | Player identity; playback state, named options, and permissions for playback checks. |
| `GET /api/playlists` | Source/output existence, IDs, counts, and labels. `isCurrent` is selection, not proof of playback. |
| `GET /api/playlists/{id}/items/{offset}:{count}?columns=...` | Fixed five-column metadata projection above, 1–100 rows within the first 100,000. |
| `GET /api/playqueue` | Start preflight and Live checks; at most 10,000 projected entries accepted. |
| `POST /api/playlists/add` with `{title,setCurrent:false}` | Create a new dedicated output; expect its playlist info. |
| `POST /api/playlists/{sourceId}/{outputId}/items/copy` with `{items:[index],targetIndex:-1}` | Append one verified source item; expect HTTP 204. |
| Bodyless `POST /api/player/play/{outputId}/0` | Explicitly start the first output item; expect HTTP 204. |

No endpoint changes volume, player/network settings, files/tags, or the explicit queue. Read-only simulation means no requested playback/configuration mutation, not a guarantee that Beefweb itself never persists internal state such as assigned playlist IDs.

## Session lifecycle and local API

The service keeps the catalog, applied scenario, last **50 simulated selections**, Live run and playback snapshots in each tab's memory-only session. Credentials and app state are not exported or saved; output playlists persist in foobar2000. Existing Host, Origin, custom-header, session-token, private-target, DNS-pinning, redirect, and sanitized-error boundaries still apply.

| Local route | Effect |
|---|---|
| `POST /api/catalog` with `{}` | Clear old catalog/scenario/history and release both playback modes, then read the first page. Return progress or a completed summary/default simulation/source. |
| `POST /api/catalog/step` with `{loadId}` | Read the next page of that job; no parallel steps or page retries. |
| `POST /api/catalog/cancel` with `{loadId}` | Discard that job or its just-completed result; allowed while a read is pending. |
| `GET /api/simulation/guests` | Return `{guests}` drawn from the session's loaded catalog. No upstream call or change to the scenario, history, or preparation. |
| `POST /api/simulation` with `{groups, host, settings}` | Apply a manual draft or the whole desired crowd after Join/Leave. Recompute using existing history; no upstream call. |
| `POST /api/simulation/next` with `{}` | Append only the current first preview ID to history and recompute; no upstream call or audio. |
| `POST /api/simulation/reset` with `{}` | Clear history, retaining the applied scenario; no upstream call. |
| `POST /api/live/start` with `{confirm:true}` | Acquire control, buffer the first two picks, start real audio once and schedule checks. |
| `GET /api/live` | Read this session's last Live snapshot, without contacting the player. |
| `POST /api/live/release` with `{}` | Revoke Live commands, including during startup or a check. No upstream cleanup. |
| `POST /api/playback/prepare` with `{}` | Acquire the service-wide control lease and prepare a fresh output without audio. |
| `POST /api/playback/start` with `{confirm:true}` | Guarded, explicit Start for this session's prepared output. |
| `POST /api/playback/release` with `{}` | Revoke further commands without upstream cleanup, even during Prepare/Start. |
| `GET /api/playback` | Return this session's memory snapshot, even during a pending operation; no player request. |

Progress has shape `{loading:{id,loadedEntries,totalEntries,maxEntries}}`; completion returns `{catalog,simulation,selectedPlaylist,loading:null,loadId}`. The retained `loadId` permits cancellation even when the last/only page finished before Cancel arrived. Cancel returns `{cancelled:true}`.

Live routes return `{live:{status,message,playlist,current,next,playedCount}}` on success. A failed Start can include the terminal `live` snapshot alongside the error so the console can show a specific reason immediately, without treating a known refusal as a lost response. States are `none`, `starting`, `running`, `yielded`, `uncertain`, and `released`. Track fields are public metadata or `null`; `next` can be absent during refill. `playedCount` counts observed starts, not completed listens. The output count is the last verified value.

Fixed playback routes return `{playback:{status,playlist,tracks,message}}`; states are `none`, `preparing`, `prepared`, `starting`, `started`, `uncertain`, and `released`. During incomplete/uncertain preparation, `tracks` may describe the attempted plan rather than completed copies; `playlist.itemCount` is the last verified count. Only successful preparation confirms the whole sequence, and snapshots are not live player state.

Simulation scenario bodies have a **64 KiB** cap; other JSON requests retain the **8 KiB** cap. Invalid scenarios do not overwrite applied state. Source and refresh responses include `catalogInvalidated` when a loaded snapshot is cleared.

- The browser locks source controls while Live holds control. Selecting a different source or detecting changed count/duration, removal, or emptiness on refresh clears the catalog and simulation and releases both modes. Refreshing an unchanged source preserves them. Source titles are labels, not snapshot versions.
- Every reload clears groups, preferences, and history even when it fails or is cancelled. A failed/partial load cannot be simulated. Abandoned jobs expire after five minutes; cancellation prevents a pending read from publishing a late catalog. A lost response is not retried; a new load replaces any unconfirmed result.
- Applying a valid draft preserves history. Restarting preserves the scenario. Apply/Next/Restart release a fixed preparation but leave Live running; invalid scenarios do not replace state or revoke a preparation. For policy comparisons, apply the desired policy then restart history; no simulation step plays audio. Draft edits block Prepare/Start in the UI and clear confirmation.
- One session holds the playback lease across the entire local service, even for different Beefweb addresses/hostname aliases. Release during an operation retains the lease until its in-flight work settles. Another tab must wait for release, yield or session disposal. The lease does not exclude manual player actions, other apps, or a second service process.
- A lost simulation response may follow a completed step. The UI hides uncertain results, retains the draft, and blocks Next/Restart until Apply synchronizes with server history. It never retries an advance automatically.
- Disconnect, detected authentication rejection, idle expiry (30 minutes), or service shutdown disposes the session and revokes future writes without stopping audio/deleting output. Upstream authentication rejection can also be detected by Live checks. Reloading/closing a tab loses its token but does not guarantee immediate server-side disposal or release: Live may continue for up to 30 minutes without a browser heartbeat. Release or disconnect first.

## Fixture acceptance checks

- Contrasting populations, arrivals/departures, changed preferences, host-only/no-preference cases, unmatched tastes, and different policy settings have deterministic, explained outcomes.
- Sequential previews use hypothetical history without advancing it. Next commits one selection; reset clears only history; lost-response recovery does not duplicate a step.
- Missing metadata, distinct/shared/missing paths, malformed pages, source changes, 100,000-entry and estimated metadata limits, cumulative budgets, cancellation races, and failed reloads have explicit outcomes. Large-pool scoring is exercised with synthetic tracks.
- Sessions are isolated and bounded. Expired/disconnected sessions cannot be resurrected by pending reads or issue later writes. Routes retain existing request-security boundaries; the playback lease survives release until an in-flight write settles.
- Playback fixtures cover ranked singleton copies, fresh IDs, unchanged source, permissions, stopped/order/queue guards, source/output tampering, lost acknowledgements, deadlines, release, and expiry. Live fixtures also cover one-song buffering, tie rotation, attendance changes, mid-refill edits, manual intervention, shared control and idle expiry. Simulation routes issue no upstream calls; playback writes are limited to the three specified types.
- Browser fixtures cover editor drafts, metadata text rendering, policy controls, catalog progress/cancel, invalidation, the ALL MUSIC shortcut, Live start, attendance, settings, refill, status and release, fixed prepare/review/confirmation/Start/release, lost-response recovery without duplicate Start, and no persistent browser storage. They use a fake player, not real audio.

Automated catalog/playback checks use fixtures; do not start real audio as an agent test or log/export real catalogs as routine evidence.

## Known limitation and proposed upgrades

**Intermittent errors:** A fixture reproduces an invalid-response failure when playback begins before the active item's location is available. This previously left the initial two songs in the output without starting the monitor. Bounded observation handles this transition. It is not yet established that every real-player failure has this cause. If a failure recurs, the Live panel identifies which operation failed without exposing raw player responses.

**Implemented in Quick Party:** generated fictional guests, immediate Join/Leave, and stable tastes on re-entry. After a lost attendance response, the UI blocks further moves and hides the unconfirmed preview; explicit Apply restores the retained draft using current server history. Successful moves revoke a prepared Start, not audio or output playlists.

**Still proposed:**

- **Let one person change tastes with their mood.** The same guest could choose different preferences for a *hardcore party night*, a *workout mix*, or *coffee shop vibes* without becoming a different guest. Explore how the current moods of people present could shape a shared **mob mood** and influence upcoming picks. How conflicting moods blend with each other and with host preferences is an open design question.

## Next steps and deferred work

1. **Triage the intermittent errors.** If one recurs during normal use, note the control used, the exact message with private details removed, and what actually happened in foobar2000. Do not repeat Prepare or Start just to reproduce an error; the first request may have completed.
2. **Owner-operated Live trial.** Start with no crowd, let playback advance naturally, then join or remove a guest. Check that the buffered song stays put, subsequent slots refill, and Release leaves audio and output intact. Fixture success does not establish real-player timing or compatibility.
3. **Consider real guests later.** Decide access, consent, retention, deletion, expiry, and unwanted-influence controls before opening participation. A local lab is not a deployed guest service.

Historical proximity detection, requests, persistent profiles, streaming integrations, external AI, and cloud infrastructure remain deferred. Discovery metadata, authorized playback, and music-use rights remain separate questions; a local file or subscription does not settle public/commercial music-use rights. Follow [CONTRIBUTING.md](CONTRIBUTING.md) before publication or integration.

## Official references

- [Beefweb component listing](https://www.foobar2000.org/components/view/foo_beefweb)
- [Beefweb 0.10 API specification](https://github.com/hyperblast/beefweb/blob/v0.10/docs/player-api.yml)
- [Beefweb 0.10 configuration guide](https://github.com/hyperblast/beefweb/blob/v0.10/docs/advanced-config.md)
- [Named player options](https://github.com/hyperblast/beefweb/blob/v0.10/cpp/server/foobar2000/player_options.cpp) and [JSON serialization](https://github.com/hyperblast/beefweb/blob/v0.10/cpp/server/player_api_json.cpp)
- [Playlist implementation](https://github.com/hyperblast/beefweb/blob/v0.10/cpp/server/foobar2000/player_playlists.cpp), [playback and active-item lookup](https://github.com/hyperblast/beefweb/blob/v0.10/cpp/server/foobar2000/player_control.cpp) and [active-item JSON](https://github.com/hyperblast/beefweb/blob/v0.10/cpp/server/player_api_json.cpp)
- [Upstream playlist tests, including path-column usage](https://github.com/hyperblast/beefweb/blob/v0.10/js/api_tests/src/playlists_api_tests.js)

These versioned references were checked for this playback slice. Newer compatible responses are accepted, but no unverified subsong column, fixed numeric playback-order meaning, or transactional guarantee is assumed.

Documentation: SLP and Alder.
