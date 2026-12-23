// Lavalink v4 client (REST + WebSocket) and a pool of nodes with failover, like the original
// Kennyy's (lavalink_playback.py): works with Kennyy-Link, Lavalink and NodeLink.
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

// A REST call that takes longer than this counts as a failure of the node.
const REQUEST_TIMEOUT_MS = Number(process.env.LAVALINK_REQUEST_TIMEOUT || 10) * 1000;
// How long a node keeps our players after the WebSocket drops (Lavalink session resume).
const RESUME_TIMEOUT_S = Number(process.env.LAVALINK_RESUME_TIMEOUT || 60);

export class Lavalink extends EventEmitter {
  constructor({ name = 'node', url, password, userId, weight = 100, emergency = false, clientName = 'kscreen-kennyy/0.2' }) {
    super();
    this.name = name;
    this.url = url.replace(/\/+$/, '');
    this.password = password;
    this.userId = userId;
    this.weight = Math.max(1, weight);
    this.emergency = emergency;
    this.clientName = clientName;
    this.sessionId = null;
    this.connected = false;
    this.errors = 0; // consecutive failures (REST, WebSocket)
    this.stats = { players: 0, playingPlayers: 0 };
    this.latencyMs = null;
    this.lastError = null;
    this.ws = null;
    this.closed = false;
    this.retryMs = 1000;
  }

  // Usable for new players and requests.
  get healthy() {
    return this.connected && !!this.sessionId && this.errors < 3;
  }

