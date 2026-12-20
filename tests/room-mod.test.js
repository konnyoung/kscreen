import assert from 'node:assert/strict';
import test from 'node:test';
import { createRoomMod } from '../server/room-mod.js';

const quiet = { log() {} };
const mod = createRoomMod({ secret: 'x'.repeat(40), log: quiet });

function room(id = 'abc-def-ghj') {
  return mod.init({ id, peers: new Map() });
}

let clock = 1;
function join(r, userId, extra = {}) {
  const peer = { id: `p_${userId}`, userId, name: userId, joinedAt: clock++, ...extra };
  r.peers.set(peer.id, peer);
  mod.ensureOwner(r);
  return peer;
}

test('first in is owner; the owner leaving hands it to an admin first, then the earliest', () => {
  const r = room();
  const a = join(r, 'a');
  const b = join(r, 'b');
  const c = join(r, 'c');
  assert.equal(mod.roleOf(r, 'a'), 'owner');
  assert.equal(mod.act(r, a, c, 'admin').ok, true);
  r.peers.delete(a.id);
  mod.ensureOwner(r);
  assert.equal(mod.roleOf(r, 'c'), 'owner');
  assert.equal(r.admins.has('c'), false);
  r.peers.delete(c.id);
  mod.ensureOwner(r);
  assert.equal(mod.roleOf(r, 'b'), 'owner');
});

test('admins kick people but not the owner or other admins; only the owner makes admins', () => {
  const r = room();
  const a = join(r, 'a');
  const b = join(r, 'b');
  const c = join(r, 'c');
  const d = join(r, 'd');
  assert.equal(mod.act(r, b, c, 'admin').status, 403);
  mod.act(r, a, b, 'admin');
  mod.act(r, a, c, 'admin');
  assert.equal(mod.act(r, b, a, 'kick').status, 403);
  assert.equal(mod.act(r, b, c, 'ban').status, 403);
  assert.equal(mod.act(r, b, d, 'kick').ok, true);
  assert.equal(r.peers.has(d.id), false);
  assert.equal(r.kicked.get(d.id).code, 'KICKED');
  assert.equal(mod.isBanned(r, { id: 'd' }), false);
  assert.equal(mod.act(r, a, b, 'ban').ok, true);
  assert.equal(mod.isBanned(r, { id: 'b' }), true);
  assert.equal(r.admins.has('b'), false);
});

test('a guest ban also covers the IP (a new guest login would dodge it)', () => {
  const r = room();
  const a = join(r, 'a');
  const g = join(r, 'g_1', { guest: true, ip: '1.2.3.4' });
  mod.act(r, a, g, 'ban');
  assert.equal(mod.isBanned(r, { id: 'g_2', guest: true }, '1.2.3.4'), true);
  assert.equal(mod.isBanned(r, { id: 'discord' }, '1.2.3.4'), false);
});

test('roles and bans come back from a signed copy when the room is recreated', () => {
  const r = room();
  const a = join(r, 'a');
  const b = join(r, 'b');
  const c = join(r, 'c');
  mod.act(r, a, b, 'admin');
  mod.act(r, a, c, 'ban');
  const token = mod.snapshot(r);

  // Server restart: b re-joins first and recreates the room.
  const fresh = mod.init({ id: r.id, peers: new Map(), recreatedAt: Date.now() });
  assert.equal(mod.restore(fresh, token), true);
  join(fresh, 'b');
  assert.equal(fresh.ownerId, 'a', 'the owner keeps the role while it re-joins');
  assert.equal(mod.roleOf(fresh, 'b'), 'admin');
  assert.equal(mod.isBanned(fresh, { id: 'c' }), true);

  // Tampered, for another room, or a room that was not just recreated: ignored.
  const [body, sig] = token.split('.');
  const other = mod.init({ id: r.id, peers: new Map(), recreatedAt: Date.now() });
  assert.equal(mod.restore(other, `${body}x.${sig}`), false);
  assert.equal(mod.restore(mod.init({ id: 'zzz-zzz-zzz', peers: new Map(), recreatedAt: Date.now() }), token), false);
  assert.equal(mod.restore(room(r.id), token), false);
});

test('owner and admins see the ban list (without IPs) and unban', () => {
  const r = room();
  const a = join(r, 'a');
  const b = join(r, 'b');
  const c = join(r, 'c');
  const g = join(r, 'g_1', { guest: true, ip: '1.2.3.4', avatarUrl: '/avatars/2.jpg' });
  mod.act(r, a, b, 'admin');
  mod.act(r, a, g, 'ban');
  assert.equal(mod.banList(r, 'c'), null);
  const list = mod.banList(r, 'b');
  assert.equal(list.length, 1);
  assert.equal(list[0].by, 'a');
  assert.equal(list[0].avatarUrl, '/avatars/2.jpg');
  assert.equal('ip' in list[0], false);
  assert.equal(mod.unban(r, c, 'g_1').status, 403);
  assert.equal(mod.unban(r, b, 'g_1').ok, true);
  assert.equal(mod.isBanned(r, { id: 'g_2', guest: true }, '1.2.3.4'), false);
  assert.equal(mod.unban(r, b, 'g_1').status, 404);
});
