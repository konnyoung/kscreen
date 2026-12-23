// Queue per room and the essential commands. A kScreen room plays like a Discord guild: the bot
// asks kScreen for voice credentials (token, endpoint, session) and hands them to the Lavalink
// node in the player PATCH, exactly as it would hand over Discord's VOICE_SERVER_UPDATE.
//
// The now-playing message copies the original Kennyy's (player.py NowPlayingLayoutView): a
// Components V2 container with the heading, the generated card (card.js), volume, queue, status
// and requester, a progress bar edited every 5 s, and the button rows.
import { CARD_SIZE, nowPlayingCard } from './card.js';

const ACCENT = '#F53F5F';
const RED = '#ed4245';
const MAX_QUEUE = 500;
const URL_RE = /^https?:\/\//i;
const BAR_WIDTH = 24;
const PROGRESS_MS = 5000;
const VOLUME_STEP = 10;

// The original's theme icons (services/embed_theme.py): Discord custom emojis, drawn by kScreen.
const ICON = {
  title: '<:nowplaying:1490584318697934918>',
  volume: '<:volume:1490584294475960391>',
  queue: '<:queue:1490584267690999959>',
  status: '<:status:1490584244303691897>',
  requester: '<:request:1490584200594853888>',
  queueEnded: '<:teto:1483864178610540675>'
};
const BUTTON = {
  volDown: '<:volumedown:1490585037689847909>',
  volUp: '<:volumeup:1490585020367372398>',
  play: '<:play:1490584991736795244>',
  pause: '<:pause:1490584972741050450>',
  skip: '<:skip:1490586513065640037>',
  stop: '<:stop:1490584951954079754>',
  shuffle: '<:shuffle:1490584933876629616>',
  loop: '<:loop:1490584916864532562>',
  queue: '<:queue:1490584899722416209>'
};

export function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
export const duration = (ms) => (Number.isFinite(ms) && ms > 0 ? clock(ms / 1000) : 'ao vivo');

export function progressBar(elapsedMs, totalMs) {
  if (!totalMs) return `\`0:00\` ${'░'.repeat(BAR_WIDTH)} \`—:——\``;
  const ratio = Math.min(1, Math.max(0, elapsedMs / totalMs));
  const filled = Math.round(ratio * BAR_WIDTH);
  return `\`${clock(elapsedMs / 1000)}\` ${'█'.repeat(filled)}${'░'.repeat(BAR_WIDTH - filled)} \`${clock(totalMs / 1000)}\``;
}

