import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBots } from '../server/bots.js';
import { createChat } from '../server/chat.js';
import { createRoomMod } from '../server/room-mod.js';

const sendJson = (res, status, body) => { res.status = status; res.body = body; };
const readJson = async (req) => req.body || {};
const normalizeRoomId = (id) => String(id || '');
const cleanPeerId = (id) => String(id || '');

function setup() {
  const rooms = new Map();
  const env = { KSCREEN_DATA_DIR: mkdtempSync(join(tmpdir(), 'kscreen-bots-')) };
  const chat = createChat({ rooms, normalizeRoomId, cleanPeerId, sendJson, readJson, env, secret: 'x'.repeat(40) });
  const bots = createBots({ env, rooms, normalizeRoomId, sendJson, readJson });
  chat.onMessage = bots.onChatMessage;
  chat.onInteract = bots.onInteract;
  const voice = { inRoom: () => false, join: async () => ({ status: 409, code: 'SFU', error: 'sfu' }), leave() {} };
  const human = { id: 'u1', displayName: 'Ana', avatarUrl: null };
  const room = { id: 'abc-def-ghi', peers: new Map([['p_ana', { id: 'p_ana', userId: 'u1', name: 'Ana' }]]) };
  rooms.set(room.id, room);
  const call = async (handler, method, path, { body, token, user } = {}) => {
    const req = { method, headers: token ? { authorization: `Bot ${token}` } : {}, body, on() {} };
    const res = {};
    const url = new URL(`http://x${path}`);
    if (handler === 'bot') await bots.handle(req, res, url, { chat, voice });
    else if (handler === 'admin') await bots.admin(req, res, url);
    else await chat(req, res, url, user || human);
    return res;
  };
  return { rooms, bots, chat, room, call };
}

test('admin creates a bot; only its token authenticates', async () => {
  const { call } = setup();
  const created = await call('admin', 'POST', '/api/admin/bots', { body: { name: 'Kennyy' } });
  assert.match(created.body.token, /^kb_[0-9a-f]{12}\./);
  assert.equal((await call('bot', 'GET', '/api/bot/me', { token: created.body.token })).body.name, 'Kennyy');
  assert.equal((await call('bot', 'GET', '/api/bot/me', { token: `${created.body.token}x` })).status, 401);
  const rotated = await call('admin', 'POST', '/api/admin/bots/token', { body: { id: created.body.bot.id } });
  assert.equal((await call('bot', 'GET', '/api/bot/me', { token: created.body.token })).status, 401);
  assert.equal((await call('bot', 'GET', '/api/bot/me', { token: rotated.body.token })).status, 200);
});

