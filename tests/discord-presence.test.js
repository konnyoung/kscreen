// What goes to the person's Discord profile (src/discord-presence.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPresence, cleanPresencePrefs, createPresence, PRESENCE_DEFAULTS } from '../src/discord-presence.js';

const on = { ...PRESENCE_DEFAULTS, enabled: true };
const room = { signedIn: true, room: 'abc123', since: 1000, live: false, watching: false, resolution: '1080p', fps: 60, people: 3, origin: 'https://example.com' };

test('on by default; nothing is shown once turned off, or while signed out', () => {
  assert.equal(PRESENCE_DEFAULTS.enabled, true);
  assert.ok(buildPresence(PRESENCE_DEFAULTS, room));
  assert.equal(buildPresence({ ...PRESENCE_DEFAULTS, enabled: false }, room), null);
  assert.equal(buildPresence(on, { ...room, signedIn: false }), null);
});

test('by default nothing identifies the room', () => {
  assert.ok(!JSON.stringify(buildPresence(on, { ...room, live: true })).includes('abc123'));
});

test('activity, quality, people and time', () => {
  const live = buildPresence(on, { ...room, live: true, watching: true });
  assert.equal(live.details, 'Transmitindo a tela · 1080p 60 FPS');
  assert.equal(live.state, '3 pessoas na sala');
  assert.equal(live.start, 1000);
  assert.equal(buildPresence(on, { ...room, live: true, resolution: null }).details, 'Transmitindo a tela · 60 FPS');
  assert.equal(buildPresence({ ...on, quality: false }, { ...room, live: true }).details, 'Transmitindo a tela');
  assert.equal(buildPresence(on, { ...room, watching: true }).details, 'Assistindo a uma transmissão');
  assert.equal(buildPresence(on, { ...room, people: 1 }).state, 'Sozinho na sala');
  const bare = buildPresence({ ...on, activity: false, people: false, time: false }, { ...room, live: true });
  assert.equal(bare.details, 'Usando o kScreen');
  assert.equal(bare.state, undefined);
  assert.equal(bare.start, undefined);
});

test('outside a room: only with its option, and with no room data', () => {
  const home = { ...room, room: null, since: 0 };
  assert.equal(buildPresence({ ...on, idle: false }, home), null);
  const shown = buildPresence({ ...on, joinButton: true, roomCode: true }, home);
  assert.equal(shown.details, 'Na tela inicial');
  assert.equal(shown.state, undefined);
  assert.deepEqual(shown.buttons.map(b => b.url), ['https://example.com/']);
});

test('room code and join button when asked for; no links to a local server', () => {
  const prefs = { ...on, roomCode: true, joinButton: true };
  const shown = buildPresence(prefs, room);
  assert.equal(shown.state, '3 pessoas na sala · Sala abc123');
  assert.equal(shown.buttons[0].url, 'https://example.com/?room=abc123');
  for (const origin of ['https://localhost:5173', 'http://127.0.0.1:5173']) {
    const local = buildPresence(prefs, { ...room, origin });
    assert.deepEqual(local.buttons, []);
    assert.equal(local.image, undefined);
  }
});

test('saved prefs: unknown and invalid values fall back to the defaults', () => {
  assert.deepEqual(cleanPresencePrefs({ enabled: 'yes', people: false, other: true }), { ...PRESENCE_DEFAULTS, people: false });
  assert.deepEqual(cleanPresencePrefs(null), { ...PRESENCE_DEFAULTS });
  // Who turned it off stays off.
  assert.equal(cleanPresencePrefs({ enabled: false }).enabled, false);
});

test('the app only hears about changes', () => {
  const calls = [];
  const state = { ...room };
  const p = createPresence({ bridge: { set: (...a) => calls.push(a), onStatus() {} }, getState: () => state, t: s => s });
  p.setAppId('123456789012345678');
  p.set({ enabled: true });
  const n = calls.length;
  p.update();
  assert.equal(calls.length, n);
  state.live = true;
  p.update();
  assert.equal(calls.length, n + 1);
  p.set({ enabled: false });
  assert.equal(calls.at(-1)[1], null);
});
