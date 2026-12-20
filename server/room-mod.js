// Room roles and moderation: owner (crown), admins (shield), kick and ban.
//
// - The first person in a room is its owner. When the owner leaves (on purpose or by timeout),
//   the earliest admin still inside takes over; with no admin, the earliest person.
// - The owner makes and unmakes admins. Owner and admins kick and ban; an admin can't touch the
//   owner or another admin.
// - Roles and bans are per account (userId), so every device of a person shares them. A ban also
//   covers the guest's IP: a guest login is free, and a new one would dodge it.
// - A ban lasts until the room is gone. The server keeps rooms in memory and restarts, so every
//   member gets a signed copy of the room's roles and bans (`mod`, newest `v` wins) and hands it
//   back when its re-join recreates the room.
import { createHmac, timingSafeEqual } from 'node:crypto';

const KICK_MEMORY_MS = 10 * 60 * 1000;
const MAX_BANS = 200;
const MAX_ADMINS = 50;
// After a restart the owner may re-join a little after the others: keep the role meanwhile.
const RESTORE_GRACE_MS = 45 * 1000;
// Copies are only taken right after a re-join recreated the room (the others come back within a
// poll or two; a throttled background tab within a minute or so).
const RESTORE_WINDOW_MS = 2 * 60 * 1000;

