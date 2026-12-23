// What the desktop app shows on the person's Discord profile (Rich Presence). The app only talks
// to Discord (desktop/src/discord-rpc.js); the choices (Settings > Discord) and the text are here.
// On by default; the person can turn it off there. What identifies the room (its code, the join
// button) has its own switch, off by default: whoever sees the profile could enter.

const KEY = 'kscreen.discordPresence';
export const PRESENCE_DEFAULTS = Object.freeze({
  enabled: true,
  idle: true,       // also outside a room
  activity: true,   // streaming / watching / in a call
  quality: true,    // resolution and FPS of your stream
  people: true,     // how many people are in the room
  time: true,       // time in the room
  roomCode: false,
  joinButton: false,
  siteButton: true
});

export function cleanPresencePrefs(value) {
  const out = { ...PRESENCE_DEFAULTS };
  for (const key of Object.keys(out)) if (typeof value?.[key] === 'boolean') out[key] = value[key];
  return out;
}

export function loadPresencePrefs() {
  try { return cleanPresencePrefs(JSON.parse(localStorage.getItem(KEY) || '{}')); } catch { return { ...PRESENCE_DEFAULTS }; }
}

export function savePresencePrefs(prefs) {
  try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* storage blocked */ }
}

// Discord loads images and opens links from outside: a local test server has none to offer.
function publicOrigin(origin) {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && !/^(localhost|127\.|\[::1\])/.test(url.hostname) ? url.origin : null;
  } catch { return null; }
}

// state: { signedIn, room, since, live, watching, resolution, fps, people, origin }. room null = outside a
// room; resolution null = the source's own. Returns the activity for the app, or null (nothing).
export function buildPresence(prefs, state, t = (s) => s) {
  if (!prefs.enabled || !state.signedIn || (!state.room && !prefs.idle)) return null;
  const origin = publicOrigin(state.origin);
  const out = { details: t('Usando o kScreen'), buttons: [] };
  if (prefs.activity) {
    if (!state.room) out.details = t('Na tela inicial');
    else if (state.live) {
      const quality = prefs.quality ? [state.resolution, state.fps && `${state.fps} FPS`].filter(Boolean).join(' ') : '';
      out.details = [t('Transmitindo a tela'), quality].filter(Boolean).join(' · ');
    } else out.details = t(state.watching ? 'Assistindo a uma transmissão' : 'Em chamada');
  }
  if (state.room) {
    const parts = [];
    if (prefs.people) parts.push(state.people > 1 ? t('{n} pessoas na sala').replace('{n}', state.people) : t('Sozinho na sala'));
    if (prefs.roomCode) parts.push(t('Sala {code}').replace('{code}', state.room));
    if (parts.length) out.state = parts.join(' · ');
    if (prefs.time && state.since) out.start = state.since;
    if (prefs.joinButton && origin) out.buttons.push({ label: t('Entrar na sala'), url: `${origin}/?room=${encodeURIComponent(state.room)}` });
  }
  if (origin) {
    out.image = `${origin}/kscreen-icon.png`;
    if (prefs.siteButton) out.buttons.push({ label: t('Abrir o kScreen'), url: `${origin}/` });
  }
  return out;
}

// bridge: window.kscreenDesktop.discord. getState() is read on every update(), which is cheap to
// call: the app only hears about it when something changed.
export function createPresence({ bridge, getState, t, onStatus = () => {} }) {
  let prefs = loadPresencePrefs();
  let appId = null;
  let status = 'off';
  let last = '';
  let room = null;
  let since = 0;
  bridge.onStatus((next) => { status = next; onStatus(); });

  function state() {
    const now = getState();
    if (now.room !== room) { room = now.room; since = room ? Date.now() : 0; }
    return { ...now, since };
  }
  function update() {
    const activity = appId ? buildPresence(prefs, state(), t) : null;
    const key = JSON.stringify([appId, activity]);
    if (key === last) return;
    last = key;
    bridge.set(appId, activity);
  }
  return {
    update,
    get prefs() { return prefs; },
    get status() { return status; },
    get configured() { return !!appId; },
    setAppId(id) { appId = id || null; update(); },
    set(patch) {
      prefs = cleanPresencePrefs({ ...prefs, ...patch });
      savePresencePrefs(prefs);
      update();
    },
    reset() { this.set(PRESENCE_DEFAULTS); },
    // The card in the settings: as it would show now, even while turned off or outside a room.
    preview: () => buildPresence({ ...prefs, enabled: true, idle: true }, state(), t)
  };
}