test('a chat "/command" reaches the bot; then it may write and use buttons there', async () => {
  const { call, room } = setup();
  const { token } = (await call('admin', 'POST', '/api/admin/bots', { body: { name: 'Kennyy' } })).body;
  await call('bot', 'PUT', '/api/bot/commands', { token, body: { commands: [{ name: 'play', aliases: ['p'] }, { name: 'BAD NAME' }] } });

  // Not called in this room yet: can't write.
  const early = await call('bot', 'POST', '/api/bot/messages', { token, body: { roomId: room.id, content: 'oi' } });
  assert.equal(early.status, 403);

  await call('chat', 'POST', '/api/room/chat/send', { body: { roomId: room.id, peerId: 'p_ana', content: '/p daft punk' } });
  const events = (await call('bot', 'GET', '/api/bot/events?since=0', { token })).body.events;
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].type, events[0].name, events[0].args, events[0].author.name], ['command', 'play', 'daft punk', 'Ana']);

  const posted = await call('bot', 'POST', '/api/bot/messages', {
    token,
    body: {
      roomId: room.id,
      embeds: [{
        type: 'container',
        color: '#F53F5F',
        items: [
          { type: 'text', content: '# <:nowplaying:1490584318697934918> Tocando Agora' },
          { type: 'image', url: 'javascript:alert(1)' },
          { type: 'buttons', buttons: [{ id: 'music-skip', emoji: '<:skip:1490586513065640037>', style: 'primary' }, { id: 'no label' }, { style: 'link', url: 'https://x.dev', label: 'Abrir' }] },
          { type: 'script', content: 'x' }
        ]
      }]
    }
  });
  const embed = posted.body.message.embeds[0];
  assert.equal(posted.body.message.author.bot, true);
  assert.deepEqual(embed.items.map(i => i.type), ['text', 'buttons'], 'unsafe image and unknown items are dropped');
  assert.deepEqual(embed.items[1].buttons.map(b => b.id || b.url), ['music-skip', 'https://x.dev']);

  const click = await call('chat', 'POST', '/api/room/chat/interact', { body: { roomId: room.id, peerId: 'p_ana', id: posted.body.message.id, customId: 'music-skip' } });
  assert.equal(click.status, 200);
  const unknown = await call('chat', 'POST', '/api/room/chat/interact', { body: { roomId: room.id, peerId: 'p_ana', id: posted.body.message.id, customId: 'music-stop' } });
  assert.equal(unknown.status, 404);
  const after = (await call('bot', 'GET', `/api/bot/events?since=${events[0].seq}`, { token })).body.events;
  assert.deepEqual(after.map(e => [e.type, e.customId]), [['button', 'music-skip']]);
});

test('bot images are referenced as attachment:<id> and freed with the message', async () => {
  const { call, room, bots, chat } = setup();
  const { token } = (await call('admin', 'POST', '/api/admin/bots', { body: { name: 'Kennyy' } })).body;
  await call('bot', 'PUT', '/api/bot/commands', { token, body: { commands: [{ name: 'np' }] } });
  await call('chat', 'POST', '/api/room/chat/send', { body: { roomId: room.id, peerId: 'p_ana', content: '/np' } });
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const res = {};
  const req = {
    method: 'POST',
    headers: { authorization: `Bot ${token}` },
    on(event, fn) {
      if (event === 'data') fn(png);
      if (event === 'end') fn();
    }
  };
  await bots.handle(req, res, new URL(`http://x/api/bot/upload?roomId=${room.id}&name=card.png`), { chat, voice: { inRoom: () => false } });
  assert.equal(res.status ?? 200, 200);
  const fileId = res.body.id;
  const posted = await call('bot', 'POST', '/api/bot/messages', { token, body: { roomId: room.id, embeds: [{ type: 'container', items: [{ type: 'image', url: `attachment:${fileId}`, width: 1560, height: 392 }] }] } });
  assert.equal(posted.body.message.embeds[0].items[0].url, `/api/room/chat/file/${room.id}/${fileId}`);
  assert.ok(room.chat.files.has(fileId));
  await call('bot', 'POST', '/api/bot/messages/delete', { token, body: { roomId: room.id, id: posted.body.message.id } });
  assert.ok(!room.chat.files.has(fileId), 'deleting the message frees its image');
});

test('a bot never becomes the room owner', () => {
  const mod = createRoomMod({ secret: 'x'.repeat(40), log: { log() {} } });
  const r = mod.init({ id: 'r', peers: new Map() });
  r.peers.set('p_bot', { id: 'p_bot', userId: 'b_1', bot: true, joinedAt: 1 });
  mod.ensureOwner(r);
  assert.ok(!r.ownerId);
  r.peers.set('p_ana', { id: 'p_ana', userId: 'u1', joinedAt: 2 });
  mod.ensureOwner(r);
  assert.equal(r.ownerId, 'u1');
});

test('HChaCha20 matches the draft-irtf-cfrg-xchacha test vector (XChaCha20 for NodeLink)', async () => {
  const { hchacha20 } = await import('../server/voice-bridge.js');
  const key = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
  const nonce = Buffer.from('000000090000004a0000000031415927', 'hex');
  assert.equal(hchacha20(key, nonce).toString('hex'), '82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc');
});
