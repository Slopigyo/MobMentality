import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SimulationError, normalizeScenario, buildSimulation } from '../src/simulator.js';

function track(index, artist = '', genre = '', extra = {}) {
  return { id: `track-${index}`, artist, title: `Fictional song ${index}`, genre, durationSeconds: 180, ...extra };
}

function group(id, count = 1, artists = [], genres = []) {
  return { id, name: id, count, artists, genres };
}

function scenario(groups = [], settings = {}, host = {}) {
  return { groups, host, settings: { policy: 'democracy', hostInfluence: 0, variety: 0, ...settings } };
}

function queueIds(result) {
  return result.queue.map((entry) => entry.track.id);
}

function entryFor(result, id) {
  return result.queue.find((entry) => entry.track.id === id);
}

function expectInvalid(error) {
  assert.ok(error instanceof SimulationError);
  assert.equal(error.name, 'SimulationError');
  assert.equal(error.status, 400);
  assert.equal(error.code, 'INVALID_SCENARIO');
  assert.equal(error.message, 'Supply a valid, bounded simulation scenario.');
  assert.equal(error.cause, undefined);
  return true;
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

test('normalization supplies independent defaults and accepts omitted optional fields', () => {
  const expected = {
    groups: [],
    host: { artists: [], genres: [] },
    settings: { policy: 'democracy', hostInfluence: 20, variety: 50 },
  };
  assert.deepEqual(normalizeScenario(), expected);
  assert.deepEqual(normalizeScenario({}), expected);
  assert.deepEqual(normalizeScenario(undefined), expected);
  assert.deepEqual(normalizeScenario({
    groups: [{ id: 'group_1-A', name: '  Fictional guests  ', count: 2 }],
    settings: { variety: 100 },
  }), {
    ...expected,
    groups: [{ id: 'group_1-A', name: 'Fictional guests', count: 2, artists: [], genres: [] }],
    settings: { ...expected.settings, variety: 100 },
  });
  const first = normalizeScenario();
  first.host.artists.push('Fictional artist');
  first.settings.policy = 'diplomacy';
  assert.deepEqual(normalizeScenario(), expected);
  assert.deepEqual(normalizeScenario(Object.create(null)), expected);
});

test('preferences trim and deduplicate case-insensitively without splitting raw values', () => {
  const result = normalizeScenario({
    groups: [{
      ...group('guests', 4), name: ' Fictional group ',
      artists: ['  ECHO, Inc.; Guest  ', 'echo, inc.; guest', 'Other Artist', 'OTHER ARTIST'],
      genres: [' Jazz ', 'jazz', 'Rock / Pop'], privateNote: 'not returned',
    }],
    host: { artists: [' Fictional Host Taste ', 'fictional host taste'], genres: [' JAZZ ', 'jazz'], token: 'not returned' },
    settings: { policy: 'diplomacy', hostInfluence: 0, variety: 100, secret: 'not returned' },
    privateNote: 'not returned',
  });
  assert.deepEqual(result, {
    groups: [{
      id: 'guests', name: 'Fictional group', count: 4,
      artists: ['ECHO, Inc.; Guest', 'Other Artist'], genres: ['Jazz', 'Rock / Pop'],
    }],
    host: { artists: ['Fictional Host Taste'], genres: ['JAZZ'] },
    settings: { policy: 'diplomacy', hostInfluence: 0, variety: 100 },
  });
  assert.deepEqual(normalizeScenario(result), result);
});

test('all scenario size boundaries are accepted at their limits', () => {
  const values = Array.from({ length: 16 }, (_, index) => `${String(index).padStart(2, '0')}${'x'.repeat(1022)}`);
  const groups = Array.from({ length: 12 }, (_, index) => ({
    ...group(index === 0 ? 'g'.repeat(40) : `group-${index}`, index < 3 ? 500 : index === 3 ? 492 : 1, values, values),
    name: 'n'.repeat(80),
  }));
  const result = normalizeScenario(scenario(groups, { hostInfluence: 100, variety: 100 }, { artists: values, genres: values }));
  assert.equal(result.groups.length, 12);
  assert.equal(result.groups.reduce((sum, entry) => sum + entry.count, 0), 2000);
  assert.equal(result.groups[0].artists.length, 16);
  assert.equal(result.groups[0].artists[0].length, 1024);
  assert.equal(result.host.genres.length, 16);
});

test('malformed scenarios, groups, preferences and settings fail with one safe fixed error', () => {
  const bad = [
    null, [], 'fictional-private-input', 1, true, new Date(0), new Map(),
    { groups: null }, { groups: {} }, { groups: 'guests' },
    { groups: Array.from({ length: 13 }, (_, index) => group(`g${index}`)) },
    { groups: new Array(1) }, { groups: [null] }, { groups: [[]] }, { groups: [{}] },
    { groups: [group('same'), group('same')] },
    { groups: [...Array.from({ length: 4 }, (_, index) => group(`g${index}`, 500)), group('extra')] },
    { host: null }, { host: [] }, { host: 'host' }, { host: 1 },
    { settings: null }, { settings: [] }, { settings: 'democracy' },
  ];
  for (const id of ['', 'g'.repeat(41), 'space here', 'slash/id', 'é', 'group\n', null, 1]) {
    bad.push({ groups: [{ ...group('valid'), id }] });
  }
  for (const name of ['', '   ', 'n'.repeat(81), '\nName', 'Name\t', 'Name\u007f', 'Name\u0085', null, 1]) {
    bad.push({ groups: [{ ...group('valid'), name }] });
  }
  for (const count of [undefined, null, '2', false, 0, -1, 501, 1.5, NaN, Infinity]) {
    bad.push({ groups: [{ ...group('valid'), count }] });
  }
  const badPreferences = [
    null, {}, 'Jazz', 1, new Array(1), Array(17).fill('duplicate'),
    [''], ['   '], ['p'.repeat(1025)], ['Jazz\n'], ['\tJazz'], ['Jazz\u0000'], ['Jazz\u009f'],
    [null], [1], [{}], [[]],
  ];
  for (const dimension of ['artists', 'genres']) {
    for (const value of badPreferences) {
      bad.push({ groups: [{ ...group('valid'), [dimension]: value }] });
      bad.push({ host: { [dimension]: value } });
    }
  }
  for (const policy of [null, '', 'Democracy', 'random', 0, [], {}]) {
    bad.push({ settings: { policy } });
  }
  for (const setting of ['hostInfluence', 'variety']) {
    for (const value of [null, '20', false, -1, 101, 0.5, NaN, Infinity, {}, []]) {
      bad.push({ settings: { [setting]: value } });
    }
  }
  for (const [index, input] of bad.entries()) {
    assert.throws(() => normalizeScenario(input), expectInvalid, `Malformed case ${index}`);
    assert.throws(() => buildSimulation([], input), expectInvalid, `Build must also validate case ${index}`);
  }
  const error = new SimulationError('fictional-private-input', { cause: 'fictional-private-input' });
  assert.ok(expectInvalid(error));
  assert.ok(!`${error}\n${JSON.stringify(error)}`.includes('fictional-private-input'));
});

test('Democracy weights active groups by population and responds to joining, leaving and taste changes', () => {
  const tracks = [track(0, 'Amber', 'Rock'), track(1, 'Violet', 'Jazz')];
  const rock = group('rock', 2, [], ['Rock']);
  const jazz = group('jazz', 8, [], ['Jazz']);
  const silent = group('silent', 500);
  const initial = buildSimulation(tracks, scenario([rock, jazz, silent]));
  assert.deepEqual(queueIds(initial), ['track-1', 'track-0']);
  assert.equal(initial.attendeeCount, 510);
  assert.equal(initial.queue[0].crowdScore, 0.8);
  assert.equal(initial.queue[0].matchedAttendees, 8);
  assert.equal(initial.queue[1].crowdScore, 0.2);
  assert.equal(initial.queue[1].matchedAttendees, 2);
  assert.ok(initial.notices.some((notice) => /silent.*no preferences.*counted.*no active influence/u.test(notice)));

  const joined = buildSimulation(tracks, scenario([rock, jazz, silent, group('arrival', 20, [], ['Rock'])]));
  assert.equal(joined.queue[0].track.id, 'track-0');
  assert.equal(joined.queue[0].crowdScore, 0.733333);
  assert.equal(joined.queue[0].matchedAttendees, 22);
  const left = buildSimulation(tracks, scenario([rock, silent]));
  assert.equal(left.attendeeCount, 502);
  assert.equal(left.queue[0].track.id, 'track-0');
  assert.equal(left.queue[0].crowdScore, 1);
  const updated = buildSimulation(tracks, scenario([rock, { ...jazz, genres: ['Rock'] }, silent]));
  assert.equal(updated.queue[0].track.id, 'track-0');
  assert.equal(updated.queue[0].crowdScore, 1);
  assert.equal(updated.queue[0].matchedAttendees, 10);
});

test('selected dimensions are binary and averaged, not weighted by preference list length', () => {
  const tracks = [track(0, 'Amber', 'Rock'), track(1, 'Amber', 'Jazz'), track(2, 'Violet', 'Rock'), track(3, 'Silver', 'Folk')];
  const base = scenario([group('guests', 7, ['Amber'], ['Rock'])]);
  const result = buildSimulation(tracks, base);
  assert.deepEqual(result.queue.map((entry) => entry.crowdScore), [1, 0.5, 0.5, 0]);
  assert.deepEqual(result.queue.map((entry) => entry.matchedAttendees), [7, 7, 7, 0]);
  const longer = scenario([group('guests', 7, ['Amber', 'Unmatched One', 'Unmatched Two'], ['Rock', 'Unmatched Genre'])]);
  const duplicate = scenario([group('guests', 7, ['Amber', ' AMBER ', 'amber'], ['Rock', ' rock ', 'ROCK'])]);
  assert.deepEqual(buildSimulation(tracks, longer).queue, result.queue);
  assert.deepEqual(buildSimulation(tracks, duplicate).queue, result.queue);
  const onlyArtist = buildSimulation(tracks, scenario([group('guests', 7, ['Amber'])]));
  assert.equal(entryFor(onlyArtist, 'track-1').crowdScore, 1);
  const onlyGenre = buildSimulation(tracks, scenario([group('guests', 7, [], ['Rock'])]));
  assert.equal(entryFor(onlyGenre, 'track-2').crowdScore, 1);
});

test('matching uses exact trimmed case-insensitive raw tags, never split names or titles', () => {
  const tracks = [
    track(0, '  Echo, Inc.; Guest  ', ' Rock / Pop '),
    track(1, 'Echo', 'Rock'),
    track(2, '', '', { title: 'Echo, Inc.; Guest - Rock / Pop.mp3', filename: 'Echo.mp3' }),
  ];
  const exact = buildSimulation(tracks, scenario([group('exact', 3, ['echo, inc.; guest'], ['rock / pop'])]));
  assert.equal(entryFor(exact, 'track-0').crowdScore, 1);
  assert.equal(entryFor(exact, 'track-1').crowdScore, 0);
  assert.equal(entryFor(exact, 'track-2').crowdScore, 0);
  const separate = buildSimulation(tracks, scenario([group('separate', 3, ['Echo', 'Inc.', 'Guest'], ['Rock', 'Pop'])]));
  assert.equal(entryFor(separate, 'track-0').crowdScore, 0);
  assert.equal(entryFor(separate, 'track-1').crowdScore, 1);
  assert.equal(entryFor(separate, 'track-2').crowdScore, 0);
});

test('Diplomacy starts at the Democracy baseline and then reweights hypothetical selections', () => {
  const tracks = [track(0, 'Amber', 'Rock'), track(1, 'Silver', 'Rock'), track(2, 'Violet', 'Jazz')];
  const groups = [group('majority', 8, [], ['Rock']), group('minority', 2, [], ['Jazz'])];
  const democracy = buildSimulation(tracks, scenario(groups), [], 2);
  const diplomacy = buildSimulation(tracks, scenario(groups, { policy: 'diplomacy' }), [], 2);
  assert.deepEqual({ ...diplomacy.queue[0], reason: '' }, { ...democracy.queue[0], reason: '' });
  assert.deepEqual(queueIds(democracy), ['track-0', 'track-1']);
  assert.deepEqual(queueIds(diplomacy), ['track-0', 'track-2']);
  assert.equal(diplomacy.queue[1].crowdScore, 0.733333);
  assert.equal(diplomacy.queue[1].matchedAttendees, 2);
  assert.deepEqual(diplomacy.history, []);
  assert.ok(diplomacy.notices.some((notice) => /recent-taste representation heuristic.*not a fairness guarantee or attendance-aware satisfaction/u.test(notice)));
  assert.match(diplomacy.queue[0].reason, /^Diplomacy crowd /u);
});

test('Diplomacy favors less-represented tastes with supplied history, not just more people', () => {
  const tracks = [track(0, 'Amber', 'Rock'), track(1, 'Violet', 'Jazz')];
  const groups = [group('majority', 8, [], ['Rock']), group('minority', 2, [], ['Jazz'])];
  const history = ['track-0'];
  const democracy = buildSimulation(tracks, scenario(groups), history, 1);
  const diplomacy = buildSimulation(tracks, scenario(groups, { policy: 'diplomacy' }), history, 1);
  assert.equal(democracy.queue[0].track.id, 'track-0');
  assert.equal(diplomacy.queue[0].track.id, 'track-1');
  assert.equal(diplomacy.queue[0].crowdScore, 0.733333);
  assert.deepEqual(diplomacy.history.map((entry) => entry.id), history);
});

test('Diplomacy uses arithmetic mean dimension matches and only the last ten known selections', () => {
  const tracks = [track(0, 'Amber', 'Rock'), track(1, 'Violet', 'Jazz'), track(2, 'Silver', 'Rock')];
  const groups = [group('mixed', 6, ['Amber'], ['Rock']), group('jazz', 3, [], ['Jazz'])];
  const result = buildSimulation(tracks, scenario(groups, { policy: 'diplomacy' }), ['track-0', 'track-2'], 1);
  // Mixed tastes average (1 + 0.5) / 2; Jazz has no recent match.
  assert.equal(result.queue[0].track.id, 'track-1');
  assert.equal(result.queue[0].crowdScore, Number(((3 / 0.1) / (6 / 0.85 + 3 / 0.1)).toFixed(6)));
  const short = buildSimulation(tracks, scenario(groups, { policy: 'diplomacy' }), Array(10).fill('track-0'));
  const long = buildSimulation(tracks, scenario(groups, { policy: 'diplomacy' }), [
    ...Array(20).fill('track-1'), ...Array(10).fill('track-0'), ...Array(10).fill('removed-track'),
  ]);
  assert.deepEqual(long.queue, short.queue);
});

test('host influence blends zero, partial and full host scores and explains contributions', () => {
  const tracks = [track(0, 'Amber', 'Rock'), track(1, 'Violet', 'Jazz')];
  const groups = [group('crowd', 10, [], ['Rock'])];
  const host = { artists: ['Violet'] };
  const crowdOnly = buildSimulation(tracks, scenario(groups, { hostInfluence: 0 }, host));
  assert.equal(crowdOnly.effectiveHostInfluence, 0);
  assert.equal(crowdOnly.queue[0].track.id, 'track-0');
  assert.equal(crowdOnly.queue[0].score, 1);
  const hostOnly = buildSimulation(tracks, scenario(groups, { hostInfluence: 100 }, host));
  assert.equal(hostOnly.effectiveHostInfluence, 100);
  assert.equal(hostOnly.queue[0].track.id, 'track-1');
  assert.equal(hostOnly.queue[0].hostScore, 1);
  assert.equal(hostOnly.queue[0].score, 1);
  assert.equal(hostOnly.queue[0].matchedAttendees, 0);
  const mixed = buildSimulation(tracks, scenario(groups, { hostInfluence: 25 }, host));
  assert.equal(mixed.queue[0].score, 0.75);
  assert.equal(mixed.queue[1].score, 0.25);
  assert.equal(mixed.queue[0].reason, 'Democracy crowd +0.75 (75% weight); host +0 (25% weight); variety -0 (0% setting).');
  assert.match(mixed.queue[1].reason, /host \+0.25 \(25% weight\)/u);
  const dimensions = buildSimulation(tracks, scenario([], {}, { artists: ['Amber'], genres: ['Jazz'] }));
  assert.deepEqual(dimensions.queue.map((entry) => entry.hostScore), [0.5, 0.5]);
});

test('empty host tastes have zero influence, while host tastes without active crowd have full influence', () => {
  const tracks = [track(0, 'Amber', 'Rock'), track(1, 'Violet', 'Jazz')];
  const emptyHost = buildSimulation(tracks, scenario([group('crowd', 4, [], ['Rock'])], { hostInfluence: 100 }));
  assert.equal(emptyHost.effectiveHostInfluence, 0);
  assert.equal(emptyHost.scenario.settings.hostInfluence, 100);
  assert.equal(emptyHost.queue[0].score, 1);
  assert.ok(emptyHost.notices.some((notice) => /Host preferences are empty.*0% instead of 100%/u.test(notice)));
  for (const groups of [[], [group('silent', 4)]]) {
    const hostOnly = buildSimulation(tracks, scenario(groups, { hostInfluence: 0 }, { genres: ['Jazz'] }));
    assert.equal(hostOnly.effectiveHostInfluence, 100);
    assert.equal(hostOnly.scenario.settings.hostInfluence, 0);
    assert.equal(hostOnly.queue[0].track.id, 'track-1');
    assert.equal(hostOnly.queue[0].score, 1);
    assert.ok(hostOnly.notices.some((notice) => /No crowd groups have preferences.*100%/u.test(notice)));
  }
});

test('unmatched tastes remain active zero matches and do not silently transfer crowd votes to the host', () => {
  const tracks = [track(0, 'Amber', 'Rock'), track(1, 'Violet', 'Jazz')];
  const groups = [group('unmatched', 3, ['Missing artist']), group('matched', 1, [], ['Rock'])];
  const crowd = buildSimulation(tracks, scenario(groups));
  assert.equal(crowd.queue[0].crowdScore, 0.25);
  assert.equal(crowd.queue[0].matchedAttendees, 1);
  assert.ok(crowd.notices.some((notice) => /unmatched.*none match.*No fallback matches/u.test(notice)));
  const withHost = buildSimulation(tracks, scenario([groups[0]], { hostInfluence: 0 }, { genres: ['Jazz'] }));
  assert.equal(withHost.effectiveHostInfluence, 0);
  assert.deepEqual(queueIds(withHost), ['track-0', 'track-1']);
  assert.deepEqual(withHost.queue.map((entry) => entry.score), [0, 0]);
  assert.ok(!withHost.notices.some((notice) => notice.includes('source order and variety only')));
  const unmatchedHost = buildSimulation(tracks, scenario([], {}, { genres: ['Missing genre'] }));
  assert.equal(unmatchedHost.effectiveHostInfluence, 100);
  assert.ok(unmatchedHost.notices.some((notice) => /Host preferences do not match.*No fallback matches/u.test(notice)));
  assert.ok(unmatchedHost.queue.every((entry) => entry.hostScore === 0));
});

test('variety discourages but never forbids repeats, caps combined penalties and keeps preview IDs unique', () => {
  const tracks = [track(0, 'Amber'), track(1, 'Amber'), track(2, 'Violet')];
  const groups = [group('crowd', 4, ['Amber', 'Violet'])];
  const history = ['track-0'];
  const noVariety = buildSimulation(tracks, scenario(groups, { variety: 0 }), history);
  assert.deepEqual(queueIds(noVariety), ['track-0', 'track-1', 'track-2']);
  assert.ok(noVariety.queue.every((entry) => entry.varietyPenalty === 0 && entry.score === 1));
  const fullVariety = buildSimulation(tracks, scenario(groups, { variety: 100 }), history);
  assert.deepEqual(queueIds(fullVariety), ['track-2', 'track-1', 'track-0']);
  assert.deepEqual(fullVariety.queue.map((entry) => entry.varietyPenalty), [0, 0.35, 1]);
  assert.deepEqual(fullVariety.queue.map((entry) => entry.score), [1, 0.65, 0]);
  assert.equal(new Set(queueIds(fullVariety)).size, fullVariety.queue.length);
  assert.deepEqual(fullVariety.history.map((entry) => entry.id), history);
  const halfVariety = buildSimulation(tracks, scenario(groups, { variety: 50 }), history);
  assert.deepEqual(halfVariety.queue.map((entry) => entry.varietyPenalty), [0, 0.175, 0.5]);
  assert.match(halfVariety.queue[1].reason, /variety -0.175 \(50% setting\)/u);
  const onlyTrack = buildSimulation([tracks[0]], scenario(groups, { variety: 100 }), history);
  assert.equal(onlyTrack.queue[0].track.id, 'track-0');
  assert.equal(onlyTrack.queue[0].varietyPenalty, 1);
});

test('variety uses exact normalized nonempty artists, not split artist names or missing-tag matches', () => {
  const tracks = [track(0, 'Echo, Inc.'), track(1, ' ECHO, INC. '), track(2, 'Echo'), track(3), track(4)];
  const result = buildSimulation(tracks, scenario([], { variety: 100 }), ['track-0', 'track-3']);
  assert.equal(entryFor(result, 'track-1').varietyPenalty, 0.35);
  assert.equal(entryFor(result, 'track-2').varietyPenalty, 0);
  assert.equal(entryFor(result, 'track-4').varietyPenalty, 0);
  assert.equal(entryFor(result, 'track-3').varietyPenalty, 1);
  assert.equal(entryFor(result, 'track-0').varietyPenalty, 1);
  assert.ok(result.queue.some((entry) => entry.score < 0));
});

test('variety advances a rolling last-ten window with hypothetical choices only', () => {
  const tracks = [track(0, 'Amber'), track(1, 'Violet'), track(2, 'Silver')];
  const history = ['track-0', ...Array(9).fill('track-1')];
  const result = buildSimulation(tracks, scenario([], { variety: 100 }), history);
  assert.deepEqual(queueIds(result), ['track-2', 'track-0', 'track-1']);
  assert.equal(result.queue[1].varietyPenalty, 0, 'The oldest prior selection leaves the window after the first preview choice');
  assert.deepEqual(result.history.map((entry) => entry.id), history);
  const older = buildSimulation(tracks, scenario([], { variety: 100 }), ['track-0', ...Array(10).fill('track-1')], 1);
  assert.equal(older.queue[0].track.id, 'track-0');
  assert.equal(older.queue[0].varietyPenalty, 0);
});

test('empty tastes and missing metadata have explicit notices without filename or title fallbacks', () => {
  const tracks = [track(7, '', '', { title: '', durationSeconds: null, filename: 'Fictional Artist - Fictional Song.mp3' }), track(2)];
  const initial = buildSimulation(tracks);
  assert.deepEqual(queueIds(initial), ['track-7', 'track-2']);
  assert.equal(initial.effectiveHostInfluence, 0);
  assert.ok(initial.notices.some((notice) => /source order and variety only/u.test(notice)));
  assert.equal(initial.queue[0].track.artist, '');
  assert.equal(initial.queue[0].track.title, '');
  assert.equal(initial.queue[0].track.genre, '');
  assert.equal(initial.queue[0].track.durationSeconds, null);
  const guessed = buildSimulation(tracks, scenario([group('guessed', 2, ['Fictional Artist'])]));
  assert.ok(guessed.queue.every((entry) => entry.crowdScore === 0 && entry.matchedAttendees === 0));
  assert.ok(guessed.notices.some((notice) => /guessed.*none match/u.test(notice)));
  const empty = buildSimulation([]);
  assert.deepEqual(empty.queue, []);
  assert.deepEqual(empty.history, []);
  assert.ok(empty.notices.some((notice) => /catalog is empty/u.test(notice)));
});

test('ties are deterministic source order, not sorted or interpreted opaque IDs', () => {
  const tracks = [track(19), track(3), track(100), track(0)];
  const input = scenario();
  const first = buildSimulation(tracks, input);
  assert.deepEqual(queueIds(first), ['track-19', 'track-3', 'track-100', 'track-0']);
  assert.deepEqual(buildSimulation(tracks, input), first);
  const ties = [group('a', 1, [], ['Rock']), group('b', 1, [], ['Jazz'])];
  const tagged = tracks.map((entry, index) => ({ ...entry, genre: index % 2 ? 'Jazz' : 'Rock' }));
  assert.equal(buildSimulation(tagged, scenario(ties, { policy: 'diplomacy' }), [], 1).queue[0].track.id, 'track-19');
});

test('selection compares full precision even when displayed scores round to the same number', () => {
  const tracks = [track(0, 'Amber', 'Jazz'), track(1, 'Violet', 'Rock'), track(2, 'Amber', 'Rock'), track(3, 'Silver', 'Jazz')];
  const groups = [
    group('artist', 1, ['Amber']), group('genre', 1, [], ['Rock']),
    ...Array.from({ length: 3 }, (_, index) => group(`unmatched-${index}`, 500, ['Missing artist'])),
  ];
  const history = [...Array(8).fill('track-2'), 'track-0', 'track-3'];
  const result = buildSimulation(tracks, scenario(groups, { policy: 'diplomacy', hostInfluence: 99 }, { genres: ['Jazz', 'Rock'] }), history);
  assert.deepEqual(queueIds(result), ['track-2', 'track-1', 'track-0', 'track-3']);
  assert.deepEqual(result.queue.slice(0, 3).map((entry) => entry.score), [0.990001, 0.990001, 0.990001]);
});

test('inputs are never mutated and outputs do not retain caller-owned objects or engine state', () => {
  const tracks = deepFreeze([track(0, 'Amber', 'Rock', { hidden: { path: 'fictional-private-path' } }), track(1, 'Violet', 'Jazz')]);
  const input = deepFreeze(scenario([group('crowd', 3, [], [' rock ', 'ROCK'])], { policy: 'diplomacy', variety: 50 }, { artists: ['Violet'] }));
  const history = deepFreeze(['removed-track', 'track-0']);
  const before = structuredClone({ tracks, input, history });
  const result = buildSimulation(tracks, input, history);
  const repeated = buildSimulation(tracks, input, history);
  assert.deepEqual(result, repeated);
  assert.deepEqual({ tracks, input, history }, before);
  result.scenario.groups[0].genres.push('Changed');
  result.scenario.host.artists[0] = 'Changed';
  result.scenario.settings.variety = 0;
  result.queue[0].track.title = 'Changed';
  result.history[0].artist = 'Changed';
  assert.deepEqual({ tracks, input, history }, before);
  assert.deepEqual(buildSimulation(tracks, input, history), repeated);
  const nextHistory = [...history, repeated.queue[0].track.id];
  assert.deepEqual(buildSimulation(tracks, input, nextHistory).history.map((entry) => entry.id), nextHistory.filter((id) => id !== 'removed-track'));
  assert.deepEqual(buildSimulation(tracks, input, []).history, []);
  assert.deepEqual(buildSimulation(tracks, input, history), repeated);
});

test('history filters unknown IDs, preserves repeated selections chronologically and retains only fifty safe tracks', () => {
  const tracks = [track(0, 'Amber', 'Rock', { path: 'fictional-private-path', token: 'fictional-private-token' }), track(1, 'Violet', 'Jazz', { sourceIndex: 1 })];
  const knownIds = Array.from({ length: 65 }, (_, index) => `track-${index % 2}`);
  const history = knownIds.flatMap((id) => [id, 'removed-track']);
  history.push(null, 0, {}, 'track-unknown');
  const result = buildSimulation(tracks, scenario(), history);
  assert.deepEqual(Object.keys(result).sort(), ['attendeeCount', 'effectiveHostInfluence', 'history', 'notices', 'queue', 'scenario']);
  assert.equal(result.history.length, 50);
  assert.deepEqual(result.history.map((entry) => entry.id), knownIds.slice(-50));
  const fields = ['artist', 'durationSeconds', 'genre', 'id', 'title'];
  for (const entry of [...result.history, ...result.queue.map((item) => item.track)]) {
    assert.deepEqual(Object.keys(entry).sort(), fields);
  }
  for (const entry of result.queue) {
    assert.deepEqual(Object.keys(entry).sort(), ['crowdScore', 'hostScore', 'matchedAttendees', 'reason', 'score', 'track', 'varietyPenalty']);
  }
  assert.ok(!JSON.stringify(result).includes('fictional-private'));
});

test('preview length defaults to ten, clamps larger limits and accepts zero without advancing history', () => {
  const tracks = Array.from({ length: 14 }, (_, index) => track(index));
  assert.equal(buildSimulation(tracks, scenario()).queue.length, 10);
  assert.equal(buildSimulation(tracks, scenario(), [], 100).queue.length, 10);
  assert.equal(buildSimulation(tracks, scenario(), [], 3).queue.length, 3);
  const empty = buildSimulation(tracks, scenario(), ['track-0'], 0);
  assert.deepEqual(empty.queue, []);
  assert.deepEqual(empty.history.map((entry) => entry.id), ['track-0']);
  assert.equal(buildSimulation(tracks.slice(0, 2), scenario()).queue.length, 2);
});

test('malformed internal catalog, history and preview limit arguments also fail safely', () => {
  for (const limit of [null, -1, 1.5, '10', false, NaN, Infinity]) {
    assert.throws(() => buildSimulation([], {}, [], limit), expectInvalid);
  }
  for (const history of [null, {}, 'track-0', 1]) {
    assert.throws(() => buildSimulation([], {}, history), expectInvalid);
  }
  const badCatalogs = [
    null, {}, 'fictional-private-path', new Array(1), [null], [{}],
    [track(0), track(0)], [track(0, '', '', { id: '' })], [track(0, '', '', { id: 0 })],
    [track(0, null)], [track(0, '', null)], [track(0, '', '', { title: null })],
    ...[undefined, '180', NaN, Infinity, {}].map((durationSeconds) => [track(0, '', '', { durationSeconds })]),
    Array.from({ length: 100001 }, (_, index) => track(index)),
  ];
  for (const tracks of badCatalogs) assert.throws(() => buildSimulation(tracks, {}), expectInvalid);
});

test('the bounded hundred-thousand-track, twelve-group case produces a finite unique preview', () => {
  const tracks = Array.from({ length: 100000 }, (_, index) => track(index, `Artist ${index % 24}`, `Genre ${index % 8}`));
  const groups = Array.from({ length: 12 }, (_, index) => group(`group-${index}`, 100, [`Artist ${index}`], [`Genre ${index % 8}`]));
  const input = scenario(groups, { policy: 'diplomacy', hostInfluence: 20, variety: 100 }, { artists: ['Artist 0'], genres: ['Genre 1'] });
  const history = Array.from({ length: 50 }, (_, index) => `track-${index}`);
  const result = buildSimulation(tracks, input, history);
  assert.equal(result.attendeeCount, 1200);
  assert.equal(result.queue.length, 10);
  assert.equal(result.history.length, 50);
  assert.equal(new Set(queueIds(result)).size, 10);
  for (const entry of result.queue) {
    assert.ok(Number.isFinite(entry.score) && entry.score >= -1 && entry.score <= 1);
    for (const metric of ['crowdScore', 'hostScore', 'varietyPenalty']) {
      assert.ok(Number.isFinite(entry[metric]) && entry[metric] >= 0 && entry[metric] <= 1);
    }
    assert.ok(Number.isInteger(entry.matchedAttendees) && entry.matchedAttendees <= 1200);
  }
  assert.deepEqual(buildSimulation(tracks, input, history), result, 'Large previews remain deterministic');
  tracks[99999] = track(99999, 'Last artist', 'Last genre');
  const last = buildSimulation(tracks, scenario([], {}, { artists: ['last artist'], genres: ['LAST GENRE'] }), [], 1);
  assert.deepEqual(queueIds(last), ['track-99999'], 'Exact tastes score the entire pool, not only the first choices or tracks');
  assert.equal(last.queue[0].hostScore, 1);
});