  connect() {
    if (this.closed) return;
    const wsUrl = `${this.url.replace(/^http/, 'ws')}/v4/websocket`;
    const ws = new WebSocket(wsUrl, {
      headers: {
        Authorization: this.password,
        'User-Id': this.userId,
        'Client-Name': this.clientName,
        ...(this.sessionId ? { 'Session-Id': this.sessionId } : {})
      },
      handshakeTimeout: REQUEST_TIMEOUT_MS
    });
    this.ws = ws;
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.op === 'ready') {
        const resumed = !!msg.resumed && msg.sessionId === this.sessionId;
        this.sessionId = msg.sessionId;
        this.connected = true;
        this.errors = 0;
        this.retryMs = 1000;
        this.lastError = null;
        this.rest('PATCH', `/v4/sessions/${this.sessionId}`, { resuming: true, timeout: RESUME_TIMEOUT_S }).catch(() => {});
        console.log(`[Lavalink] ${this.name}: conectado (sessão ${this.sessionId}${resumed ? ', retomada' : ''})`);
        this.emit('ready', resumed);
      } else if (msg.op === 'stats') {
        this.stats = { players: msg.players || 0, playingPlayers: msg.playingPlayers || 0 };
      } else if (msg.op === 'playerUpdate') {
        this.emit('playerUpdate', msg.guildId, msg.state);
      } else if (msg.op === 'event') {
        this.emit('event', msg);
      }
    });
    ws.on('close', () => {
      if (this.ws !== ws) return;
      const was = this.connected;
      this.connected = false;
      if (this.closed) return;
      if (was) {
        console.warn(`[Lavalink] ${this.name}: conexão caiu.`);
        this.emit('down');
      }
      setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 30000);
    });
    ws.on('error', (err) => {
      this.lastError = err.message;
    });
  }

  async rest(method, path, body) {
    if (!this.sessionId && path.startsWith('/v4/sessions')) throw new Error(`node ${this.name} sem sessão`);
    const started = Date.now();
    try {
      const res = await fetch(`${this.url}${path}`, {
        method,
        headers: { Authorization: this.password, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      this.latencyMs = Date.now() - started;
      if (res.status === 204) { this.errors = 0; return null; }
      const data = await res.json().catch(() => null);
      // 4xx is about the request (a bad track, a bad filter), not about the node.
      if (res.status >= 500) throw new Error(data?.message || `Lavalink ${this.name} respondeu ${res.status}`);
      this.errors = 0;
      if (!res.ok) throw Object.assign(new Error(data?.message || `Lavalink ${this.name} respondeu ${res.status}`), { client: true });
      return data;
    } catch (err) {
      if (!err.client) {
        this.errors++;
        this.lastError = err.message;
      }
      throw err;
    }
  }

  loadTracks(identifier) {
    return this.rest('GET', `/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`);
  }

  updatePlayer(guildId, body, { noReplace = false } = {}) {
    if (!this.connected) return Promise.reject(new Error(`node ${this.name} fora do ar`));
    return this.rest('PATCH', `/v4/sessions/${this.sessionId}/players/${guildId}?noReplace=${noReplace}`, body);
  }

  destroyPlayer(guildId) {
    if (!this.sessionId) return Promise.resolve(null);
    return this.rest('DELETE', `/v4/sessions/${this.sessionId}/players/${guildId}`).catch(() => null);
  }

  close() {
    this.closed = true;
    this.ws?.close();
  }
}

// "nome|url|senha|peso|ssl|localidade;..." (the original's PLAYBACK_LAVALINK_NODES). The url may
// carry the scheme; without one, ssl=true means https. Locality is accepted and ignored.
// LAVALINK_EMERGENCY_NODES lists nodes used only when no other is up.
export function parseNodes(env) {
  const emergency = new Set(String(env.LAVALINK_EMERGENCY_NODES || '').split(',').map(s => s.trim()).filter(Boolean));
  const raw = String(env.PLAYBACK_LAVALINK_NODES || env.LAVALINK_NODES || '').trim();
  const list = [];
  if (raw) {
    for (const item of raw.split(';').map(s => s.trim()).filter(Boolean)) {
      const [name, url, password, weight, ssl] = item.split('|').map(s => s.trim());
      if (!name || !url || !password) throw new Error('PLAYBACK_LAVALINK_NODES usa nome|url|senha|peso|ssl|localidade, separados por ";".');
      if (list.some(n => n.name === name)) throw new Error(`Nome de node repetido: ${name}`);
      const secure = /^(true|1|sim|yes|on)$/i.test(ssl || '');
      const full = /^https?:\/\//i.test(url) ? url : `${secure ? 'https' : 'http'}://${url}`;
      list.push({ name, url: full, password, weight: Math.max(1, Number.parseInt(weight, 10) || 100), emergency: emergency.has(name) });
    }
  } else if (env.LAVALINK_URL && env.LAVALINK_PASSWORD) {
    list.push({ name: 'principal', url: env.LAVALINK_URL, password: env.LAVALINK_PASSWORD, weight: 100, emergency: false });
  }
  if (!list.length) throw new Error('Configure PLAYBACK_LAVALINK_NODES (ou LAVALINK_URL e LAVALINK_PASSWORD) no bot/.env.');
  return list;
}

// Every node connected at once. New players go to the least busy healthy node (weighted, with
// a penalty for recent errors); emergency nodes only when no other is up. Events carry the node.
export class NodePool extends EventEmitter {
  constructor(list, { userId }) {
    super();
    this.nodes = list.map(n => new Lavalink({ ...n, userId }));
    for (const node of this.nodes) {
      node.on('ready', (resumed) => this.emit('nodeReady', node, resumed));
      node.on('down', () => this.emit('nodeDown', node));
      node.on('event', (msg) => this.emit('event', msg, node));
      node.on('playerUpdate', (guildId, state) => this.emit('playerUpdate', guildId, state, node));
    }
  }

  // Resolves when one node is up (the others keep trying in the background), or after `waitMs`.
  connect(waitMs = 15000) {
    for (const node of this.nodes) node.connect();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.off('nodeReady', done); resolve(); };
      const timer = setTimeout(done, waitMs);
      this.on('nodeReady', done);
    });
  }

  rank(node, ours) {
    return [
      node.errors * 100 + (Math.max(node.stats.playingPlayers, ours.get(node) || 0) + 1) / node.weight,
      node.stats.players / node.weight,
      node.latencyMs ?? 999999,
      -node.weight,
      node.name
    ];
  }

  // Healthy nodes, best first: primaries, then emergency ones. `ours`: our players per node.
  ordered({ exclude = [], ours = new Map() } = {}) {
    const cmp = (a, b) => {
      const [x, y] = [this.rank(a, ours), this.rank(b, ours)];
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
      return 0;
    };
    const ok = this.nodes.filter(n => n.healthy && !exclude.includes(n));
    return [...ok.filter(n => !n.emergency).sort(cmp), ...ok.filter(n => n.emergency).sort(cmp)];
  }

  pick(options) {
    return this.ordered(options)[0] || null;
  }

  // Search on the best node; on failure, the next one.
  async loadTracks(identifier) {
    let last = null;
    for (const node of this.ordered()) {
      try {
        const res = await node.loadTracks(identifier);
        if (res?.loadType !== 'error' || !this.ordered({ exclude: [node] }).length) return res;
        last = new Error(res.data?.message || 'erro ao carregar');
      } catch (err) {
        last = err;
      }
    }
    throw last || new Error(`Nenhum node disponível. ${this.describe()}`);
  }

  describe() {
    return this.nodes.map(n => `${n.name}: ${n.healthy ? 'ok' : n.lastError || 'fora do ar'}`).join(' | ');
  }

  close() {
    for (const node of this.nodes) node.close();
  }
}
