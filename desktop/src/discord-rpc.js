'use strict';
// Discord Rich Presence: talks to the Discord app of this computer through its local socket (a
// named pipe on Windows), without any dependency. The site decides what to show (Settings >
// Discord) and hands over a finished activity; here it is only checked, throttled and sent.
//
// Frame: opcode (u32 LE) | length (u32 LE) | JSON.
const net = require('node:net');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };
const MAX_FRAME = 1024 * 1024;
const RETRY_MS = 15_000;       // Discord closed: look for it again
const REFUSED_RETRY_MS = 120_000; // Discord refused the application id
const MIN_INTERVAL_MS = 4_000; // Discord takes 5 updates per 20 s
const REPLY_TIMEOUT_MS = 10_000;

function encodeFrame(op, data) {
  const body = Buffer.from(JSON.stringify(data));
  const head = Buffer.alloc(8);
  head.writeUInt32LE(op, 0);
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

// First frame of the buffer: { op, data, size }, or null while it is incomplete.
function decodeFrame(buffer) {
  if (buffer.length < 8) return null;
  const length = buffer.readUInt32LE(4);
  if (length > MAX_FRAME) throw new Error('frame too large');
  if (buffer.length < 8 + length) return null;
  return { op: buffer.readUInt32LE(0), data: JSON.parse(buffer.toString('utf8', 8, 8 + length) || 'null'), size: 8 + length };
}

function socketPaths(platform = process.platform, env = process.env) {
  const ids = Array.from({ length: 10 }, (_, i) => i);
  if (platform === 'win32') return ids.map(i => `\\\\?\\pipe\\discord-ipc-${i}`);
  const base = env.XDG_RUNTIME_DIR || env.TMPDIR || env.TMP || env.TEMP || '/tmp';
  // Plain install, then Flatpak and Snap, which keep the socket in a folder of their own.
  return ['', 'app/com.discordapp.Discord', 'app/com.discordapp.DiscordCanary', 'snap.discord']
    .flatMap(dir => ids.map(i => path.posix.join(base, dir, `discord-ipc-${i}`)));
}

function httpsUrl(raw, max) {
  try {
    const url = new URL(String(raw));
    return url.protocol === 'https:' && url.href.length <= max ? url.href : null;
  } catch { return null; }
}

// Only the fields kScreen uses, within Discord's limits (one bad field refuses the whole activity).
function cleanActivity(input) {
  if (!input || typeof input !== 'object') return null;
  const text = (value) => {
    const s = typeof value === 'string' ? value.trim().slice(0, 128) : '';
    return s.length >= 2 ? s : undefined;
  };
  const out = { type: 0, instance: false };
  if (text(input.details)) out.details = text(input.details);
  if (text(input.state)) out.state = text(input.state);
  if (Number.isSafeInteger(input.start) && input.start > 0) out.timestamps = { start: input.start };
  const image = httpsUrl(input.image, 256);
  if (image) out.assets = { large_image: image, large_text: 'kScreen' };
  const buttons = (Array.isArray(input.buttons) ? input.buttons : []).slice(0, 2)
    .map(b => ({ label: String(b?.label || '').trim().slice(0, 32), url: httpsUrl(b?.url, 512) }))
    .filter(b => b.label && b.url);
  if (buttons.length) out.buttons = buttons;
  return out;
}

const validAppId = (id) => typeof id === 'string' && /^\d{15,22}$/.test(id);

// status: 'off' (nothing to show) | 'searching' (Discord not found) | 'connected' | 'refused'.
function createDiscordRpc({
  paths = socketPaths(), pid = process.pid, onStatus = () => {}, log = () => {},
  retryMs = RETRY_MS, minIntervalMs = MIN_INTERVAL_MS
} = {}) {
  let appId = null;
  let wanted = null;    // activity to show (null: none)
  let sent = '';        // last one sent on this connection
  let lastSentAt = 0;
  let socket = null;
  let ready = false;
  let attempt = 0;      // changes on every connect/close, so late callbacks are ignored
  let retryTimer = null;
  let sendTimer = null;
  let status = 'off';

  function setStatus(next) {
    if (next === status) return;
    status = next;
    onStatus(status);
  }

  function disconnect() {
    attempt++;
    clearTimeout(retryTimer);
    clearTimeout(sendTimer);
    retryTimer = sendTimer = null;
    ready = false;
    sent = '';
    socket?.destroy(); // Discord drops the activity with the connection
    socket = null;
  }

  function retry(next, delay) {
    disconnect();
    if (!wanted) { setStatus('off'); return; }
    setStatus(next);
    retryTimer = setTimeout(connect, delay);
    retryTimer.unref?.();
  }

  function open(file) {
    return new Promise((resolve) => {
      const s = net.connect(file);
      s.once('connect', () => { s.removeAllListeners('error'); resolve(s); });
      s.once('error', () => { s.destroy(); resolve(null); });
    });
  }

  async function connect() {
    disconnect();
    const mine = attempt;
    let found = null;
    for (const file of paths) {
      found = await open(file);
      if (mine !== attempt) { found?.destroy(); return; }
      if (found) break;
    }
    if (!found) { retry('searching', retryMs); return; }
    socket = found;
    let buffer = Buffer.alloc(0);
    let refused = false;
    const lost = () => { if (mine === attempt) retry(refused ? 'refused' : 'searching', refused ? REFUSED_RETRY_MS : retryMs); };
    // A pipe that accepts and never answers must not hold us forever.
    const silent = setTimeout(() => { if (!ready) lost(); }, REPLY_TIMEOUT_MS);
    silent.unref?.();
    found.on('error', lost);
    found.on('close', () => { clearTimeout(silent); lost(); });
    found.on('data', (chunk) => {
      if (mine !== attempt) return;
      buffer = Buffer.concat([buffer, chunk]);
      try {
        for (let frame = decodeFrame(buffer); frame; frame = decodeFrame(buffer)) {
          buffer = buffer.subarray(frame.size);
          if (frame.op === OP.PING) found.write(encodeFrame(OP.PONG, frame.data));
          else if (frame.op === OP.CLOSE) {
            refused = frame.data?.code === 4000; // invalid client id
            log(`Discord fechou a conexão: ${frame.data?.message || ''} (${frame.data?.code ?? '?'})`);
            lost();
            return;
          } else if (frame.op === OP.FRAME && frame.data?.evt === 'READY') {
            clearTimeout(silent);
            ready = true;
            setStatus('connected');
            flush();
          } else if (frame.op === OP.FRAME && frame.data?.evt === 'ERROR') {
            log(`Discord recusou a atividade: ${frame.data?.data?.message || ''}`);
          }
        }
      } catch { lost(); }
    });
    found.write(encodeFrame(OP.HANDSHAKE, { v: 1, client_id: appId }));
  }

  // Sends the latest activity, at most one per interval (the ones in between are skipped).
  function flush() {
    if (!ready || !wanted || sendTimer) return;
    const key = JSON.stringify(wanted);
    if (key === sent) return;
    const wait = lastSentAt + minIntervalMs - Date.now();
    if (wait > 0) {
      sendTimer = setTimeout(() => { sendTimer = null; flush(); }, wait);
      sendTimer.unref?.();
      return;
    }
    sent = key;
    lastSentAt = Date.now();
    socket.write(encodeFrame(OP.FRAME, { cmd: 'SET_ACTIVITY', args: { pid, activity: wanted }, nonce: randomUUID() }));
  }

  return {
    get status() { return status; },
    // Shows an activity, or nothing (null, or an invalid application id).
    set(id, activity) {
      const next = validAppId(id) ? cleanActivity(activity) : null;
      const changedApp = !!next && id !== appId;
      wanted = next;
      if (!next) { disconnect(); setStatus('off'); return; }
      appId = id;
      if (changedApp || status === 'off') { setStatus('searching'); connect(); } else flush();
    },
    close() { wanted = null; disconnect(); setStatus('off'); }
  };
}

module.exports = { createDiscordRpc, cleanActivity, encodeFrame, decodeFrame, socketPaths, OP };
