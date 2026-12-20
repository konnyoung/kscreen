// Bots (Kennyy and the like): accounts with a token instead of a login, a small event stream
// with the slash commands people type in the room chat, chat messages with embeds and a voice
// connection that speaks the Discord voice protocol (server/voice-bridge.js), so a Lavalink node
// such as Kennyy-Link plays into a kScreen room the way it plays into a Discord channel.
//
// Tokens are created in the admin panel (or `node server/bots.js create "Nome"`) and saved, only
// as a hash, in KSCREEN_DATA_DIR/bots.json. A request carries `Authorization: Bot <token>`.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_BOTS = 20;
const MAX_COMMANDS = 25;
const MAX_EVENTS = 200;
const LONG_POLL_MS = 25000;
// A bot that hasn't asked for events this long is offline: its commands aren't routed to it.
const ONLINE_MS = 60 * 1000;
// A bot may write in a room for this long after someone there used one of its commands.
const ROOM_GRANT_MS = 30 * 60 * 1000;

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const dataDirOf = (env) => env.KSCREEN_DATA_DIR || join(homedir(), '.kscreen');

function readStore(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(data?.bots) ? data.bots : [];
  } catch {
    return [];
  }
}

function writeStore(file, bots) {
  mkdirSync(join(file, '..'), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ bots }, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

// New bot or new token for an existing one. The token is shown once and never stored.
function issueToken(bot) {
  const secret = randomBytes(24).toString('base64url');
  bot.tokenHash = sha256(secret);
  return `kb_${bot.id}.${secret}`;
}

function newBot(name, avatarUrl) {
  return {
    id: randomBytes(6).toString('hex'),
    name: String(name || 'Bot').trim().slice(0, 32) || 'Bot',
    avatarUrl: /^(https:\/\/|\/)[^\s"'<>]{1,400}$/.test(String(avatarUrl || '')) ? String(avatarUrl) : '/avatar.png',
    tokenHash: '',
    createdAt: Date.now()
  };
}

// Numeric id for the voice protocol (Lavalink and Discord use 64-bit snowflakes).
export function numericId(text) {
  return (BigInt(`0x${sha256(String(text)).slice(0, 15)}`) + 1n).toString();
}

const cleanCommandName = (v) => String(v || '').toLowerCase().trim().replace(/^\//, '');
const COMMAND_RE = /^[a-z0-9_-]{1,32}$/;

export function createBots({ env, rooms, normalizeRoomId, sendJson, readJson }) {
  const file = join(dataDirOf(env), 'bots.json');
  let bots = readStore(file);
  let loadedAt = 0;
  // Tokens created by the CLI while the site runs are picked up on the next request.
  const refresh = () => {
    try {
      const mtime = statSync(file).mtimeMs;
      if (mtime !== loadedAt) {
        loadedAt = mtime;
        bots = readStore(file);
      }
    } catch { /* no file yet */ }
  };
  refresh();
  const save = () => {
    writeStore(file, bots);
    try { loadedAt = statSync(file).mtimeMs; } catch { /* written above */ }
  };

  // Changes on every start: a bot that sees it change registers its commands again.
  const epoch = randomBytes(4).toString('hex');
  // Runtime state per bot id: commands it registered, its event queue, rooms it may write in.
  const live = new Map();
  const liveOf = (id) => {
    let s = live.get(id);
    if (!s) {
      s = { commands: [], events: [], seq: Date.now(), waiters: new Set(), lastSeen: 0, rooms: new Map() };
      live.set(id, s);
    }
    return s;
  };
  const online = (id) => Date.now() - (live.get(id)?.lastSeen || 0) < ONLINE_MS;

  function userOf(bot) {
    return { id: `b_${bot.id}`, botId: bot.id, displayName: bot.name, username: null, avatarUrl: bot.avatarUrl, nameColor: null, guest: false, bot: true };
  }

  function authenticate(req) {
    const header = String(req.headers.authorization || '');
    const m = /^Bot\s+kb_([0-9a-f]{12})\.([\w-]{20,64})$/.exec(header.trim());
    if (!m) return null;
    refresh();
    const bot = bots.find(b => b.id === m[1]);
    if (!bot?.tokenHash) return null;
    const a = Buffer.from(bot.tokenHash);
    const b = Buffer.from(sha256(m[2]));
    return a.length === b.length && timingSafeEqual(a, b) ? bot : null;
  }

  function push(botId, event) {
    const s = liveOf(botId);
    s.seq = Math.max(s.seq + 1, Date.now());
    s.events.push({ ...event, seq: s.seq });
    if (s.events.length > MAX_EVENTS) s.events.splice(0, s.events.length - MAX_EVENTS);
    for (const done of s.waiters) done();
  }

  // A chat message: "/name args" goes to the online bot that registered that command.
  function onChatMessage(room, msg, peer) {
    if (!msg?.content?.startsWith('/') || msg.author?.bot) return;
    const head = msg.content.slice(1).split(/\s+/)[0];
    const name = cleanCommandName(head);
    if (!COMMAND_RE.test(name)) return;
    const bot = bots.find(b => online(b.id) && liveOf(b.id).commands.some(c => c.name === name || c.aliases?.includes(name)));
    if (!bot) return;
    const s = liveOf(bot.id);
    const command = s.commands.find(c => c.name === name || c.aliases?.includes(name));
    s.rooms.set(room.id, Date.now());
    push(bot.id, {
      type: 'command',
      roomId: room.id,
      messageId: msg.id,
      name: command.name,
      args: msg.content.slice(1 + head.length).trim(),
      author: { id: msg.author.id, name: msg.author.name, avatarUrl: msg.author.avatarUrl || null },
      peerId: peer?.id || null
    });
  }

  // A button of a bot message was clicked (server/chat.js "interact"): goes to the bot that wrote it.
  function onInteract(room, msg, customId, user, peer) {
    const bot = bots.find(b => `b_${b.id}` === msg.author?.id);
    if (!bot) return;
    liveOf(bot.id).rooms.set(room.id, Date.now());
    push(bot.id, {
      type: 'button',
      roomId: room.id,
      messageId: msg.id,
      customId,
      author: { id: user.id, name: user.displayName, avatarUrl: user.avatarUrl || null },
      peerId: peer?.id || null
    });
  }

  // Commands people can use in this room (chat autocomplete).
  function commandList() {
    const list = [];
    for (const bot of bots) {
      if (!online(bot.id)) continue;
      for (const c of liveOf(bot.id).commands) list.push({ bot: bot.name, name: c.name, description: c.description, usage: c.usage });
    }
    return list;
  }

  const mayWrite = (bot, room, voice) => {
    const at = liveOf(bot.id).rooms.get(room.id) || 0;
    return Date.now() - at < ROOM_GRANT_MS || voice.inRoom(room, `b_${bot.id}`);
  };

  // /api/bot/* (authenticated by token). `chat` and `voice` are wired in by vite.config.js.
  async function handle(req, res, url, { chat, voice }) {
    const bot = authenticate(req);
    if (!bot) {
      sendJson(res, 401, { error: 'Token de bot inválido.' });
      return;
    }
    const s = liveOf(bot.id);
    s.lastSeen = Date.now();
    const user = userOf(bot);
    const route = url.pathname.slice('/api/bot/'.length);

    if (req.method === 'GET' && route === 'me') {
      sendJson(res, 200, { id: bot.id, name: bot.name, avatarUrl: bot.avatarUrl, userId: numericId(`bot:${bot.id}`) });
      return;
    }

    if (req.method === 'PUT' && route === 'commands') {
      const data = await readJson(req).catch(() => ({}));
      const list = [];
      for (const c of Array.isArray(data.commands) ? data.commands.slice(0, MAX_COMMANDS) : []) {
        const name = cleanCommandName(c?.name);
        if (!COMMAND_RE.test(name) || list.some(x => x.name === name)) continue;
        const aliases = (Array.isArray(c.aliases) ? c.aliases : []).map(cleanCommandName).filter(a => COMMAND_RE.test(a) && a !== name).slice(0, 5);
        list.push({ name, aliases, description: String(c.description || '').slice(0, 100), usage: String(c.usage || '').slice(0, 100) });
      }
      s.commands = list;
      sendJson(res, 200, { commands: list });
      return;
    }

    if (req.method === 'GET' && route === 'events') {
      let since = Number(url.searchParams.get('since')) || 0;
      if (since > s.seq) since = 0;
      const pending = () => s.events.filter(e => e.seq > since);
      if (!pending().length) {
        await new Promise((resolve) => {
          const done = () => { clearTimeout(timer); s.waiters.delete(done); resolve(); };
          const timer = setTimeout(done, LONG_POLL_MS);
          s.waiters.add(done);
          req.on('close', done);
        });
      }
      if (res.writableEnded || req.destroyed) return;
      s.lastSeen = Date.now();
      sendJson(res, 200, { events: pending(), seq: s.seq, epoch, commands: s.commands.length });
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 404, { error: 'Rota não encontrada' });
      return;
    }

    // Image for an embed: raw body, ?roomId=&name=. Used as "attachment:<id>" in the embed.
    if (route === 'upload') {
      const room = rooms.get(normalizeRoomId(url.searchParams.get('roomId')));
      if (!room || !mayWrite(bot, room, voice)) {
        sendJson(res, 404, { error: 'Sala não encontrada.' });
        return;
      }
      const buf = await readRaw(req, 8 * 1024 * 1024).catch(() => null);
      if (!buf) {
        sendJson(res, 413, { error: 'Imagem grande demais (máximo 8 MB).' });
        return;
      }
      const result = chat.uploadAs(room, user, buf, url.searchParams.get('name'));
      sendJson(res, result.status || 200, result.status ? { error: result.error } : result);
      return;
    }

    const data = await readJson(req).catch(() => ({}));
    const room = rooms.get(normalizeRoomId(data.roomId));
    if (!room) {
      sendJson(res, 404, { error: 'Sala não encontrada.' });
      return;
    }

    if (route === 'messages' || route === 'messages/edit' || route === 'messages/delete') {
      if (!mayWrite(bot, room, voice)) {
        sendJson(res, 403, { error: 'O bot só escreve em salas onde foi chamado.' });
        return;
      }
      const result = route === 'messages' ? chat.postAs(room, user, data)
        : route === 'messages/edit' ? chat.editAs(room, user, data)
        : chat.deleteAs(room, user, data);
      sendJson(res, result.status || 200, result.status ? { error: result.error } : { message: result.message });
      return;
    }

    if (route === 'voice/join') {
      if (!mayWrite(bot, room, voice)) {
        sendJson(res, 403, { error: 'O bot só entra em salas onde foi chamado.' });
        return;
      }
      const result = await voice.join(room, user, (reason) => push(bot.id, { type: 'voice_closed', roomId: room.id, reason }));
      sendJson(res, result.status || 200, result.status ? { error: result.error, code: result.code } : result);
      return;
    }

    if (route === 'voice/leave') {
      voice.leave(room, user.id, 'left');
      sendJson(res, 200, { success: true });
      return;
    }

    sendJson(res, 404, { error: 'Rota não encontrada' });
  }

  // /api/admin/bots (the admin check is done by vite.config.js).
  async function admin(req, res, url) {
    refresh();
    const route = url.pathname.slice('/api/admin/bots'.length);
    const view = (b) => ({ id: b.id, name: b.name, avatarUrl: b.avatarUrl, createdAt: b.createdAt, online: online(b.id), commands: liveOf(b.id).commands.length });
    if (req.method === 'GET' && route === '') {
      sendJson(res, 200, { bots: bots.map(view) });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 404, { error: 'Rota não encontrada' });
      return;
    }
    const data = await readJson(req).catch(() => ({}));
    if (route === '') {
      if (bots.length >= MAX_BOTS) {
        sendJson(res, 400, { error: `Limite de ${MAX_BOTS} bots.` });
        return;
      }
      const bot = newBot(data.name, data.avatarUrl);
      const token = issueToken(bot);
      bots.push(bot);
      save();
      sendJson(res, 200, { bot: view(bot), token });
      return;
    }
    const bot = bots.find(b => b.id === String(data.id || ''));
    if (!bot) {
      sendJson(res, 404, { error: 'Bot não encontrado.' });
      return;
    }
    if (route === '/token') {
      const token = issueToken(bot);
      save();
      sendJson(res, 200, { bot: view(bot), token });
      return;
    }
    if (route === '/delete') {
      bots = bots.filter(b => b !== bot);
      live.delete(bot.id);
      save();
      sendJson(res, 200, { success: true });
      return;
    }
    sendJson(res, 404, { error: 'Rota não encontrada' });
  }

  return { handle, admin, onChatMessage, onInteract, commandList };
}

// CLI: node server/bots.js create "Kennyy" [avatarUrl] | list | token <id> | delete <id>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const file = join(dataDirOf(env), 'bots.json');
  const bots = readStore(file);
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'create') {
    const bot = newBot(a, b);
    const token = issueToken(bot);
    bots.push(bot);
    writeStore(file, bots);
    console.log(`Bot "${bot.name}" criado (${bot.id}). Token (guarde agora, não aparece de novo):\n${token}`);
  } else if (cmd === 'token') {
    const bot = bots.find(x => x.id === a);
    if (!bot) throw new Error('Bot não encontrado');
    const token = issueToken(bot);
    writeStore(file, bots);
    console.log(token);
  } else if (cmd === 'delete') {
    writeStore(file, bots.filter(x => x.id !== a));
    console.log('Removido.');
  } else {
    for (const x of bots) console.log(`${x.id}  ${x.name}  ${new Date(x.createdAt).toISOString()}`);
    if (!bots.length) console.log(`Nenhum bot em ${file}. Crie com: node server/bots.js create "Kennyy"`);
  }
}