const escapeMd = (t) => String(t || '').replace(/([*_`~|\\[\]<>#])/g, '\\$1');
const trackLine = (t) => `**${escapeMd(t.info.title)}** · ${escapeMd(t.info.author)} \`${t.info.isStream ? 'ao vivo' : duration(t.info.length)}\``;

export function createMusic({ kscreen, pool, defaultSearch = 'spsearch' }) {
  const players = new Map(); // roomId -> state
  const byGuild = new Map(); // guildId -> state

  const say = (roomId, message) => kscreen.send(roomId, message).catch((err) => {
    console.warn(`[Bot] Não consegui escrever na sala ${roomId}: ${err.message}`);
    return null;
  });
  const reply = (ev, message) => say(ev.roomId, { ...message, replyTo: ev.messageId });
  const ok = (text) => ({ embeds: [{ color: ACCENT, description: text }] });
  const fail = (text) => ({ embeds: [{ color: RED, description: text }] });

  function stateOf(roomId) {
    let st = players.get(roomId);
    if (!st) {
      st = {
        roomId, guildId: null, voice: null, queue: [], current: null, volume: 100, paused: false,
        loop: false, queueLoop: false, position: 0, positionAt: 0,
        np: null, // { id, card } of the now-playing message
        progress: null,
        node: null, // Lavalink node playing this room
        orphan: false // its node went down and no other was up: waits for one
      };
      players.set(roomId, st);
    }
    return st;
  }

  const voiceOf = (v) => ({ token: v.token, endpoint: v.endpoint, sessionId: v.sessionId, channelId: v.channelId });
  const ourPlayers = () => {
    const map = new Map();
    for (const st of players.values()) if (st.node) map.set(st.node, (map.get(st.node) || 0) + 1);
    return map;
  };

  async function ensureVoice(st) {
    if (st.voice && st.node) return;
    const node = pool.pick({ ours: ourPlayers() });
    if (!node) throw new Error(`nenhum node de áudio disponível (${pool.describe()})`);
    const v = st.voice || await kscreen.joinVoice(st.roomId);
    st.voice = v;
    st.guildId = v.guildId;
    byGuild.set(v.guildId, st);
    st.node = node;
    await node.updatePlayer(v.guildId, { voice: voiceOf(v), volume: st.volume });
  }

  // --- failover (like the original's migrate_to_node) ---
  // The room moves to another node with everything in ONE request: voice, the current track at
  // its position, volume and pause. Kennyy-Link, Lavalink and NodeLink start the track at
  // `position`. The new node takes over the kScreen voice session (same credentials); the old
  // player is destroyed if its node is still there.
  async function migrate(st, reason, { exclude = [] } = {}) {
    if (players.get(st.roomId) !== st || !st.voice || st.migrating) return false;
    const old = st.node;
    const target = pool.pick({ exclude: [old, ...exclude].filter(Boolean), ours: ourPlayers() })
      || (old?.healthy && !exclude.includes(old) ? old : null);
    if (!target) {
      if (!st.orphan) {
        st.orphan = true;
        console.warn(`[Bot] Sala ${st.roomId}: nenhum node disponível (${reason}). Esperando um voltar.`);
        say(st.roomId, fail('Os servidores de áudio caíram. Volto a tocar assim que um deles voltar.'));
      }
      return false;
    }
    st.migrating = true;
    const position = Math.floor(elapsed(st));
    try {
      st.node = target;
      await target.updatePlayer(st.guildId, {
        voice: voiceOf(st.voice),
        volume: st.volume,
        paused: st.paused,
        ...(st.current ? { track: { encoded: st.current.encoded, userData: { requester: st.current.requester } }, position } : {})
      });
      st.position = position;
      st.positionAt = Date.now();
      if (old && old !== target) old.destroyPlayer(st.guildId);
      console.log(`[Bot] Sala ${st.roomId}: ${old?.name || '?'} -> ${target.name} (${reason}) em ${clock(position / 1000)}`);
      if (st.orphan) say(st.roomId, ok(`Voltei pelo servidor de áudio **${escapeMd(target.name)}**.`));
      st.orphan = false;
      return true;
    } catch (err) {
      console.warn(`[Bot] Sala ${st.roomId}: falha ao migrar para ${target.name}: ${err.message}`);
      st.node = old;
      st.migrating = false;
      return migrate(st, reason, { exclude: [...exclude, target] });
    } finally {
      st.migrating = false;
    }
  }

  // A node died: its rooms move now. A node came (back): rooms waiting for one move to it, and
  // players it still holds for rooms that moved away are removed.
  function onNodeDown(node) {
    for (const st of players.values()) if (st.node === node) migrate(st, `node ${node.name} caiu`);
  }
  function onNodeReady(node) {
    for (const st of players.values()) {
      if (st.orphan) migrate(st, `node ${node.name} voltou`);
      else if (st.node !== node && st.guildId) node.destroyPlayer(st.guildId);
    }
  }

  const elapsed = (st) => {
    if (!st.current) return 0;
    const moving = !st.paused && st.positionAt ? Date.now() - st.positionAt : 0;
    return Math.min(st.position + moving, st.current.info.length || Infinity);
  };

  // --- now-playing message ---

  function nowPlayingMessage(st) {
    const req = st.current;
    const info = req.info;
    const status = st.paused ? 'Pausado' : 'Tocando';
    const loopLabel = st.loop ? 'Loop: Faixa' : st.queueLoop ? 'Loop: Fila' : 'Repetir: Não';
    const items = [{ type: 'text', content: `# ${ICON.title} Tocando Agora` }];
    if (st.np?.card) items.push({ type: 'image', url: `attachment:${st.np.card}`, ...CARD_SIZE });
    items.push({
      type: 'text',
      content: [
        [
          `${ICON.volume} **Volume:** ${st.volume}%`,
          `${ICON.queue} **Fila:** ${st.queue.length} faixa(s)`,
          `${ICON.status} **Status:** ${status}`,
          `${ICON.requester} **Pedido por:** ${escapeMd(req.requester || '—')}`
        ].join(' • '),
        '',
        info.isStream ? progressBar(0, 0) : progressBar(elapsed(st), info.length)
      ].join('\n')
    });
    items.push({ type: 'separator' });
    items.push({
      type: 'buttons',
      buttons: [
        { id: 'music-volume-down', emoji: BUTTON.volDown, style: 'secondary' },
        { id: 'music-volume-up', emoji: BUTTON.volUp, style: 'secondary' },
        { id: 'music-playpause', emoji: st.paused ? BUTTON.play : BUTTON.pause, style: st.paused ? 'success' : 'primary' },
        { id: 'music-skip', emoji: BUTTON.skip, style: 'primary' },
        { id: 'music-stop', emoji: BUTTON.stop, style: 'danger' }
      ]
    });
    items.push({
      type: 'buttons',
      buttons: [
        { id: 'music-shuffle', emoji: BUTTON.shuffle, style: 'secondary' },
        { id: 'music-loop', emoji: BUTTON.loop, label: loopLabel, style: st.loop || st.queueLoop ? 'success' : 'secondary' },
        { id: 'music-queue', emoji: BUTTON.queue, style: 'secondary' },
        ...(info.uri ? [{ style: 'link', url: info.uri, label: 'Abrir' }] : [])
      ]
    });
    return { embeds: [{ type: 'container', color: ACCENT, items }] };
  }

  async function clearNowPlaying(st) {
    clearInterval(st.progress);
    st.progress = null;
    const np = st.np;
    st.np = null;
    if (np?.id) await kscreen.deleteMessage(st.roomId, np.id).catch(() => {});
  }

  async function sendNowPlaying(st) {
    await clearNowPlaying(st);
    const track = st.current;
    if (!track) return;
    let card = null;
    try {
      const image = await nowPlayingCard({
        title: track.info.title,
        artist: track.info.author,
        coverUrl: track.info.artworkUrl,
        sourceName: track.info.sourceName,
        uri: track.info.uri
      });
      card = (await kscreen.upload(st.roomId, image, 'nowplaying.webp')).id;
    } catch (err) {
      console.warn(`[Bot] Card de tocando agora falhou: ${err.message}`);
    }
    if (st.current !== track) return;
    st.np = { id: null, card, track };
    const msg = await say(st.roomId, nowPlayingMessage(st));
    if (!msg || st.current !== track || !st.np) return;
    st.np.id = msg.id;
    // Progress bar. While paused nothing moves: no edits.
    st.progress = setInterval(() => {
      if (!st.paused) refreshNowPlaying(st);
    }, PROGRESS_MS);
    st.progress.unref?.();
  }

  function refreshNowPlaying(st) {
    if (!st.np?.id || !st.current) return;
    kscreen.edit(st.roomId, st.np.id, nowPlayingMessage(st)).catch(() => {});
  }

  // --- playback ---

  async function playNext(st, { skipping = false } = {}) {
    const finished = st.current;
    if (finished && !skipping) {
      if (st.loop) st.queue.unshift(finished);
      else if (st.queueLoop) st.queue.push(finished);
    } else if (finished && skipping && st.queueLoop) {
      st.queue.push(finished);
    }
    const next = st.queue.shift();
    if (!next) {
      st.current = null;
      await clearNowPlaying(st);
      if (st.guildId) await st.node?.updatePlayer(st.guildId, { track: { encoded: null } }).catch(() => {});
      return false;
    }
    st.current = next;
    st.paused = false;
    st.position = 0;
    st.positionAt = Date.now();
    st.failovers = 0;
    st.fresh = true;
    try {
      await st.node.updatePlayer(st.guildId, { track: { encoded: next.encoded, userData: { requester: next.requester } }, paused: false });
    } catch (err) {
      // The node failed right now: the same track goes to another one.
      if (!(await migrate(st, `falha ao tocar: ${err.message}`))) throw err;
    }
    return true;
  }

  // The room's voice is gone (bot left, kicked, room empty or moved to the SFU, node dropped).
  function cleanup(st, reason) {
    if (players.get(st.roomId) !== st) return;
    players.delete(st.roomId);
    clearNowPlaying(st);
    if (st.guildId) {
      byGuild.delete(st.guildId);
      st.node?.destroyPlayer(st.guildId);
    }
    const why = {
      sfu: 'A sala foi para o servidor de mídia (SFU), onde ainda não consigo tocar. Saí da chamada.',
      node: 'Perdi a conexão de áudio com a sala. Use /play para eu voltar.'
    }[reason];
    if (why) say(st.roomId, fail(why));
  }

  async function search(query) {
    const identifier = URL_RE.test(query) || /^[a-z]+search:/i.test(query) ? query : `${defaultSearch}:${query}`;
    const res = await pool.loadTracks(identifier);
    switch (res?.loadType) {
      case 'track': return { tracks: [res.data] };
      case 'search': return { tracks: res.data.slice(0, 1) };
      case 'playlist': return { tracks: res.data.tracks, playlist: res.data.info?.name };
      case 'error': throw new Error(res.data?.message || 'Falha ao carregar');
      default: return { tracks: [] };
    }
  }

  const needsPlayer = (ev) => {
    const st = players.get(ev.roomId);
    if (!st?.voice || !st.current) {
      reply(ev, fail('Não estou tocando nada nesta sala.'));
      return null;
    }
    return st;
  };

  // Actions shared by commands and buttons. Each returns the text to answer with.
  const actions = {
    async skip(st) {
      const was = st.current;
      const more = await playNext(st, { skipping: true });
      return `Pulei ${trackLine(was)}${more ? '' : '. A fila acabou.'}`;
    },
    async stop(st) {
      st.queue = [];
      st.loop = false;
      st.queueLoop = false;
      st.current = null;
      await playNext(st);
      return 'Parei e limpei a fila.';
    },
    async pause(st, on) {
      if (on) st.position = elapsed(st);
      st.paused = on;
      st.positionAt = Date.now();
      await st.node.updatePlayer(st.guildId, { paused: on });
      refreshNowPlaying(st);
      return on ? 'Pausado. Use /resume para continuar.' : 'Continuando.';
    },
    async volume(st, v) {
      st.volume = Math.max(0, Math.min(150, v));
      await st.node.updatePlayer(st.guildId, { volume: st.volume });
      refreshNowPlaying(st);
      return `Volume em **${st.volume}%**.`;
    },
    shuffle(st) {
      if (st.queue.length < 2) return 'É necessário pelo menos 2 faixas na fila para embaralhar.';
      for (let i = st.queue.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [st.queue[i], st.queue[j]] = [st.queue[j], st.queue[i]];
      }
      refreshNowPlaying(st);
      return `Fila embaralhada (${st.queue.length} faixas).`;
    },
    loop(st) {
      // Off -> track -> queue -> off, like the original's button.
      if (!st.loop && !st.queueLoop) st.loop = true;
      else if (st.loop) { st.loop = false; st.queueLoop = true; }
      else st.queueLoop = false;
      refreshNowPlaying(st);
      return st.loop ? 'Repetindo a faixa.' : st.queueLoop ? 'Repetindo a fila.' : 'Repetição desligada.';
    },
    queue(st) {
      const next = st.queue.slice(0, 10).map((t, i) => `\`${i + 1}.\` ${trackLine(t)}`).join('\n');
      const total = st.queue.reduce((n, t) => n + (t.info.isStream ? 0 : t.info.length), 0);
      return {
        embeds: [{
          color: ACCENT,
          title: 'Fila',
          description: `**Tocando:** ${trackLine(st.current)}\n\n${next || 'Nada depois desta.'}`,
          footer: st.queue.length ? `${st.queue.length} na fila · ${duration(total)}${st.queue.length > 10 ? ' · mostrando 10' : ''}` : undefined
        }]
      };
    }
  };

  const commands = [
    {
      name: 'play', aliases: ['p', 'tocar'], usage: '<música ou link>', description: 'Toca uma música ou põe na fila',
      async run(ev) {
        if (!ev.args) return reply(ev, fail('Diga o que tocar: `/play nome da música` ou um link.'));
        let found;
        try {
          found = await search(ev.args);
        } catch (err) {
          return reply(ev, fail(`Não consegui buscar: ${err.message}`));
        }
        if (!found.tracks.length) return reply(ev, fail(`Nada encontrado para **${escapeMd(ev.args)}**.`));
        const st = stateOf(ev.roomId);
        try {
          await ensureVoice(st);
        } catch (err) {
          players.delete(ev.roomId);
          return reply(ev, fail(err.code === 'SFU' ? 'Esta sala está no servidor de mídia (SFU). Por enquanto eu só toco em salas P2P.' : `Não consegui entrar na chamada: ${err.message}`));
        }
        const items = found.tracks.slice(0, MAX_QUEUE - st.queue.length).map(t => ({ ...t, requester: ev.author.name }));
        st.queue.push(...items);
        const idle = !st.current;
        if (idle) await playNext(st);
        else refreshNowPlaying(st);
        if (found.playlist) return reply(ev, ok(`Adicionei **${items.length}** músicas de **${escapeMd(found.playlist)}** à fila.`));
        if (!idle) return reply(ev, ok(`Na fila (#${st.queue.length}): ${trackLine(items[0])}`));
      }
    },
    { name: 'skip', aliases: ['s', 'pular'], description: 'Pula a música atual', async run(ev) { const st = needsPlayer(ev); if (st) reply(ev, ok(await actions.skip(st))); } },
    { name: 'stop', aliases: ['parar'], description: 'Para a música e limpa a fila', async run(ev) { const st = needsPlayer(ev); if (st) reply(ev, ok(await actions.stop(st))); } },
    { name: 'pause', aliases: ['pausar'], description: 'Pausa a música', async run(ev) { const st = needsPlayer(ev); if (st) reply(ev, ok(await actions.pause(st, true))); } },
    { name: 'resume', aliases: ['continuar', 'despausar'], description: 'Continua a música pausada', async run(ev) { const st = needsPlayer(ev); if (st) reply(ev, ok(await actions.pause(st, false))); } },
    {
      name: 'queue', aliases: ['q', 'fila'], description: 'Mostra a fila',
      async run(ev) {
        const st = players.get(ev.roomId);
        if (!st?.current) return reply(ev, ok('A fila está vazia. Use /play para começar.'));
        reply(ev, actions.queue(st));
      }
    },
    {
      name: 'nowplaying', aliases: ['np', 'tocando'], description: 'Mostra a música atual',
      async run(ev) { const st = needsPlayer(ev); if (st) await sendNowPlaying(st); }
    },
    {
      name: 'volume', aliases: ['vol'], usage: '<0-150>', description: 'Muda o volume do bot',
      async run(ev) {
        const st = needsPlayer(ev);
        if (!st) return;
        const v = Number.parseInt(ev.args, 10);
        if (!Number.isInteger(v) || v < 0 || v > 150) return reply(ev, ok(`Volume atual: **${st.volume}%**. Use \`/volume 0-150\`.`));
        reply(ev, ok(await actions.volume(st, v)));
      }
    },
    { name: 'shuffle', aliases: ['embaralhar'], description: 'Embaralha a fila', async run(ev) { const st = needsPlayer(ev); if (st) reply(ev, ok(actions.shuffle(st))); } },
    { name: 'loop', aliases: ['repetir'], description: 'Repete a faixa, a fila ou desliga', async run(ev) { const st = needsPlayer(ev); if (st) reply(ev, ok(actions.loop(st))); } },
    {
      name: 'leave', aliases: ['sair', 'dc'], description: 'Tira o bot da chamada',
      async run(ev) {
        const st = players.get(ev.roomId);
        if (!st?.voice) return reply(ev, fail('Não estou na chamada.'));
        cleanup(st, 'left');
        await kscreen.leaveVoice(ev.roomId).catch(() => {});
        reply(ev, ok('Saí da chamada. Até mais!'));
      }
    },
    {
      name: 'help', aliases: ['ajuda', 'comandos'], description: 'Lista os comandos',
      async run(ev) {
        reply(ev, {
          embeds: [{
            color: ACCENT,
            title: 'Comandos',
            description: commands.map(c => `\`/${c.name}${c.usage ? ` ${c.usage}` : ''}\` ${c.description}`).join('\n')
          }]
        });
      }
    }
  ];

  async function onCommand(ev) {
    const cmd = commands.find(c => c.name === ev.name);
    if (!cmd) return;
    try {
      await cmd.run(ev);
    } catch (err) {
      console.error(`[Bot] /${ev.name} falhou:`, err);
      reply(ev, fail(`Deu erro: ${err.message}`));
    }
  }

  // Buttons of the now-playing message. Changes show on the message itself; only the queue and
  // the actions that end the track answer in the chat.
  async function onButton(ev) {
    const st = players.get(ev.roomId);
    if (!st?.current || st.np?.id !== ev.messageId) return;
    try {
      switch (ev.customId) {
        case 'music-volume-down': await actions.volume(st, st.volume - VOLUME_STEP); break;
        case 'music-volume-up': await actions.volume(st, st.volume + VOLUME_STEP); break;
        case 'music-playpause': await actions.pause(st, !st.paused); break;
        case 'music-skip': say(st.roomId, ok(`${await actions.skip(st)} (por ${escapeMd(ev.author.name)})`)); break;
        case 'music-stop': say(st.roomId, ok(`${await actions.stop(st)} (por ${escapeMd(ev.author.name)})`)); break;
        case 'music-shuffle': {
          const text = actions.shuffle(st);
          if (st.queue.length < 2) say(st.roomId, fail(text));
          break;
        }
        case 'music-loop': actions.loop(st); break;
        case 'music-queue': say(st.roomId, actions.queue(st)); break;
        default: break;
      }
    } catch (err) {
      console.warn(`[Bot] Botão ${ev.customId} falhou: ${err.message}`);
    }
  }

  // Lavalink events for our players. Events from a node the room already left are ignored.
  function onNodeEvent(msg, node) {
    const st = byGuild.get(String(msg.guildId));
    if (!st || (node && st.node !== node)) return;
    if (msg.type === 'TrackStartEvent') {
      // After a failover the same track starts again at its position: no new message.
      if (!st.fresh) return;
      st.fresh = false;
      st.position = 0;
      st.positionAt = Date.now();
      if (st.current) sendNowPlaying(st);
    } else if (msg.type === 'TrackEndEvent') {
      // replaced/stopped: we did it (skip, stop). finished/loadFailed: next one.
      if (msg.reason === 'finished' || msg.reason === 'loadFailed') {
        playNext(st).then((more) => {
          if (!more && players.get(st.roomId) === st) {
            say(st.roomId, { embeds: [{ color: ACCENT, title: 'Fila concluída.', description: `${ICON.queueEnded} Use /play para tocar mais.` }] });
          }
        }).catch(err => console.warn(`[Bot] Próxima música falhou: ${err.message}`));
      }
    } else if (msg.type === 'TrackExceptionEvent' || msg.type === 'TrackStuckEvent') {
      // The track failed on this node: try it on the others before giving up (the original's
      // node-exception-failover). The loadFailed end that follows comes from the old node.
      const others = pool.ordered({ exclude: [node] }).length;
      if (st.current && (st.failovers || 0) < Math.min(others, 2)) {
        st.failovers = (st.failovers || 0) + 1;
        migrate(st, `${msg.type === 'TrackStuckEvent' ? 'faixa travou' : 'erro na faixa'} no node ${node?.name}`, { exclude: [node] });
        return;
      }
      say(st.roomId, fail(`Não consegui tocar **${escapeMd(st.current?.info.title || 'a música')}**: ${msg.exception?.message || 'a faixa travou'}`));
    } else if (msg.type === 'WebSocketClosedEvent') {
      // 4014: kScreen closed the voice on purpose (voice_closed tells why). 4006: another node
      // took the session (our own failover). 4004: the credentials are gone. Anything else is
      // the node's voice connection dropping: reconnect, on another node if there is one.
      if (msg.code === 4014 || msg.code === 4006) return;
      if (msg.code === 4004) return cleanup(st, 'node');
      const now = Date.now();
      st.voiceDrops = (st.voiceDrops || []).filter(t => now - t < 60000).concat(now);
      if (st.voiceDrops.length > 3) return cleanup(st, 'node');
      migrate(st, `voz caiu no node ${node?.name} (${msg.code})`);
    }
  }

  function onPlayerUpdate(guildId, state, node) {
    const st = byGuild.get(String(guildId));
    if (!st || !state || (node && st.node !== node)) return;
    st.position = state.position || 0;
    st.positionAt = state.time || Date.now();
  }

  // kScreen closed the bot's voice in a room.
  function onVoiceClosed(ev) {
    const st = players.get(ev.roomId);
    if (st) cleanup(st, ev.reason);
  }

  // kScreen restarted: every voice session there is gone (and its voice_closed with it).
  function onServerRestart() {
    for (const st of [...players.values()]) cleanup(st, 'restart');
  }

  return {
    onServerRestart,
    onNodeDown,
    onNodeReady,
    commands: commands.map(({ name, aliases, usage, description }) => ({ name, aliases, usage, description })),
    onCommand,
    onButton,
    onNodeEvent,
    onPlayerUpdate,
    onVoiceClosed
  };
}
