# First experiment: local policy lab

## Direction and approved scope

MobMentality explores one host's shared music session adapting to the people present. The experiment uses the host's existing foobar2000 source playlist with **simulated attendees and a read-only queue preview**, plus a separately confirmed **fixed-sequence playback** milestone.

**Implemented and approved:** Beefweb connection and source selection; larger, cancellable catalog loading; preview-only Quick Party guests with one-click attendance, manual group/host preferences and Democracy/Diplomacy controls; explained previews and simulated history; preparation of a fresh dedicated output playlist without audio; and a separate, explicitly confirmed Start. The implementation uses Node.js 24+ built-ins and plain browser HTML/CSS/JavaScript, without third-party packages.

This does **not** authorize continuous adaptive refill, player/network configuration changes, real guest access, persistent attendee profiles, external AI, or the entire historical feature set. The numerical defaults and formulas below are transparent prototype choices for comparison, not owner-mandated algorithms, measured satisfaction, or a promised share of songs.

See [README.md](README.md) for setup, workflow, connection boundaries, and proportional validation. Tests use synthetic tracks and generated fictional credentials. Private installation details, library observations, transcripts, and preservation records are excluded.

## Catalog snapshot

1. Select a nonempty source playlist. Selection changes only app memory. A unique, nonempty case-insensitive `ALL MUSIC` match is suggested in the dropdown, never selected/loaded on the user's behalf. Beefweb 0.10 has no direct Media Library query endpoint; a playlist containing the desired library tracks is the bridge. A normal playlist needs manual maintenance, whereas an existing autoplaylist may update in foobar2000. Its name does not establish its type.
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
- Manual group edits, host tastes, and policy changes remain drafts until **Apply changes**. Quick Party is a shortcut for one-person groups: one click applies an arrival or departure to the already-applied crowd. Both paths keep existing history; neither modifies music already playing.

**Quick Party:** Generate up to six fictional guests by sampling the full retained catalog in random order, without changing source order. Prefer contrasting whole genres (or distinct artists on genre-less tracks), then fill from other distinct artist/genre combinations. Each guest's tastes come from the same track. Sparse/untagged catalogs produce fewer/no guests rather than invented tags. Only roster generation is random: with the same catalog order, applied scenario, and history, ranking is deterministic.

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
| `GET /api/playqueue` | Start preflight; at most 10,000 projected entries accepted. |
| `POST /api/playlists/add` with `{title,setCurrent:false}` | Create a new dedicated output; expect its playlist info. |
| `POST /api/playlists/{sourceId}/{outputId}/items/copy` with `{items:[index],targetIndex:-1}` | Append one verified source item; expect HTTP 204. |
| Bodyless `POST /api/player/play/{outputId}/0` | Explicitly start the first output item; expect HTTP 204. |

No endpoint changes volume, player/network settings, files/tags, or the explicit queue. Read-only simulation means no requested playback/configuration mutation, not a guarantee that Beefweb itself never persists internal state such as assigned playlist IDs.

## Session lifecycle and local API

The service keeps the catalog, applied scenario, last **50 simulated selections**, and playback snapshot in each tab's memory-only session. Credentials and app state are not exported or saved; explicitly prepared output playlists persist in foobar2000. Existing Host, Origin, custom-header, session-token, private-target, DNS-pinning, redirect, and sanitized-error boundaries still apply.

| Local route | Effect |
|---|---|
| `POST /api/catalog` with `{}` | Clear old catalog/scenario/history and revoke prepared Start, then read the first page. Return progress or a completed summary/default simulation/source. |
| `POST /api/catalog/step` with `{loadId}` | Read the next page of that job; no parallel steps or page retries. |
| `POST /api/catalog/cancel` with `{loadId}` | Discard that job or its just-completed result; allowed while a read is pending. |
| `GET /api/simulation/guests` | Return `{guests}` drawn from the session's loaded catalog. No upstream call or change to the scenario, history, or preparation. |
| `POST /api/simulation` with `{groups, host, settings}` | Apply a manual draft or the whole desired crowd after Join/Leave. Recompute using existing history; no upstream call. |
| `POST /api/simulation/next` with `{}` | Append only the current first preview ID to history and recompute; no upstream call or audio. |
| `POST /api/simulation/reset` with `{}` | Clear history, retaining the applied scenario; no upstream call. |
| `POST /api/playback/prepare` with `{}` | Acquire the service-wide control lease and prepare a fresh output without audio. |
| `POST /api/playback/start` with `{confirm:true}` | Guarded, explicit Start for this session's prepared output. |
| `POST /api/playback/release` with `{}` | Revoke further commands without upstream cleanup, even during Prepare/Start. |
| `GET /api/playback` | Return this session's memory snapshot, even during a pending operation; no player request. |

Progress has shape `{loading:{id,loadedEntries,totalEntries,maxEntries}}`; completion returns `{catalog,simulation,selectedPlaylist,loading:null,loadId}`. The retained `loadId` permits cancellation even when the last/only page finished before Cancel arrived. Cancel returns `{cancelled:true}`. Playback routes return `{playback:{status,playlist,tracks,message}}`; states are `none`, `preparing`, `prepared`, `starting`, `started`, `uncertain`, and `released`. During incomplete/uncertain preparation, `tracks` may describe the attempted plan rather than completed copies; `playlist.itemCount` is the last verified count. Only successful preparation confirms the whole sequence, and snapshots are not live player state.

Simulation scenario bodies have a **64 KiB** cap; other JSON requests retain the **8 KiB** cap. Invalid scenarios do not overwrite applied state. Source and refresh responses include `catalogInvalidated` when a loaded snapshot is cleared.

