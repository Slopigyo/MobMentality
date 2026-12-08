import test from 'node:test';
import assert from 'node:assert/strict';
import { generateGuests } from '../src/quick-party.js';

const row = (artist, genre) => Object.freeze({ artist, genre, title: 'Not a preference', pathHash: 'not-for-guests' });
const last = () => 0.999999;

test('Quick Party favors contrasting genres and draws whole, co-occurring tags from the full pool', () => {
  const tracks = Object.freeze([
    ...Array.from({ length: 1001 }, () => row('Artist, Inc.', 'Fusion; Soul')),
    ...Array.from({ length: 5 }, (_, i) => row(`Other ${i}`, `Style ${i}`)),
    ...Array.from({ length: 8 }, (_, i) => row(`Extra ${i}`, 'Fusion; Soul')),
  ]);
  const guests = generateGuests(tracks, last);
  assert.equal(guests.length, 6);
  assert.equal(new Set(guests.map((g) => g.genres[0])).size, 6);
  assert.equal(new Set(guests.map((g) => g.name)).size, guests.length);
  guests.forEach((g, i) => {
    assert.equal(g.id, `quick-${i + 1}`);
    assert.equal(g.count, 1);
    assert.deepEqual(Object.keys(g).sort(), ['artists', 'count', 'genres', 'id', 'name']);
    assert.ok(tracks.some((t) => t.artist === g.artists[0] && t.genre === g.genres[0]));
  });
});

test('Quick Party fills remaining places with distinct tastes and skips unknown tags', () => {
  const tracks = [row('The Pair, Jr.', 'Rock'), row('THE PAIR, JR.', 'ROCK'), row('Other', 'Rock'),
    row('Only artist', ''), row('', 'Only genre'), row('', '')];
  const guests = generateGuests(tracks, last);
  assert.deepEqual(guests.map(({ artists, genres }) => [artists, genres]), [
    [[], ['Only genre']], [['Only artist'], []], [['Other'], ['Rock']], [['THE PAIR, JR.'], ['ROCK']],
  ]);
  assert.deepEqual(generateGuests([row('', '')]), []);
  assert.deepEqual(generateGuests([]), []);
});
