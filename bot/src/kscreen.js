// kScreen bot API (server/bots.js): events, chat messages and voice. Every request carries the
// bot token; nothing here knows about Discord.
export class KScreen {
  constructor({ url, token }) {
    this.url = url.replace(/\/+$/, '');
    this.token = token;
    this.seq = 0;
    this.stopped = false;
  }

  async api(method, path, body) {
    const res = await fetch(`${this.url}/api/bot/${path}`, {
      method,
      headers: { Authorization: `Bot ${this.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(path.startsWith('events') ? 40000 : 15000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `kScreen respondeu ${res.status}`);
      err.status = res.status;
      err.code = data.code;
      throw err;
    }
    return data;
  }

  me() { return this.api('GET', 'me'); }
  setCommands(commands) { return this.api('PUT', 'commands', { commands }); }
  send(roomId, message) { return this.api('POST', 'messages', { roomId, ...message }).then(d => d.message); }
  edit(roomId, id, message) { return this.api('POST', 'messages/edit', { roomId, id, ...message }).then(d => d.message); }
  deleteMessage(roomId, id) { return this.api('POST', 'messages/delete', { roomId, id }); }

  // Image for an embed; use it as `attachment:<id>`.
  async upload(roomId, buf, name = 'imagem.webp') {
    const qs = new URLSearchParams({ roomId, name });
    const res = await fetch(`${this.url}/api/bot/upload?${qs}`, {
      method: 'POST',
      headers: { Authorization: `Bot ${this.token}`, 'Content-Type': 'application/octet-stream' },
      body: buf,
      signal: AbortSignal.timeout(20000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `kScreen respondeu ${res.status}`);
    return data;
  }

  joinVoice(roomId) { return this.api('POST', 'voice/join', { roomId }); }
  leaveVoice(roomId) { return this.api('POST', 'voice/leave', { roomId }); }

  // Long-poll loop. `onEvent` gets each event once, in order.
  async listen(onEvent) {
    let wait = 1000;
    while (!this.stopped) {
      try {
        const { events, seq, epoch, commands } = await this.api('GET', `events?since=${this.seq}`);
        // The server restarted: its command list is empty until we send ours again.
        if (epoch !== this.epoch || !commands) {
          this.epoch = epoch;
          await this.onRestart?.();
        }
        if (seq < this.seq) this.seq = 0;
        for (const e of events) {
          this.seq = Math.max(this.seq, e.seq);
          try {
            await onEvent(e);
          } catch (err) {
            console.error('[kScreen] Erro ao tratar evento:', err);
          }
        }
        wait = 1000;
      } catch (err) {
        if (err.status === 401) throw new Error('Token do kScreen recusado (KSCREEN_BOT_TOKEN).');
        console.warn(`[kScreen] Sem conexão (${err.message}). Tentando de novo em ${wait / 1000}s.`);
        await new Promise(r => setTimeout(r, wait));
        wait = Math.min(wait * 2, 30000);
      }
    }
  }
}
