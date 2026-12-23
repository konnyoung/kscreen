// Voice for bots. To a Lavalink node (Kennyy-Link, Lavalink, NodeLink) this is a Discord voice
// server: WebSocket handshake (identify, hello, ready, select protocol, session description,
// heartbeat) and RTP over UDP encrypted with aead_aes256_gcm_rtpsize, without DAVE. To the room
// it is one more participant: a server-side WebRTC peer (werift) that every browser dials (its id
// sorts last, see syncRoster in src/webrtc.js) and that sends the node's Opus packets, unchanged,
// on the microphone m-line. Old pages need nothing new: the bot is someone talking on the mic.
//
// Only P2P rooms for now: a room in the SFU (LiveKit) is refused, and a room that moves to the SFU
// while the bot plays makes it leave (reason "sfu"). docs/webrtc-regras.md has the rules.
//
// Env: KSCREEN_VOICE_PORT (WebSocket + UDP, default 5175), KSCREEN_VOICE_ENDPOINT (what the node
// connects to, default ws://127.0.0.1:<port>; behind a TLS proxy e.g. voz.example.com),
// KSCREEN_VOICE_UDP_IP (IP the node sends RTP to, default 127.0.0.1), KSCREEN_VOICE_WS_HOST
// (where the WebSocket listens, default 0.0.0.0; 127.0.0.1 behind a proxy), KSCREEN_BOT_ICE_PORTS
// ("50000-50100", the bot's WebRTC ports) and KSCREEN_BOT_ICE_IP (public IP of a server behind NAT).
import { createDecipheriv, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import { numericId } from './bots.js';

// Both AEAD modes Discord offers today. Songbird and Lavalink (Koe) pick from the list we send;
// NodeLink asks for its configured one (xchacha20 by default) and follows our answer.
const MODES = ['aead_aes256_gcm_rtpsize', 'aead_xchacha20_poly1305_rtpsize'];
const HEARTBEAT_MS = 13750;
const CHECK_MS = 2000;
// Leaves a room where nobody (only bots) is left for this long.
const EMPTY_MS = 30 * 1000;
// "Speaking" ring on the bot's card: audio in the last moment.
const SPEAKING_HOLD_MS = 400;
const OPUS_SILENCE = Buffer.from([0xf8, 0xff, 0xfe]);
// Same peer id format as the clients (cleanPeerId), sorting after any of theirs: browsers dial us.
const botPeerId = () => `p_zzzzzz${randomBytes(5).toString('hex')}`;

// HChaCha20 (draft-irtf-cfrg-xchacha): 20 ChaCha rounds over constants, key and a 16-byte nonce;
// words 0-3 and 12-15 are the subkey. Node has ChaCha20-Poly1305 but not the X variant.
export function hchacha20(key, nonce16) {
  const x = new Uint32Array(16);
  x.set([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
  for (let i = 0; i < 8; i++) x[4 + i] = key.readUInt32LE(i * 4);
  for (let i = 0; i < 4; i++) x[12 + i] = nonce16.readUInt32LE(i * 4);
  const rotl = (v, c) => (v << c) | (v >>> (32 - c));
  const qr = (a, b, c, d) => {
    x[a] += x[b]; x[d] = rotl(x[d] ^ x[a], 16);
    x[c] += x[d]; x[b] = rotl(x[b] ^ x[c], 12);
    x[a] += x[b]; x[d] = rotl(x[d] ^ x[a], 8);
    x[c] += x[d]; x[b] = rotl(x[b] ^ x[c], 7);
  };
  for (let i = 0; i < 10; i++) {
    qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
    qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
  }
  const out = Buffer.alloc(32);
  [0, 1, 2, 3, 12, 13, 14, 15].forEach((w, i) => out.writeUInt32LE(x[w], i * 4));
  return out;
}

export const humans = (room) => [...room.peers.values()].filter(p => !p.bot).length;

function parsePorts(text) {
  const m = /^(\d{2,5})-(\d{2,5})$/.exec(String(text || '').trim());
  if (!m) return undefined;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a > 0 && b <= 65535 && a < b ? [a, b] : undefined;
}

export function createVoiceBridge({ env, rooms, log = console }) {
  const port = Number(env.KSCREEN_VOICE_PORT) || 5175;
  const endpoint = String(env.KSCREEN_VOICE_ENDPOINT || `ws://127.0.0.1:${port}`).replace(/\/+$/, '');
  const udpIp = env.KSCREEN_VOICE_UDP_IP || '127.0.0.1';
  // Behind a TLS proxy (nginx) the WebSocket only needs to listen on 127.0.0.1.
  const wsHost = env.KSCREEN_VOICE_WS_HOST || '0.0.0.0';
  const icePorts = parsePorts(env.KSCREEN_BOT_ICE_PORTS);
  const iceIp = String(env.KSCREEN_BOT_ICE_IP || '').trim();

  const sessions = new Map(); // `${roomId}|${userId}` -> session
  const byToken = new Map();
  const bySsrc = new Map();
  let started = null;
  let werift = null;
  let udp = null;

  // Started on the first join, so a site without bots opens no ports. The dev server may build the
  // middleware again (config reload): the previous instance is closed first.
  async function start() {
    started ??= (async () => {
      werift = await import('werift');
      const { WebSocketServer } = await import('ws');
      await globalThis.__kscreenVoiceBridge?.close?.();
      udp = dgram.createSocket('udp4');
      udp.on('message', onUdp);
      await new Promise((resolve, reject) => {
        udp.once('error', reject);
        udp.bind(port, () => { udp.off('error', reject); resolve(); });
      });
      const wss = new WebSocketServer({ port, host: wsHost });
      await new Promise((resolve, reject) => {
        wss.once('listening', resolve);
        wss.once('error', reject);
      });
      wss.on('connection', onGateway);
      globalThis.__kscreenVoiceBridge = {
        close: () => new Promise((resolve) => {
          for (const s of sessions.values()) close(s, 'restart');
          try { udp.close(); } catch { /* closed */ }
          wss.close(() => resolve());
          setTimeout(resolve, 1000);
        })
      };
      log.log(`[BOT-VOICE] Servidor de voz em ${endpoint} (WebSocket e UDP na porta ${port})`);
    })().catch((err) => {
      started = null;
      throw err;
    });
    return started;
  }

  // --- room side ---

  async function join(room, user, onClosed) {
    if (room.mode === 'sfu') {
      return { status: 409, code: 'SFU', error: 'Esta sala está no servidor de mídia (SFU). O bot ainda só toca em salas P2P.' };
    }
    try {
      await start();
    } catch (err) {
      log.error('[BOT-VOICE] Não foi possível abrir o servidor de voz:', err.message);
      return { status: 503, error: 'Servidor de voz indisponível.' };
    }
    const key = `${room.id}|${user.id}`;
    let s = sessions.get(key);
    if (!s) {
      s = {
        key,
        roomId: room.id,
        user,
        peerId: botPeerId(),
        token: randomBytes(18).toString('base64url'),
        sessionId: randomBytes(16).toString('hex'),
        guildId: numericId(`room:${room.id}`),
        ssrc: randomBytes(4).readUInt32BE(0) >>> 1 || 1,
        secret: randomBytes(32),
        ws: null,
        udpAddr: null,
        track: new werift.MediaStreamTrack({ kind: 'audio' }),
        links: new Map(), // browser peer id -> { pc, connId, dc, pending, remote }
        lastAudio: 0,
        speaking: false,
        emptySince: 0,
        onClosed,
        closed: false
      };
      sessions.set(key, s);
      byToken.set(s.token, s);
      bySsrc.set(s.ssrc, s);
      s.timer = setInterval(() => check(s), CHECK_MS);
      s.timer.unref?.();
      log.log(`[BOT-VOICE] "${user.displayName}" entrou na sala ${room.id}`);
    }
    s.onClosed = onClosed;
    addPeer(room, s);
    return {
      roomId: room.id,
      guildId: s.guildId,
      channelId: s.guildId,
      sessionId: s.sessionId,
      token: s.token,
      endpoint,
      peerId: s.peerId
    };
  }

  // The bot in the roster. Browsers see a person with the mic open (state m: false).
  function addPeer(room, s) {
    const existing = room.peers.get(s.peerId);
    room.peers.set(s.peerId, {
      id: s.peerId,
      userId: s.user.id,
      device: 'bot',
      bot: true,
      name: s.user.displayName,
      username: null,
      guest: false,
      avatarUrl: s.user.avatarUrl,
      nameColor: null,
      lastSeen: Date.now(),
      joinedAt: existing?.joinedAt || Date.now(),
      sfuCapable: true,
      hybrid: true,
      p2pTest: false,
      state: { v: Date.now(), s: false, a: false, n: null, m: false, d: false, c: false, w: [], sa: false },
      fails: new Set(),
      net: null,
      ip: '',
      queue: [],
      bridge: { signal: (from, type, payload) => onSignal(s, from, type, payload) }
    });
    room.lastActive = Date.now();
  }

  function check(s) {
    const room = rooms.get(s.roomId);
    const peer = room?.peers.get(s.peerId);
    if (!room) return close(s, 'room_gone');
    if (!peer) return close(s, 'kicked');
    if (room.mode === 'sfu') return close(s, 'sfu');
    peer.lastSeen = Date.now();
    if (humans(room)) {
      s.emptySince = 0;
    } else {
      s.emptySince ||= Date.now();
      if (Date.now() - s.emptySince > EMPTY_MS) return close(s, 'empty');
    }
    // Links to people who left the room.
    for (const id of [...s.links.keys()]) if (!room.peers.has(id)) dropLink(s, id);
    if (s.speaking && Date.now() - s.lastAudio > SPEAKING_HOLD_MS) setSpeaking(s, false);
  }

  function leave(room, userId, reason) {
    const s = sessions.get(`${room.id}|${userId}`);
    if (s) close(s, reason);
  }

  function closeRoom(room, reason) {
    for (const s of [...sessions.values()]) if (s.roomId === room.id) close(s, reason);
  }

  function close(s, reason) {
    if (s.closed) return;
    s.closed = true;
    clearInterval(s.timer);
    sessions.delete(s.key);
    byToken.delete(s.token);
    bySsrc.delete(s.ssrc);
    const room = rooms.get(s.roomId);
    for (const [id, link] of s.links) {
      const target = room?.peers.get(id);
      if (target && !target.bot) target.queue.push({ fromPeerId: s.peerId, type: 'bye', payload: { connId: link.connId } });
      try { link.pc.close(); } catch { /* closed */ }
    }
    s.links.clear();
    if (room?.peers.get(s.peerId)?.bridge) room.peers.delete(s.peerId);
    // 4014: "disconnected" in the Discord voice protocol; the node reports WebSocketClosedEvent.
    try { s.ws?.close(4014, reason); } catch { /* closed */ }
    try { s.track.stop(); } catch { /* stopped */ }
    log.log(`[BOT-VOICE] "${s.user.displayName}" saiu da sala ${s.roomId} (${reason})`);
    s.onClosed?.(reason);
  }

  const inRoom = (room, userId) => sessions.has(`${room.id}|${userId}`);

  // --- WebRTC with each browser (the bot only answers) ---

  function sendTo(s, toPeerId, type, payload) {
    const target = rooms.get(s.roomId)?.peers.get(toPeerId);
    if (!target || target.bot) return;
    target.queue.push({ fromPeerId: s.peerId, type, payload });
  }

  function dropLink(s, id) {
    const link = s.links.get(id);
    if (!link) return;
    s.links.delete(id);
    try { link.pc.close(); } catch { /* closed */ }
  }

  async function onSignal(s, from, type, payload) {
    if (s.closed || !payload?.connId) return;
    // Secondary connections (lane "test", "sa", old "files") are not for the bot: rule 1.
    if (payload.lane) return;
    let link = s.links.get(from);
    if (type === 'offer') {
      if (link && link.connId !== payload.connId) {
        dropLink(s, from);
        link = null;
      }
      if (!link) link = createLink(s, from, payload.connId);
      await answer(s, link, payload.description).catch((err) => {
        log.warn(`[BOT-VOICE] Falha ao responder ${from}: ${err.message}`);
        dropLink(s, from);
      });
      return;
    }
    if (!link || link.connId !== payload.connId) return;
    if (type === 'candidate') {
      if (!payload.candidate?.candidate) return;
      if (!link.remote) link.pending.push(payload.candidate);
      else await link.pc.addIceCandidate(payload.candidate).catch(() => {});
    } else if (type === 'bye') {
      dropLink(s, from);
    }
  }

  function createLink(s, peerId, connId) {
    const { RTCPeerConnection, RTCRtpCodecParameters } = werift;
    const pc = new RTCPeerConnection({
      codecs: {
        // Stereo in both directions of the SDP: Chrome decodes mono without it.
        audio: [new RTCRtpCodecParameters({ mimeType: 'audio/opus', clockRate: 48000, channels: 2, parameters: 'minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=510000' })],
        // Only so the browser's video m-lines get an answer; the bot sends no video.
        video: [new RTCRtpCodecParameters({ mimeType: 'video/VP8', clockRate: 90000 })]
      },
      bundlePolicy: 'max-bundle',
      ...(icePorts ? { icePortRange: icePorts } : {}),
      ...(iceIp ? { iceAdditionalHostAddresses: [iceIp] } : {})
    });
    const link = { peerId, pc, connId, dc: null, pending: [], remote: false };
    s.links.set(peerId, link);

    // Same pre-negotiated channels as the clients (createPeer): control (0) and files (1).
    const dc = pc.createDataChannel('control', { negotiated: true, id: 0 });
    link.dc = dc;
    dc.onopen = () => {
      // No feature in caps: the clients keep the old behaviour with us (rule 2).
      send(link, { type: 'caps' });
      send(link, { type: 'screen_status', streaming: false, hasAudio: false, native: false });
      send(link, voiceState(s));
      send(link, { type: 'watching', ids: [] });
    };
    dc.onMessage.subscribe((data) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (msg?.type === 'ping') send(link, { type: 'pong', timestamp: msg.timestamp });
      else if (msg?.type === 'bye') dropLink(s, peerId);
    });
    pc.createDataChannel('files', { negotiated: true, id: 1 });

    pc.onIceCandidate.subscribe((candidate) => {
      if (!candidate || s.links.get(peerId) !== link) return;
      sendTo(s, peerId, 'candidate', { connId, candidate: candidate.toJSON ? candidate.toJSON() : candidate });
    });
    pc.connectionStateChange.subscribe((state) => {
      if (state === 'connected') log.log(`[BOT-VOICE] Conexão P2P de "${s.user.displayName}" com ${rooms.get(s.roomId)?.peers.get(peerId)?.name || peerId} estabelecida`);
      if (state === 'failed' || state === 'closed') {
        if (s.links.get(peerId) === link) dropLink(s, peerId);
      }
    });
    return link;
  }

  async function answer(s, link, description) {
    if (!description?.type || typeof description.sdp !== 'string') return;
    const { pc } = link;
    await pc.setRemoteDescription(description);
    link.remote = true;
    // m-lines in the clients' fixed order: screen video, screen audio, mic, camera.
    const audios = pc.getTransceivers().filter(t => t.kind === 'audio');
    for (const t of pc.getTransceivers()) t.setDirection('inactive');
    const mic = audios[1] || audios[0];
    if (mic) {
      mic.setDirection('sendonly');
      await mic.sender.replaceTrack(s.track);
    }
    for (const c of link.pending.splice(0)) await pc.addIceCandidate(c).catch(() => {});
    const local = await pc.createAnswer();
    await pc.setLocalDescription(local);
    sendTo(s, link.peerId, 'answer', { connId: link.connId, description: { type: 'answer', sdp: pc.localDescription.sdp } });
  }

  function send(link, msg) {
    try {
      if (link.dc?.readyState === 'open') link.dc.send(JSON.stringify(msg));
    } catch { /* closed */ }
  }

  const voiceState = (s) => ({ type: 'voice_state', micMuted: false, deafened: false, speaking: s.speaking, camera: false });

  function setSpeaking(s, on) {
    if (s.speaking === on) return;
    s.speaking = on;
    for (const link of s.links.values()) send(link, voiceState(s));
  }

  // --- Discord voice gateway (the node's side) ---

  // A node on this same machine reaches us through the proxy (Cloudflare shows our own public
  // IP as its address): it gets 127.0.0.1, because clouds like Oracle don't route a server's
  // packets to its own public IP. Any other node gets KSCREEN_VOICE_UDP_IP.
  function udpIpFor(req) {
    const from = String(req?.headers?.['cf-connecting-ip'] || req?.headers?.['x-real-ip'] || req?.socket?.remoteAddress || '')
      .replace(/^::ffff:/, '');
    return from === udpIp || from === '::1' || from.startsWith('127.') ? '127.0.0.1' : udpIp;
  }

  function onGateway(ws, req) {
    let s = null;
    let alive = setTimeout(() => ws.close(4003, 'not authenticated'), 10000);
    const reply = (op, d) => { try { ws.send(JSON.stringify({ op, d })); } catch { /* closed */ } };
    ws.on('message', (raw, binary) => {
      if (binary) return; // DAVE (binary opcodes) is never offered
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      const { op, d } = msg || {};
      if (op === 0) {
        const found = byToken.get(String(d?.token || ''));
        if (!found || found.sessionId !== String(d?.session_id || '') || String(d?.server_id || '') !== found.guildId) {
          ws.close(4004, 'authentication failed');
          return;
        }
        clearTimeout(alive);
        alive = null;
        s = found;
        if (s.ws && s.ws !== ws) { try { s.ws.close(4006, 'replaced'); } catch { /* closed */ } }
        s.ws = ws;
        // A new node (failover) or a reconnect starts its own RTP sequence and timestamp: the
        // senders are told on its first packet, or they drop the new numbers as old ones.
        s.newSource = true;
        reply(8, { heartbeat_interval: HEARTBEAT_MS, v: 4 });
        reply(2, { ssrc: s.ssrc, ip: udpIpFor(req), port, modes: MODES, heartbeat_interval: HEARTBEAT_MS });
        log.log(`[BOT-VOICE] Node de áudio conectado à sala ${s.roomId}`);
      } else if (op === 1 && s) {
        // A mode we don't have gets AES-GCM; clients that can't follow the answer fail as on Discord.
        s.mode = MODES.includes(d?.data?.mode) ? d.data.mode : MODES[0];
        reply(4, { mode: s.mode, secret_key: [...s.secret], dave_protocol_version: 0 });
      } else if (op === 3) {
        reply(6, d);
      }
    });
    ws.on('close', () => {
      if (alive) clearTimeout(alive);
      if (s?.ws === ws) s.ws = null;
    });
    ws.on('error', () => {});
  }

  // --- RTP from the node ---

  function onUdp(buf, rinfo) {
    // IP discovery (74 bytes, type 1): answer with the address and port we see.
    if (buf.length === 74 && buf.readUInt16BE(0) === 1) {
      const s = bySsrc.get(buf.readUInt32BE(4));
      if (!s) return;
      s.udpAddr = rinfo;
      const out = Buffer.alloc(74);
      out.writeUInt16BE(2, 0);
      out.writeUInt16BE(70, 2);
      out.writeUInt32BE(s.ssrc, 4);
      out.write(rinfo.address, 8, 63, 'ascii');
      out.writeUInt16BE(rinfo.port, 72);
      udp.send(out, rinfo.port, rinfo.address);
      return;
    }
    if (buf.length < 12 + 16 + 4 || (buf[0] & 0xc0) !== 0x80) return; // keepalive or junk
    const s = bySsrc.get(buf.readUInt32BE(8));
    if (!s || s.closed) return;
    const opus = decrypt(s, buf);
    if (!opus?.length) return;
    const header = new werift.RtpHeader({
      payloadType: 111,
      sequenceNumber: buf.readUInt16BE(2),
      timestamp: buf.readUInt32BE(4),
      ssrc: s.ssrc,
      marker: !!(buf[1] & 0x80)
    });
    if (s.newSource) {
      s.newSource = false;
      if (s.sentAny) s.track.notifySourceChanged({ sequenceNumber: header.sequenceNumber, timestamp: header.timestamp });
    }
    s.sentAny = true;
    s.track.writeRtp(new werift.RtpPacket(header, opus));
    if (!opus.equals(OPUS_SILENCE)) {
      s.lastAudio = Date.now();
      setSpeaking(s, true);
    }
  }

  // rtpsize AEAD: the RTP header (and, with X set, the 4-byte extension preamble) is the
  // additional data; then ciphertext, 16-byte tag, and a 4-byte nonce suffix (the rest of the
  // nonce is zeros).
  function decrypt(s, buf) {
    const cc = buf[0] & 0x0f;
    const ext = !!(buf[0] & 0x10);
    const head = 12 + cc * 4 + (ext ? 4 : 0);
    const end = buf.length - 4;
    if (end - 16 <= head) return null;
    try {
      const counter = buf.subarray(end, end + 4);
      let d;
      if (s.mode === MODES[1]) {
        // XChaCha20-Poly1305 = ChaCha20-Poly1305 with a key derived by HChaCha20 from the first
        // 16 bytes of the 24-byte nonce; the last 8 (zeros here) follow 4 zero bytes.
        const n16 = Buffer.alloc(16);
        counter.copy(n16, 0);
        d = createDecipheriv('chacha20-poly1305', hchacha20(s.secret, n16), Buffer.alloc(12), { authTagLength: 16 });
      } else {
        const nonce = Buffer.alloc(12);
        counter.copy(nonce, 0);
        d = createDecipheriv('aes-256-gcm', s.secret, nonce);
      }
      d.setAAD(buf.subarray(0, head));
      d.setAuthTag(buf.subarray(end - 16, end));
      let plain = Buffer.concat([d.update(buf.subarray(head, end - 16)), d.final()]);
      if (ext) plain = plain.subarray(buf.readUInt16BE(12 + cc * 4 + 2) * 4);
      return plain;
    } catch {
      return null;
    }
  }

  return { join, leave, closeRoom, inRoom };
}