- Selecting a different source or detecting changed count/duration, removal, or emptiness clears the catalog and simulation. Refreshing an unchanged source preserves them. Source titles are labels, not snapshot versions.
- Every reload clears groups, preferences, and history even when it fails or is cancelled. A failed/partial load cannot be simulated. Abandoned jobs expire after five minutes; cancellation prevents a pending read from publishing a late catalog. A lost response is not retried; a new load replaces any unconfirmed result.
- Applying a valid draft preserves history. Restarting preserves the scenario. Apply/Next/Restart release prior playback preparation; invalid scenarios do not replace state or revoke it. For policy comparisons, apply the desired policy then restart history; no simulation step plays audio. Draft edits block Prepare/Start in the UI and clear confirmation.
- One session holds the playback lease across the entire local service, even for different Beefweb addresses/hostname aliases. Release during an operation retains the lease until its in-flight work settles. Another tab must wait for release or session disposal. The lease does not exclude manual player actions, other apps, or a second service process.
- A lost mutation response may follow a completed step. The UI hides uncertain results, retains the draft, and blocks Next/Restart until Apply synchronizes with server history. It never retries an advance automatically.
- Disconnect, detected authentication rejection, idle expiry (30 minutes), or service shutdown disposes the session and revokes future writes without stopping audio/deleting output. There is no background authentication check: rejection is detected only during explicit upstream operations. Reloading/closing a tab loses its token but does not guarantee immediate server-side disposal or lease release; disconnect first.

## Fixture acceptance checks

- Contrasting populations, arrivals/departures, changed preferences, host-only/no-preference cases, unmatched tastes, and different policy settings have deterministic, explained outcomes.
- Sequential previews use hypothetical history without advancing it. Next commits one selection; reset clears only history; lost-response recovery does not duplicate a step.
- Missing metadata, distinct/shared/missing paths, malformed pages, source changes, 100,000-entry and estimated metadata limits, cumulative budgets, cancellation races, and failed reloads have explicit outcomes. Large-pool scoring is exercised with synthetic tracks.
- Sessions are isolated and bounded. Expired/disconnected sessions cannot be resurrected by pending reads or issue later writes. Routes retain existing request-security boundaries; the playback lease survives release until an in-flight write settles.
- Playback fixtures cover ranked singleton copies, fresh IDs, unchanged source, permissions, stopped/order/queue guards, source/output tampering, lost acknowledgements, deadlines, release, and expiry. Simulation routes remain GET-only upstream; playback writes are limited to the three specified types.
- Browser fixtures cover editor drafts, metadata text rendering, policy controls, catalog progress/cancel, invalidation, prepare/review/confirmation/Start/release, lost-response recovery without duplicate Start, and no persistent browser storage. They use a fake player, not real audio.

Automated catalog/playback checks use fixtures; do not start real audio as an agent test or log/export real catalogs as routine evidence.

## Known limitation and proposed upgrades

**Intermittent errors:** The console can report an error even when an operation appears to succeed. The cause is not yet known.

**Implemented in Quick Party:** generated fictional guests, immediate Join/Leave, and stable tastes on re-entry. After a lost attendance response, the UI blocks further moves and hides the unconfirmed preview; explicit Apply restores the retained draft using current server history. Successful moves revoke a prepared Start, not audio or output playlists.

**Still proposed:**

- **Let one person change tastes with their mood.** The same guest could choose different preferences for a *hardcore party night*, a *workout mix*, or *coffee shop vibes* without becoming a different guest. Explore how the current moods of people present could shape a shared **mob mood** and influence upcoming picks. How conflicting moods blend with each other and with host preferences is an open design question.

## Next steps and deferred work

1. **Triage the intermittent errors.** If one recurs during normal use, note the control used, the exact message with private details removed, and what actually happened in foobar2000. Do not repeat Prepare or Start just to reproduce an error; the first request may have completed.
2. **Design continuous playback adaptation separately from simulator upgrades.** Define refill timing, preservation of the current track, observed-playback history, manual intervention, queue/order changes, failure recovery, and release behavior before implementation. Do not clear or take over existing playlists/queues.
3. **Consider real guests later.** Decide access, consent, retention, deletion, expiry, and unwanted-influence controls before opening participation. A local lab is not a deployed guest service.

Historical proximity detection, requests, persistent profiles, streaming integrations, external AI, and cloud infrastructure remain deferred. Discovery metadata, authorized playback, and music-use rights remain separate questions; a local file or subscription does not settle public/commercial music-use rights. Follow [CONTRIBUTING.md](CONTRIBUTING.md) before publication or integration.

## Official references

- [Beefweb component listing](https://www.foobar2000.org/components/view/foo_beefweb)
- [Beefweb 0.10 API specification](https://github.com/hyperblast/beefweb/blob/v0.10/docs/player-api.yml)
- [Beefweb 0.10 configuration guide](https://github.com/hyperblast/beefweb/blob/v0.10/docs/advanced-config.md)
- [Named player options](https://github.com/hyperblast/beefweb/blob/v0.10/cpp/server/foobar2000/player_options.cpp) and [JSON serialization](https://github.com/hyperblast/beefweb/blob/v0.10/cpp/server/player_api_json.cpp)
- [Playlist implementation](https://github.com/hyperblast/beefweb/blob/v0.10/cpp/server/foobar2000/player_playlists.cpp) and [playback implementation](https://github.com/hyperblast/beefweb/blob/v0.10/cpp/server/foobar2000/player_control.cpp)
- [Upstream playlist tests, including path-column usage](https://github.com/hyperblast/beefweb/blob/v0.10/js/api_tests/src/playlists_api_tests.js)

These versioned references were checked for this playback slice. Newer compatible responses are accepted, but no unverified subsong column, fixed numeric playback-order meaning, or transactional guarantee is assumed.

Documentation: SLP and Alder.