export function createRoomMod({ secret, log = console }) {
  const sign = (body) => createHmac('sha256', `${secret}:room-mod`).update(body).digest('base64url');

  function init(room) {
    room.ownerId ??= null;
    room.admins ||= new Set();
    room.bans ||= new Map(); // userId -> { name, ip, at }
    room.kicked ||= new Map(); // peerId -> { code, at }
    room.modV ||= Date.now();
    return room;
  }

  function roleOf(room, userId) {
    if (!room || !userId) return null;
    if (room.ownerId === userId) return 'owner';
    if (room.admins?.has(userId)) return 'admin';
    return null;
  }

  const touch = (room) => { room.modV = Math.max(Date.now(), (room.modV || 0) + 1); };

  // Called whenever someone joins or leaves: there is always an owner while the room has people.
  function ensureOwner(room) {
    init(room);
    const people = [...room.peers.values()];
    if (!people.length) return;
    if (room.ownerId && people.some(p => p.userId === room.ownerId)) return;
    if (room.ownerId && room.restoredAt && Date.now() - room.restoredAt < RESTORE_GRACE_MS) return;
    const byJoin = people.slice().sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
    const next = byJoin.find(p => room.admins.has(p.userId)) || byJoin[0];
    const before = room.ownerId;
    room.ownerId = next.userId;
    room.admins.delete(next.userId);
    touch(room);
    if (before) log.log(`[MOD] "${next.name}" agora é dono da sala ${room.id}`);
  }

  function isBanned(room, user, ip) {
    if (!room?.bans?.size) return false;
    if (room.bans.has(user.id)) return true;
    return !!(user.guest && ip && [...room.bans.values()].some(b => b.ip && b.ip === ip));
  }

  // The signed copy every member keeps (see the top of this file).
  function snapshot(room) {
    init(room);
    const data = {
      r: room.id,
      v: room.modV,
      o: room.ownerId,
      a: [...room.admins],
      b: [...room.bans].map(([id, b]) => [id, b.name || '', b.ip || ''])
    };
    const body = Buffer.from(JSON.stringify(data)).toString('base64url');
    return `${body}.${sign(body)}`;
  }

  function parse(token, roomId) {
    if (typeof token !== 'string' || token.length > 40000) return null;
    const [body, sig] = token.split('.');
    if (!body || !sig) return null;
    const want = Buffer.from(sign(body));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    try {
      const data = JSON.parse(Buffer.from(body, 'base64url').toString());
      return data && data.r === roomId && Number.isFinite(data.v) ? data : null;
    } catch {
      return null;
    }
  }

  // A member's copy is newer than what the room has (it was recreated after a restart): take it.
  function restore(room, token) {
    init(room);
    if (!room.recreatedAt || Date.now() - room.recreatedAt > RESTORE_WINDOW_MS) return false;
    const data = parse(token, room.id);
    if (!data || data.v <= (room.restoredV || 0)) return false;
    room.restoredV = data.v;
    room.modV = Math.max(room.modV, data.v);
    room.ownerId = typeof data.o === 'string' ? data.o : room.ownerId;
    room.admins = new Set((Array.isArray(data.a) ? data.a : []).filter(id => typeof id === 'string').slice(0, MAX_ADMINS));
    room.bans = new Map((Array.isArray(data.b) ? data.b : []).slice(0, MAX_BANS)
      .filter(b => Array.isArray(b) && typeof b[0] === 'string')
      .map(([id, name, ip]) => [id, { name: String(name || ''), ip: String(ip || ''), at: Date.now() }]));
    room.restoredAt = Date.now();
    log.log(`[MOD] Cargos e banimentos da sala ${room.id} restaurados (${room.bans.size} banidos)`);
    return true;
  }

  // Throws people out: their pages learn why on the next poll (and can't re-join with that id).
  function removeUser(room, userId, code, onRemove) {
    for (const peer of [...room.peers.values()]) {
      if (peer.userId !== userId) continue;
      room.peers.delete(peer.id);
      room.kicked.set(peer.id, { code, at: Date.now() });
      onRemove?.(peer);
    }
    for (const [id, k] of room.kicked) if (Date.now() - k.at > KICK_MEMORY_MS) room.kicked.delete(id);
  }

  // Bans restored from a member's copy reach people already inside.
  function enforceBans(room, onRemove) {
    for (const peer of [...room.peers.values()]) {
      if (isBanned(room, peer, peer.ip)) removeUser(room, peer.userId, 'BANNED', onRemove);
    }
  }

  // action: kick | ban | admin | unadmin. Returns { ok } or { status, error }.
  function act(room, actor, target, action, onRemove) {
    init(room);
    if (!target) return { status: 404, error: 'Participante não encontrado.' };
    if (target.userId === actor.userId) return { status: 400, error: 'Você não pode fazer isso com você mesmo.' };
    const mine = roleOf(room, actor.userId);
    const theirs = roleOf(room, target.userId);
    if (action === 'admin' || action === 'unadmin') {
      if (mine !== 'owner') return { status: 403, error: 'Só o dono da sala muda os admins.' };
      if (action === 'admin') {
        if (room.admins.size >= MAX_ADMINS) return { status: 400, error: 'Admins demais nesta sala.' };
        room.admins.add(target.userId);
      } else {
        room.admins.delete(target.userId);
      }
      touch(room);
      log.log(`[MOD] "${actor.name}" ${action === 'admin' ? 'deu' : 'tirou'} admin de "${target.name}" na sala ${room.id}`);
      return { ok: true };
    }
    if (action !== 'kick' && action !== 'ban') return { status: 400, error: 'Ação inválida.' };
    if (!mine) return { status: 403, error: 'Só o dono e os admins podem expulsar ou banir.' };
    if (theirs === 'owner' || (theirs === 'admin' && mine !== 'owner')) {
      return { status: 403, error: 'Você não pode expulsar ou banir esta pessoa.' };
    }
    if (action === 'ban') {
      if (room.bans.size >= MAX_BANS) return { status: 400, error: 'Banidos demais nesta sala.' };
      room.bans.set(target.userId, { name: target.name, ip: target.guest ? target.ip || '' : '', at: Date.now() });
      room.admins.delete(target.userId);
      touch(room);
    }
    removeUser(room, target.userId, action === 'ban' ? 'BANNED' : 'KICKED', onRemove);
    log.log(`[MOD] "${actor.name}" ${action === 'ban' ? 'baniu' : 'expulsou'} "${target.name}" da sala ${room.id}`);
    ensureOwner(room);
    return { ok: true };
  }

  return { init, roleOf, ensureOwner, isBanned, snapshot, restore, enforceBans, act };
}
