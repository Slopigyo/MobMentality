# MobMentality

A party's music adapts to the people who show up: the host supplies the listening session, and the crowd influences what plays next.

## Status

**Load ALL MUSIC → Start Live Party** plays real audio and keeps one song lined up. Start with an empty room, then use **Join** and **Leave** to influence upcoming picks. The host controls fictional attendance; there are no phone check-ins or automatic arrivals. You can also preview without playing anything, or prepare and review a fixed list instead.

If playback starts but refills stop, check the Live Party message before starting again. The console now waits briefly for Beefweb to locate a playing track. Other [intermittent errors](EXPERIMENT.md#known-limitation-and-proposed-upgrades) remain under investigation.

The application uses **Node.js 24+ and plain browser HTML/CSS/JavaScript**, with no third-party packages, build step, database, deployment, or AI service. [EXPERIMENT.md](EXPERIMENT.md) documents the implemented formulas, playback contract, limits, and deferred work.

## Run the host console

Prerequisites: Node.js **24 or newer**, plus an existing foobar2000 installation with [Beefweb](https://www.foobar2000.org/components/view/foo_beefweb). No `npm install` is needed.

```sh
npm start
```

Open **http://127.0.0.1:3210**. Use the printed loopback address: the console does not listen on the LAN or accept arbitrary Host headers. If the port is occupied, run `npm start -- --port 3211`. Stop with **Ctrl+C**.

1. Leave foobar2000 and Beefweb running. Enter your Beefweb base address, username, and password. The form starts with Beefweb's documented default, `http://127.0.0.1:8880`; change it to your configured address. No account details are built in.
2. Choose **Connect** to read player identity and playlist metadata.
3. Press **Load ALL MUSIC** if there's one nonempty playlist by that name (case-insensitive). Otherwise choose a playlist, **Select source**, then **Load source catalog**. Neither connection nor loading starts audio. You can cancel a load in progress.
4. For Live Party, stop foobar2000 yourself (not paused). Leave the explicit play queue empty, order **Default**, and **Stop after current** off. Beefweb must allow playlist changes. Press **Start Live Party** once. This creates a fresh `MobMentality - …` playlist and **starts real audio**. No guest generation, Apply, preparation, or separate confirmation is needed for the default crowd.

### Let Live Party run

After loading, the source picker folds away. Live Party shows **Now playing** and **Up next** once it verifies playback. It favors songs with a known duration of at least a minute for the opening pair, then uses the full eligible library. Short-only collections still work.

Keep the tab and local service open. Foobar2000 advances naturally. The service checks about every **three seconds**. When the buffered song starts, it appends one new pick using the latest applied crowd and settings. If A is playing and B is lined up when someone joins, **C** is the first pick they can influence. Nothing interrupts A or replaces B. Without preferences, variety and rotating equal-score picks keep the library moving. Live uses its own observed starts, never simulated history.

- **Quick Party:** Generate up to six fictional guests with tastes drawn from tagged tracks. Click **Join** or **Leave** for each arrival or departure. Returning guests keep their tastes. Replace the roster only when everyone is outside. Sparse tags may produce fewer or no guests.
- **Mix settings and tastes:** Changing Democracy/Diplomacy or releasing the host influence or variety slider applies it automatically during Live. For custom groups and host tastes, add whole artist/genre values (commas aren't separators), then **Apply changes**. A manual draft blocks automatic submission and attendance changes until applied. Each guest present counts as a group of one.
- **Release Live Party** ends automatic picks, **not audio**. An already-sent request may finish. The playlist and buffered song remain. Stop audio in foobar2000. Release or **Disconnect** before closing the tab: the browser reads service snapshots about every six seconds while running, renewing the session. Closing the tab alone can leave automatic picks running until 30 minutes of inactivity. Service checks alone don't renew it.
- If the service observes a pause, stop, playback outside the output, unexpected jump, incompatible settings/queue or failed verification, it stops issuing commands. It never automatically restarts. If a result is unclear, inspect foobar2000 and open **Playback details** and use **Check live status** (service memory only), not another Start. An uncertain player write requires Release before a new run. Neither playback mode retries, deletes output, or changes settings to recover.
- Keep source and output unchanged. Verification and writes are **not atomic**. Very short tracks or a slow connection can outrun the buffer, and a run adds at most **10,000 output entries**. Only one session and one mode can hold control across the local service.

### Preview without audio

After loading, skip Start to try fictional guests or manual groups. Expand **Simulation · not the play queue** to see the hypothetical picks and history. Outside Live, **Apply changes** also applies policy and slider edits. **Simulate next track** records one preview choice in simulated history; **Restart simulation** clears that history but keeps the applied scenario. Neither action starts, skips, or refills music. The explained preview isn't the Live buffer: playback excludes missing or shared path references.

Release Live, then use **Change source** to switch playlists or reload. **Refresh playlists** clears a removed/empty source; changed entry counts or reported total duration invalidate the catalog. **Reload catalog** clears the roster, groups, preferences and simulated history, even on failure or cancellation. Invalidation and successful Join/Leave/Apply/Next/Restart revoke a fixed preparation without changing audio already playing.

### Using your whole library

Loads are limited to **100,000 entries**, **32 MiB estimated metadata**, and **five minutes**. Oversized or incomplete loads fail rather than silently sampling. The first 1,000 sorted artists and genres each appear in suggestions; you can type others, and scoring uses the full retained pool.

Beefweb 0.10 has no direct Media Library query endpoint. `ALL MUSIC` is the bridge: include the desired library tracks in that playlist, within the limits above. A normal playlist needs manual maintenance when the library changes; an existing autoplaylist may be maintained by foobar2000. The name alone does not identify which kind it is, and this console neither creates nor converts the source.

Keep the source unchanged during loading and reload after edits. Source count/duration checks are not identity guarantees: foobar2000's Beefweb 0.10 implementation reports playlist `totalTime` as zero, so it adds no useful change protection there. Same-count replacement or reordering may go undetected during loading.

### Alternative: prepare, review, then start a fixed list

1. Load the source and optionally choose guests or configure manual groups. Resolve drafts with **Apply changes**, then expand **Play a fixed list instead**.
2. Choose **Prepare playback playlist**. This creates a fresh `MobMentality - …` playlist and copies up to **10 eligible tracks** in ranked order. It does not start audio, select the output, or interrupt another playlist. The service budget is two minutes, with an in-flight Beefweb request bounded to five seconds; the browser waits up to three minutes for the response.
3. Review **Actual prepared output**, which may differ from the simulation preview: missing or shared path references are excluded from playback. Preparation uses the applied scenario and simulated history restricted to eligible tracks, not actual listening history.
4. Stop foobar2000 yourself (**paused is not stopped**). Ensure its explicit playback queue is empty, playback order is **Default**, and **Stop after current** is off. Beefweb must permit playlist changes. The app checks these conditions and refuses unknown/incompatible state; it never changes settings or clears a queue to satisfy them.
5. Tick **I reviewed this prepared list; start real audio**, then choose **Start playback**. Start activates the dedicated playlist and requests its first item once, then checks for that item playing. Keep source/output playlists and player controls unchanged during preparation/start; there is no atomic compare-and-copy/play guarantee against concurrent edits.
6. Use foobar2000's controls to stop audio. **Release playback control** prevents further app commands, including during a pending operation, but an already-sent write may complete. Output playlists persist in foobar2000; Release, disconnect, expiry, and closing the console do not remove them or stop audio. Inspect/remove unwanted outputs manually.

This is a **fixed sequence**, not automatic refill. Changing groups does not change a list already playing, and real playback never advances simulated history. To prepare another sequence, release the previous preparation first. Only one tab/session can hold playback control across this local service, including connections using different Beefweb hostname aliases.

After a lost response, do not blindly repeat Prepare or Start. **Check preparation status** reads this session's server snapshot only, not the live player, and never restores the confirmation checkbox. If an upstream write is uncertain, inspect foobar2000, release, and prepare a new list when appropriate. There are no automatic retries, rollback, cleanup, or compensating Stop commands.

A quick experiment: add a group of five with one available genre, simulate a few selections, then add a larger group with a contrasting taste and apply. Remove a group and apply again. Compare the same setup under each policy, restarting simulated history when needed. These are tag-based ranking experiments, not measured listener satisfaction.

## Privacy and connection boundaries

- Beefweb reads are limited to **`GET /api/player`**, **`GET /api/playlists`**, fixed-column paged playlist items, and **`GET /api/playqueue`** for Start and Live checks. Applying policies, advancing, and restarting use the loaded snapshot without contacting the player. The only upstream writes create a fresh output playlist, copy individual source items into it, and explicitly start its first item; see the exact routes in [EXPERIMENT.md](EXPERIMENT.md#beefweb-contract). There is no general-purpose player proxy or stop/delete/settings/queue-write API.
- Catalog reads request artist/title/genre tags, duration, and **`%path%`**. Raw paths are briefly processed by the local adapter and hashed with SHA-256; only hashes, fingerprints, and source indices are retained in server memory for verification. None of these references is sent to the browser, logged, or saved by the app. Hashing is not an anonymity guarantee. No music-file contents are read by the app and no files/tags are modified.
- Credentials, catalog snapshots, and scenarios are not saved by the app to files, cookies, local storage, or session storage. Live and fixed output playlists are the exception to temporary state: they persist in foobar2000. Each tab's session token exists only in memory. Sessions expire after **30 minutes of inactivity**; expired access is rejected immediately and abandoned session references are swept at least once per minute. Disconnect and service shutdown dispose sessions. Reloading/closing a tab loses its token but does not guarantee immediate server-side deletion; disconnect first when possible.
- Beefweb addresses may use HTTP or HTTPS with a root or `/api` base path. Only loopback/private LAN addresses and hostnames resolving exclusively to permitted private addresses are accepted. Public, unspecified and link-local targets, embedded credentials, query strings, fragments, redirects, and arbitrary proxy paths are rejected. HTTPS certificate validation is not disabled.
- Prefer loopback when both programs run on the same machine. **HTTP Basic authentication over plain HTTP is not encrypted.** Use only a trusted network and do not expose the control API publicly.
- Authentication failures, permission refusals, unavailable servers, timeouts, and invalid responses are distinguished. Only Live Party polls. Player changes or credential revocation are discovered during upstream operations, including Live checks; a loaded snapshot can be simulated without the player being available. A lost simulation response blocks further advances until **Apply changes** synchronizes history, rather than retrying a potentially completed step.
- Catalog reads use sequential pages of 100 and a five-minute cumulative budget; an in-flight request can add up to five seconds. Responses remain capped at 2 MiB. The 32 MiB budget counts estimated tag/hash bytes and per-row bookkeeping before deduplication; it is **not a total process RAM cap**. Cancel stops future pages and discards partial results; an in-flight read may finish. Abandoned loads expire after five minutes.
- Matching is case-insensitive, whole-field artist/genre matching. Missing tags have no invented filename fallback. For known paths, identical path-hash/tag/duration fingerprints collapse, while different known paths remain distinct even with identical tags. Only missing-path entries use case-folded metadata deduplication when artist, title, and duration are known; incomplete ones remain separate. All missing or repeated raw paths are simulation-only, even if duplicate rows collapsed, because subsong identity is unverified. Path hashes are comparison evidence, not immutable file identity or proof that audio is available.
- Use fictional groups, not real attendee records. Scenarios are bounded to 12 groups, 500 people per group, 2,000 attendees total, and 16 preferences per dimension. This is a local experiment, not a hardened multi-user hosting service; other programs on the host are outside its trust boundary.

## Validation

For relevant code, test, dependency, or configuration changes:

```sh
npm test
npm run check
```

The fixture-based tests cover authenticated reads, address/redirect restrictions, catalog bounds/progress/cancellation, missing/duplicate metadata, large-pool policy scoring, session disposal/expiry, invalidation, simulated history, sanitized errors, and Origin/Host checks. Playback fixtures cover the three allowed write types, ranked copies, Start guards, tampering, uncertain writes, release/expiry races, one-ahead refill, changing crowds, manual intervention, and the shared control lease; simulation routes still send no player writes. They use generated fictional credentials and synthetic tracks, not a real player or library. Focused examples: `node --test test/catalog.test.js test/simulator.test.js` or `node --test test/live-party.test.js test/server.test.js`.

For browser behavior changes, an optional smoke check uses an **already installed Firefox** executable. For a standard Windows installation:

```sh
npm run test:browser -- "C:\Program Files\Mozilla Firefox\firefox.exe"
```

Supply your actual executable path if different. The bounded check covers connection/source selection, catalog progress/cancellation, generating a roster and joining/leaving/rejoining, scenario editing, policy controls, advance/reset, the ALL MUSIC shortcut, Live settings/refill/status/release, fixed prepare/review/confirmed Start/release, lost-response recovery without duplicate Start, invalidation, literal metadata rendering, and private storage. It uses temporary fixture/app servers and an isolated profile, then cleans up its resources. It does not download a browser or touch the real player. Normal console use is not restricted to Firefox.

**Validate changes, not conversation turns.** Reuse recent results when the tested inputs have not changed; do not rerun suites merely because work resumes, files are copied, or publication is being prepared. For prose-only changes, check accuracy, links, and the diff. Start with focused checks for changed behavior, and use broader/browser checks only when warranted. Report what actually ran and what remains unverified; do not keep routine pass reports.

[The Checks workflow](.github/workflows/checks.yml) defines `Node 24 checks` on GitHub-hosted Windows for PRs targeting `master`, pushes to `master`, and manual dispatch. It uses read-only permissions and fixtures, not real player credentials. Branch protection is a separate maintainer-approved setting.

## Working together

Follow [CONTRIBUTING.md](CONTRIBUTING.md) for focused branches, cohesive commits, PR review, upstream checks, and publication approval. Routine read-only upstream checks are approved during active development; integration, publication, and repository-setting changes require authorization. There is no unattended contribution monitor.

Read the public project documents before proposing changes. The approved scope is the local console, simulator, opt-in Live Party and fixed-sequence playback described above—not player/network configuration changes, real guests, persistent attendee profiles, mood controls, new integrations, or the whole historical feature set. Private transcripts, local inspection notes, and preservation archives are not part of this public delivery and are not prerequisites for contributors.

## Historical concept

The project dates to 2013. [MM_Outline.pptx](MM_Outline.pptx) is the original four-slide design, not an implemented specification:

| Slide | Ideas explored |
|---|---|
| High-level outline | Participants, hosts, proximity-based membership, passive influence, active requests, and music output. |
| Passive influence/preference | Seed tastes, evolving weights, and a shared subset of private preferences. |
| Active demands | Shout-Out requests to a group and Shove requests to a person. |
| New session | Combine host preferences with crowd influence and requests. |

[Preference Ideas](Preference%20Ideas), `map.png`, `Hmmm`, and the inherited artifacts remain preserved. Their old API names, algorithms, links, and platform assumptions are historical context, not verified modern requirements. AI-assisted development does not require an AI model in the product. The current direction is a shared party-host session, not separate listening streams for nearby strangers.

## Project structure

| Path | Purpose |
|---|---|
| `src/server.js` | Loopback service, sessions, catalog/simulation lifecycle, and playback lease. |
| `src/beefweb.js` | Bounded private-target reads and three narrow playback-related writes. |
| `src/catalog.js` | Cancellable paged snapshots, private references, and deduplication. |
| `src/simulator.js` | Pure, deterministic policy scoring and explained queue preview. |
| `src/quick-party.js` | Fictional guest generation from co-occurring whole catalog tags. |
| `src/live-party.js` | Guarded Live start, observed play history, one-song buffer and handoff. |
| `src/playback.js` | Fixed output preparation, guarded Start, and release without cleanup. |
| `web/` | Connection/catalog controls, simulated groups, policy dashboard, and opt-in playback. |
| `test/` | Node tests with synthetic fixtures. |
| `scripts/browser-smoke.js` | Optional installed-Firefox check. |
| `EXPERIMENT.md` | Implemented scope and proposed next steps. |
| `CONTRIBUTING.md` | Collaboration and publication practices. |
| `AGENTS.md` | Coding-agent guidance. |
| `.github/` | PR template and CI definition. |

## Attribution and rights

Original concept: SLP and friends. Historical documents and attribution remain preserved; revival documentation does not reassign their authorship.

Documentation: SLP and Alder.

No license has been selected. Public availability is not a blanket reuse or redistribution license. Do not assume rights to third-party music, artwork, data, or code, and do not choose a project license without ownership review and approval.
