/**
 * Kennyy ScreenShare - Full Mesh Multi-Peer WebRTC P2P Engine
 *
 * - Perfect negotiation (W3C pattern): glare between two peers resolves deterministically.
 * - Fixed sendrecv transceivers (video, screen audio, mic): starting/stopping a share
 *   is a replaceTrack(), never a renegotiation.
 * - Self-healing: ICE restart on failure, full reconnect after repeated failures,
 *   automatic re-join when the signaling server forgets us.
 */

// Noise suppression (RNNoise in an AudioWorklet): both files are only downloaded when it's on.
import noiseWorkletUrl from './noise-worklet.js?url';
import rnnoiseWasmUrl from './vendor/rnnoise/rnnoise-0.2.wasm?url';
import { NativeCapture, prepareNativeSender } from './native-capture.js';
import { AndroidCapture, isAndroidApp } from './android-capture.js';
import { tr } from './i18n.js';

let rnnoiseBytes = null;
function loadRnnoise() {
  rnnoiseBytes ??= fetch(rnnoiseWasmUrl).then((r) => {
    if (!r.ok) throw new Error(`rnnoise ${r.status}`);
    return r.arrayBuffer();
  }).catch((err) => {
    rnnoiseBytes = null; // try again next time
    throw err;
  });
  return rnnoiseBytes;
}

// Few servers on purpose: every extra STUN server slows candidate gathering.
// The IPv4 literal helps IPv6-only mobile networks (CLAT/NAT64) find a public IPv4 candidate.
// No TURN (legacy since 15/11/2026): a pair that can't connect directly moves the room to the
// media server (SFU) instead of relaying through a TURN server. See linkFailed.
export const ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:74.125.250.129:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' }
];

// "disconnected" often heals by itself (a lost consent check, a Wi-Fi hiccup): restarting ICE
// too early only adds load.
const DISCONNECT_GRACE_MS = 8000;
// After an ICE restart: if the connection did not come back by then, try the next step.
// Without this a restart that never produced a state change left the peer stuck forever.
const RESTART_WATCHDOG_MS = 15000;
// Direct routes connect in a few seconds (1–3 s is typical); past this the attempt failed. Most
// impossible pairs never get here: probeNetwork predicts them and the room starts in the SFU.
const CONNECT_TIMEOUT_MS = 10000;
// After starting to watch (or a P2P <-> SFU move), how long before a missing picture counts as a black screen.
const VIDEO_HEALTH_GRACE_MS = 10000;
// The answering side has no say in rebuilding: past this it asks the dialing side to (redial).
const RESPONDER_TIMEOUT_MS = CONNECT_TIMEOUT_MS + 5000;
// A pair whose first direct try fails is "sem conexão" right away: reported to the server (which
// moves the room to the media server when it has one) and retried slowly in the background.
const UNREACHABLE_AFTER = 1;
// How long a join waits for the network probe (it starts when the page loads).
const NET_PROBE_WAIT_MS = 2500;
// The network is probed again after this long, or when it changes (Wi-Fi <-> 4G/5G).
const NET_PROBE_MAX_AGE_MS = 5 * 60 * 1000;
const UNREACHABLE_RETRY_MS = 60000;
// Our own state goes with the poll when it changes, and again now and then (server restarts).
const STATE_REFRESH_MS = 30000;
// Hidden setting "Forçar conexão via relay" (see forceRelay).
export const FORCE_RELAY_KEY = 'kscreen.forceRelay';

// What kind of network this device is on, for P2P: asks every STUN server in ICE_SERVERS for our
// public address, from the same local socket.
//  - "cone": every server saw the same public port (Chrome merges identical candidates into one).
//    Direct P2P usually works.
//  - "symmetric": different servers saw different ports (each destination gets its own mapping;
//    typical of 4G/5G CGNAT and some corporate networks). Hole punching to another NAT fails, so the
//    server sends the room to the SFU right away instead of waiting for an attempt to time out.
//  - "blocked": no public address at all (UDP/STUN blocked). Only the same LAN could work.
// v6: a public IPv6 route was seen (two IPv6 devices may connect even behind symmetric IPv4 NATs).
export async function probeNetwork({ timeoutMs = 3000, relay = false } = {}) {
  // Connection via relay forced on this device: no probe, the answer is "never direct".
  if (relay) return { nat: 'relay', v6: false };
  if (typeof RTCPeerConnection === 'undefined') return null;
  const lines = [];
  let complete = false;
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  try {
    pc.createDataChannel('probe');
    const done = new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      let settle = null;
      pc.onicecandidate = ({ candidate }) => {
        if (candidate?.candidate) {
          lines.push(candidate.candidate);
          // Gathering often never "completes" (one STUN server silent), but the servers that do
          // answer reply within a few hundred ms of each other: 1 s after the first public
          // address is enough to see whether another server got a different port.
          if (!settle && / typ srflx /.test(candidate.candidate)) settle = setTimeout(resolve, 1000);
        } else {
          complete = true;
          clearTimeout(timer);
          resolve();
        }
      };
    });
    await pc.setLocalDescription(await pc.createOffer());
    await done;
  } catch {
    return null;
  } finally {
    pc.close();
  }
  const ports = new Map(); // public IPv4 -> ports seen
  let v6 = false;
  for (const line of lines) {
    // candidate:<foundation> <component> <protocol> <priority> <address> <port> typ <type> ...
    const [, , protocol, , address = '', port, , type] = line.split(' ');
    if (String(protocol).toLowerCase() !== 'udp' || address.endsWith('.local')) continue;
    if (address.includes(':')) {
      if (!/^f[cd]|^fe80/i.test(address)) v6 = true;
      continue;
    }
    if (type !== 'srflx') continue;
    if (!ports.has(address)) ports.set(address, new Set());
    ports.get(address).add(port);
  }
  if (!ports.size) return complete || lines.length ? { nat: 'blocked', v6 } : null;
  const symmetric = [...ports.values()].some(set => set.size > 1) || ports.size > 1;
  return { nat: symmetric ? 'symmetric' : 'cone', v6 };
}

function newIceCount() {
  return { host: 0, srflx: 0, relay: 0, prflx: 0 };
}

// Counts an ICE candidate line ("candidate:... typ relay ...") by type. End-of-candidates is ignored.
function countIceCandidate(count, line) {
  const type = /\btyp (host|srflx|relay|prflx)\b/.exec(line || '')?.[1];
  if (count && type) count[type]++;
}
const MAX_ICE_RESTARTS = 3;
const POLL_INTERVAL_MS = 700;
const MAX_POLL_BACKOFF_MS = 8000;
// null = keep the source resolution
export const SHARE_RESOLUTIONS = {
  '480': { width: 854, height: 480, label: '480p' },
  '720': { width: 1280, height: 720, label: '720p' },
  '1080': { width: 1920, height: 1080, label: '1080p' },
  '1440': { width: 2560, height: 1440, label: '1440p' },
  source: { width: null, height: null, label: 'Fonte' }
};
export const SHARE_FPS = [15, 30, 60];
// Always tuned for games/video: the framerate is kept and the resolution gives way when the
// network or encoder can't keep up (a share that freezes is worse than a slightly softer one).
// Stream audio is always stereo Opus. WebRTC has no lossless codec: 510 kbps is Opus's ceiling.
export const SHARE_AUDIO_QUALITIES = {
  standard: { bitrate: 128_000, label: 'Normal', detail: '128 kbps' },
  high: { bitrate: 256_000, label: 'Alta', detail: '256 kbps' },
  max: { bitrate: 510_000, label: 'Máxima', detail: '510 kbps' }
};
export const DEFAULT_SHARE_SETTINGS = { resolution: '1080', fps: 60, audioQuality: 'max' };
const MIC_BITRATE = 64_000;

export function validShareSettings(value) {
  const v = value || {};
  return {
    resolution: SHARE_RESOLUTIONS[v.resolution] ? v.resolution : DEFAULT_SHARE_SETTINGS.resolution,
    fps: SHARE_FPS.includes(Number(v.fps)) ? Number(v.fps) : DEFAULT_SHARE_SETTINGS.fps,
    audioQuality: SHARE_AUDIO_QUALITIES[v.audioQuality] ? v.audioQuality : DEFAULT_SHARE_SETTINGS.audioQuality
  };
}

// H.264 first: it is the codec GPUs encode in hardware (AMD/NVIDIA/Intel via Media Foundation).
// VP8/VP9/AV1 usually run on the CPU (libvpx/libaom), which drops a game share to ~10 FPS when
// the game itself needs the CPU. Measured on an RX 9060 at 2580×1080: VP8 = libvpx, half
// resolution; H.264 = AMDh264Encoder, full resolution at 54+ FPS. If the other side has no
// H.264 (e.g. Firefox before its OpenH264 download), negotiation simply falls back to VP8.
function h264Rank(codec) {
  const fmtp = codec.sdpFmtpLine || '';
  const profile = (/profile-level-id=([0-9a-f]{4})/i.exec(fmtp)?.[1] || '').toLowerCase();
  const order = ['6400', '4d00', '42e0', '4200'];
  const p = order.indexOf(profile);
  return (/packetization-mode=1/.test(fmtp) ? 0 : 10) + (p < 0 ? 5 : p);
}

export function preferHardwareCodecs(transceivers) {
  let codecs;
  try {
    codecs = RTCRtpReceiver.getCapabilities?.('video')?.codecs;
  } catch { /* old browser */ }
  if (!codecs?.length) return;
  const h264 = codecs.filter(c => /^video\/h264$/i.test(c.mimeType)).sort((a, b) => h264Rank(a) - h264Rank(b));
  if (!h264.length) return;
  const ordered = [...h264, ...codecs.filter(c => !/^video\/h264$/i.test(c.mimeType))];
  for (const t of [transceivers.video, transceivers.camera]) {
    try { t?.setCodecPreferences?.(ordered); } catch { /* keep browser default */ }
  }
}

// The receiving browser only lip-syncs audio and video that come in the same stream (same msid).
// Each transceiver used to get a stream of its own, so the stream audio played as soon as it
// arrived while a 1440p video took longer to arrive and decode: out of sync. Grouped, the viewer's
// browser delays whichever is early (usually the audio, by a little more video latency). It is
// only the stream id in the SDP: viewers on older versions sync too.
export function groupScreenSenders(transceivers) {
  const { video, screenAudio } = transceivers || {};
  if (!video?.sender?.setStreams || !screenAudio?.sender?.setStreams) return;
  try {
    const stream = new MediaStream();
    video.sender.setStreams(stream);
    screenAudio.sender.setStreams(stream);
  } catch { /* old browser: unsynced, as before */ }
}

// Ceiling we advertise as receivers (b=AS): what the other side may send us. Older versions
// advertise 16 Mbps (then 30), so they keep receiving at most that.
export const MAX_RECEIVE_BITRATE = 50_000_000;

// Instant Replay's bitrate (it caps it again on its own). Unchanged on purpose: clips have a size
// budget.
export function targetBitrate(width, height, fps) {
  return Math.round(Math.min(16_000_000, Math.max(2_500_000, width * height * fps * 0.08)));
}

// Live stream ceiling. Fast games (foliage, particles) still blocked at 0.12 bits per pixel per
// frame in H.264 (15 Mbps at 1080p60): 0.2 now. Below 60 FPS each frame changes more, so 30 FPS
// counts as 40. 60 FPS: 720p ≈ 11 Mbps, 1080p ≈ 25 Mbps, 2560×1080 ≈ 33 Mbps, 1440p ≈ 44 Mbps.
// It is only a ceiling: congestion control still lowers it when the network can't carry it.
export function streamBitrate(width, height, fps) {
  return Math.round(Math.min(MAX_RECEIVE_BITRATE, Math.max(3_000_000, width * height * Math.max(fps, 40) * 0.2)));
}

// Enhances SDP for screen sharing:
// Sets initial start-bitrate at 8 Mbps (instead of Chrome's 300kbps default) and specifies
// b=AS/b=TIAS bandwidth limits. There is deliberately NO minimum bitrate: a floor stops the
// encoder from backing off when the link can't carry it, which congests the connection and
// makes the framerate stutter (worst in fast games).
// Also covers VP8 (which lacks an a=fmtp line by default in Chromium).
// Each m-section is handled on its own. It used to remember payload types for the whole SDP, so
// VP8 (96) got its parameters in the screen section but not in the camera one: the same payload
// type with two different descriptions in one BUNDLE group, which Chromium logs as a "codec
// collision" (INVALID_PARAMETER) and a stricter browser may refuse outright.
export function enhanceSdpForScreenShare(sdp, bitrateBps = 6_000_000) {
  if (!sdp || typeof sdp !== 'string') return sdp;
  const lines = sdp.split('\r\n');
  // A trailing CRLF leaves an empty last item: keep it last.
  const tail = lines[lines.length - 1] === '' ? lines.pop() : null;
  const bitrateKbps = Math.round(bitrateBps / 1000);
  const params = `x-google-start-bitrate=8000;x-google-max-bitrate=${bitrateKbps}`;
  const newLines = [];
  let inVideo = false;
  let mediaPts = new Set(); // this section's video codecs (not rtx/red/ulpfec)
  let withFmtp = new Set(); // this section's payload types that already have an a=fmtp line

  function endSection() {
    if (inVideo) {
      for (const pt of mediaPts) {
        if (!withFmtp.has(pt)) newLines.push(`a=fmtp:${pt} ${params}`);
      }
    }
    mediaPts = new Set();
    withFmtp = new Set();
  }

  for (const line of lines) {
    if (line.startsWith('m=')) {
      endSection();
      inVideo = line.startsWith('m=video');
      newLines.push(line);
      if (inVideo) {
        newLines.push(`b=AS:${bitrateKbps}`);
        newLines.push(`b=TIAS:${bitrateBps}`);
      }
      continue;
    }
    if (!inVideo) {
      newLines.push(line);
      continue;
    }
    if (line.startsWith('b=AS:') || line.startsWith('b=TIAS:')) continue;

    const rtpmap = line.match(/^a=rtpmap:(\d+)\s+([A-Za-z0-9_-]+)\//i);
    if (rtpmap && ['VP8', 'VP9', 'H264', 'AV1', 'H265'].includes(rtpmap[2].toUpperCase())) mediaPts.add(rtpmap[1]);

    const fmtp = line.match(/^a=fmtp:(\d+)\s*(.*)$/);
    if (fmtp) {
      const pt = fmtp[1];
      withFmtp.add(pt);
      if (mediaPts.has(pt) && !line.includes('x-google-start-bitrate')) {
        const rest = fmtp[2].trim();
        const sep = rest && !rest.endsWith(';') ? ';' : '';
        newLines.push(`a=fmtp:${pt} ${rest ? rest + sep : ''}${params}`);
        continue;
      }
    }
    newLines.push(line);
  }
  endSection();
  if (tail !== null) newLines.push(tail);
  return newLines.join('\r\n');
}

// Opus in every audio section: stereo both ways and room up to 510 kbps. The real bitrate of each
// sender is set with setParameters (stream audio by the chosen quality, the mic much lower).
// All audio sections get the same line because BUNDLE shares payload types between them.
const OPUS_PARAMS = { minptime: '10', useinbandfec: '1', stereo: '1', 'sprop-stereo': '1', maxaveragebitrate: '510000', maxplaybackrate: '48000', usedtx: '0' };

export function enhanceOpus(sdp) {
  if (!sdp || typeof sdp !== 'string') return sdp;
  return sdp.split(/(?=\r\nm=)/).map((section) => {
    if (!section.startsWith('\r\nm=audio')) return section;
    const pt = /\r\na=rtpmap:(\d+) opus\/48000/i.exec(section)?.[1];
    if (!pt) return section;
    const fmtp = new RegExp(`\\r\\na=fmtp:${pt} ([^\\r\\n]*)`);
    const found = fmtp.exec(section);
    const params = new Map();
    for (const part of (found?.[1] || '').split(';')) {
      const [key, value = ''] = part.split('=');
      if (key.trim()) params.set(key.trim(), value.trim());
    }
    for (const [key, value] of Object.entries(OPUS_PARAMS)) params.set(key, value);
    const line = `\r\na=fmtp:${pt} ${[...params].map(([k, v]) => `${k}=${v}`).join(';')}`;
    if (found) return section.replace(fmtp, () => line);
    return section.replace(new RegExp(`\\r\\na=rtpmap:${pt} [^\\r\\n]*`), (m) => m + line);
  }).join('');
}

export function enhanceSdp(description, bitrateBps = 6_000_000) {
  if (!description || !description.sdp) return description;
  return {
    type: description.type,
    sdp: enhanceOpus(enhanceSdpForScreenShare(description.sdp, bitrateBps))
  };
}

function randomId(prefix, length = 10) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return prefix + Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// 'desktop' (the Windows/Linux app), 'mobile' (phones and tablets) or 'browser'.
export function detectDevice() {
  if (typeof window === 'undefined') return 'browser';
  if (isAndroidApp) return 'mobile';
  if (window.kscreenDesktop?.isDesktop) return 'desktop';
  const ua = navigator.userAgent || '';
  const mobile = navigator.userAgentData?.mobile
    || /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(ua)
    || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1); // iPadOS asks for the desktop site
  return mobile ? 'mobile' : 'browser';
}

// --- Screen capture support (phones) ---

// Phones can't capture the screen from a web page: iOS has no getDisplayMedia in any browser, and
// Chrome for Android (still in 156) doesn't expose it either. Chrome for Android 72-88 exposed it
// but it always failed with NotAllowedError, which looks like the user cancelling the picker.
const ANDROID_CHROME_BROKEN_SHARE_MAX = 88;

function mobilePlatform() {
  const ua = navigator.userAgent || '';
  // iPadOS reports itself as a Mac: tell it apart by the touch screen.
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return null;
}

function androidChromeVersion() {
  const ua = navigator.userAgent || '';
  if (!/Android/i.test(ua)) return null;
  const m = ua.match(/Chrome\/(\d+)/);
  return m ? Number(m[1]) : null;
}

// The error message tells the person what they can do on their device.
export function screenShareUnsupported() {
  const platform = mobilePlatform();
  let message;
  if (platform === 'ios') {
    message = 'O iPhone e o iPad não deixam nenhum navegador compartilhar a tela (é uma limitação da Apple). Você ainda pode ligar a câmera, ou transmitir de um computador.';
  } else if (platform === 'android') {
    message = 'Os navegadores do Android não deixam sites compartilhar a tela, nem o Chrome mais novo. Você ainda pode ligar a câmera, ou transmitir de um computador.';
  } else {
    message = 'Este navegador não permite compartilhar a tela. Use o Chrome, Edge ou Firefox atualizado.';
  }
  const err = new Error(message);
  err.code = 'share-unsupported';
  return err;
}

function displayMediaFn() {
  if (navigator.mediaDevices?.getDisplayMedia) return (c) => navigator.mediaDevices.getDisplayMedia(c);
  // Legacy Edge (before Chromium) had it on navigator.
  if (navigator.getDisplayMedia) return (c) => navigator.getDisplayMedia(c);
  return null;
}

// Tries each set of options until one is accepted. Only "doesn't understand the request" errors
// move on; a cancel or a denied permission stops right away.
async function requestDisplayMedia(getDisplayMedia, attempts) {
  let lastErr;
  for (const options of attempts) {
    try {
      return await getDisplayMedia(options);
    } catch (err) {
      lastErr = err;
      if (!['TypeError', 'OverconstrainedError', 'NotSupportedError'].includes(err?.name)) break;
    }
  }
  const chrome = androidChromeVersion();
  if (lastErr?.name === 'NotAllowedError' && chrome && chrome <= ANDROID_CHROME_BROKEN_SHARE_MAX) throw screenShareUnsupported();
  if (lastErr?.name === 'NotSupportedError') throw screenShareUnsupported();
  throw lastErr;
}

export class P2PEngine {
  constructor(options = {}) {
    this.options = options;

    // peerId -> peer state (see createPeer)
    this.peers = new Map();
    // Room roster from the signaling server: peerId -> { id, name, avatarUrl }
    this.roster = new Map();
    // Candidates that arrive before their offer: `${peerId}:${connId}` -> candidates
    this.orphanedCandidates = new Map();
    // Sound of a phone's screen share, one receive-only link per phone (screenAudioSignal).
    this.screenAudioLinks = new Map();
    // Per-target promise chain so signals to one peer leave in order
    this.outbox = new Map();
    // peerId -> timestamp until which a departed peer is not dialed back
    this.departed = new Map();
    // peerId -> { count, unreachable, since }: failed attempts in a row (survives rebuilds)
    this.linkFails = new Map();
    // State reported to the server with the poll (see localState)
    this.stateSeq = Date.now();
    this.lastStateJson = '';
    this.lastStateSentAt = 0;
    this.lastFailSent = '';

    this.myPeerId = randomId('p_');
    this.myPeerName = options.peerName || 'Você';
    // One instance per device kind in a room: desktop app, browser, phone.
    this.myDevice = detectDevice();
    this.onReplaced = options.onReplaced || (() => {});
    // Kicked or banned by the room's owner or an admin (code: KICKED / BANNED).
    this.onRemoved = options.onRemoved || (() => {});
    // Our role in the room ('owner', 'admin' or null) and the room's signed roles and bans,
    // handed back when a re-join recreates the room after a server restart (server/room-mod.js).
    this.myRole = null;
    this.modToken = '';
    // Banned accounts (owner and admins only): [{ userId, name, avatarUrl, by, at }].
    this.roomBans = [];
    this.onBansChange = options.onBansChange || (() => {});
    this.myAvatarUrl = options.avatarUrl || '/avatar.png';
    this.activeRoomId = null;
    // True only once the server accepted the join (activeRoomId is set while still trying).
    this.roomJoined = false;
    this.session = null;
    this.localStream = null;
    this.micStream = null;
    this.mic = null;
    this.micDeviceId = 'default';
    this.micVolume = 100;
    // Mic processing (set from the voice menu): our noise suppressor with a strength, and the
    // browser's echo cancellation. The browser's own noise suppression is only a fallback.
    this.noiseSuppression = true;
    this.noiseStrength = 80; // 0..100
    this.echoCancellation = true;
    this.noiseFallback = false; // RNNoise could not load: use the browser's suppressor
    this.cameraDeviceId = 'default';
    this.isMicMuted = true;
    this.isDeafened = false;
    this.isSpeaking = false;
    this.speakingDetector = null;
    this.cameraStream = null;
    this.lastStatus = 'closed';
    this.shareSettings = validShareSettings(options.shareSettings);
    this.shareAudioEnabled = true;
    // Discord-style: a stream only plays for whoever clicks "Assistir transmissão".
    // Ids of the streamers I watch; each peer tells everyone its own list.
    this.watching = new Set();
    this.previewTimers = [];

    this.statsInterval = null;
    this.pingInterval = null;

    // Callbacks
    this.onStatusChange = options.onStatusChange || (() => {});
    this.onPeersUpdate = options.onPeersUpdate || (() => {});
    this.onPeerStream = options.onPeerStream || (() => {});
    this.onPeerStreamEnded = options.onPeerStreamEnded || (() => {});
    this.onLocalStream = options.onLocalStream || (() => {});
    this.onShareSettingsChange = options.onShareSettingsChange || (() => {});
    this.onCapturePaused = options.onCapturePaused || (() => {});
    this.onNativeCaptureChange = options.onNativeCaptureChange || (() => {});
    // Someone streaming natively told us this browser has no H.264 (see codec_missing).
    this.onCodecMissing = options.onCodecMissing || (() => {});
    // Settles once the page has applied its native capture default (see main.js).
    this.nativeSettingsReady = options.nativeSettingsReady || (() => null);
    this.capturePaused = false;
    this.captureHidden = false; // last signal from the app (may arrive before the share is live)
    // Desktop app: a fullscreen game is captured through its monitor; while the game isn't in
    // front (alt-tab, desktop) the video goes black so nothing else on that monitor leaks.
    window.kscreenDesktop?.share?.onPaused?.((paused) => this.setCapturePaused(paused));
    this.onScreenShareEnded = options.onScreenShareEnded || (() => {});
    this.onLog = options.onLog || (() => {});
    this.onPeerMessage = options.onPeerMessage || (() => {});
    this.onFileChannel = options.onFileChannel || (() => {});
    this.onAuthRequired = options.onAuthRequired || (() => {});
    this.onVoiceStateChange = options.onVoiceStateChange || (() => {});

    // Network probe (see probeNetwork): started now so it is ready by the time we join a room.
    this.net = null;
    this.netAt = 0;
    this.netProbe = null;
    this.lastNetSent = '';
    if (typeof window !== 'undefined') {
      this.refreshNetwork();
      // Wi-Fi <-> mobile data, VPN on/off: the NAT may be another one now.
      navigator.connection?.addEventListener?.('change', () => this.refreshNetwork(true));
      window.addEventListener('online', () => this.refreshNetwork(true));
    }

    if (typeof window !== 'undefined') {
      // The data channel "bye" reaches peers even when the beacon is dropped.
      window.addEventListener('pagehide', () => {
        this.broadcast({ type: 'bye' });
        this.sendLeaveBeacon();
      });
    }
  }

  log(message, level = 'info') {
    this.onLog({ message, level, time: Date.now() });
  }

  setStatus(status) {
    if (status === this.lastStatus) return;
    this.lastStatus = status;
    this.onStatusChange(status);
  }

  refreshStatus() {
    if (!this.activeRoomId) return this.setStatus('closed');
    const states = [...this.peers.values()].map(p => p.status);
    if (states.includes('connected')) this.setStatus('connected');
    else if (states.length) this.setStatus('connecting');
    else this.setStatus('waiting');
  }

  // --- ROOM LIFECYCLE ---

  // password: only for rooms created with one. Kept for automatic re-joins.
  // fresh: a typed code or invite link; the server answers ROOM_NOT_FOUND instead of creating it.
  async joinRoom(roomId, peerName = this.myPeerName, avatarUrl = this.myAvatarUrl, { password = '', fresh = false } = {}) {
    this.disconnect({ quiet: true });

    const cleanRoomId = String(roomId || '').trim();
    if (!cleanRoomId) throw new Error('Código de sala inválido');
    this.roomPassword = password;
    this.roomMaxPeers = 0; // learned from the join reply
    this.joinFresh = fresh; // only the first register; re-joins after a restart recreate the room

    this.myPeerName = peerName || 'Você';
    this.myAvatarUrl = avatarUrl || '/avatar.png';
    this.myPeerId = randomId('p_');
    this.activeRoomId = cleanRoomId;
    this.myRole = null;
    this.modToken = '';
    this.applyBans(null);
    const session = {};
    this.session = session;
    this.setStatus('connecting');
    this.log(`Entrando na sala ${cleanRoomId} como "${this.myPeerName}"...`);

    try {
      const bridge = globalThis.window?.kscreenDesktop?.nativeVideo;
      await this.nativeSettingsReady();
      this.nativeCaptureEnabled = bridge ? await bridge.enabled().catch(() => false) : false;
      if (this.session !== session) return cleanRoomId;
      const data = await this.register();
      if (this.session !== session) return cleanRoomId;
      this.activeRoomId = data.roomId || cleanRoomId;
      this.roomJoined = true;
      this.roomLocked = !!data.locked;
      this.log(`Conectado à sala ${this.activeRoomId}. Participantes: ${data.existingPeers.length + 1}`, 'success');
      this.syncRoster(data.existingPeers, true);
    } catch (err) {
      if (this.session === session) this.disconnect({ quiet: true });
      throw err;
    }

    this.pollLoop(session);
    this.startStatsMonitoring();
    this.refreshStatus();
    this.notifyPeersUpdate();
    return this.activeRoomId;
  }

  async createRoom(peerName = this.myPeerName, avatarUrl = this.myAvatarUrl, { password = '', maxPeers = 0, code = '' } = {}) {
    this.log(password ? 'Gerando nova sala com senha...' : 'Gerando nova sala...');
    const res = await fetch('/api/room/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...this.joinExtras(), ...(password ? { password } : {}), ...(maxPeers ? { maxPeers } : {}), ...(code ? { code } : {}) })
    });
    if (res.status === 401) {
      this.onAuthRequired();
      throw new Error('Login necessário.');
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw Object.assign(new Error(err.error || 'Servidor de sinalização indisponível.'), { status: res.status, code: err.code });
    }
    const { roomId } = await res.json();
    return this.joinRoom(roomId, peerName, avatarUrl, { password });
  }

  // Extra fields for /api/room/create and /join (capabilities): see sfu-engine.js.
  joinExtras() {
    return {};
  }

  // How many viewers share the upload of our screen (mesh: one copy per viewer).
  bitrateViewers() {
    return Math.max(1, [...this.peers.values()].filter(p => p.status === 'connected' && this.isWatchedBy(p)).length);
  }

  async register() {
    // The server decides P2P or SFU on join: give it our network type if the probe is (nearly) done.
    await Promise.race([this.refreshNetwork(), sleep(NET_PROBE_WAIT_MS)]);
    const res = await fetch('/api/room/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: this.activeRoomId,
        peerId: this.myPeerId,
        peerName: this.myPeerName,
        avatarUrl: this.myAvatarUrl,
        device: this.myDevice,
        ...(this.netString() ? { net: this.netString() } : {}),
        ...this.joinExtras(),
        ...(this.roomPassword ? { password: this.roomPassword } : {}),
        ...(this.joinFresh ? { fresh: true } : {}),
        ...(this.modToken ? { mod: this.modToken } : {}),
        // After a server restart the room is recreated by whoever re-joins first: password and
        // people limit come back with it.
        ...(this.roomMaxPeers ? { maxPeers: this.roomMaxPeers } : {})
      })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      if (res.status === 401) this.onAuthRequired();
      // code: PASSWORD_REQUIRED / PASSWORD_WRONG / TOO_MANY for protected rooms
      throw Object.assign(new Error(err.error || 'Falha ao registrar na sala.'), { status: res.status, code: err.code });
    }
    const data = await res.json();
    this.joinFresh = false;
    this.applyMod(data.role, data.mod);
    if (data.maxPeers) this.roomMaxPeers = data.maxPeers;
    // The server may have lost what we told it (restart): send everything again.
    this.lastStateJson = '';
    this.lastFailSent = '';
    this.lastNetSent = this.netString();
    return data;
  }

  refreshNetwork(force = false) {
    // One probe at a time (callers may ask again every poll while it runs).
    if (this.netProbing) return this.netProbe;
    if (!force && this.netProbe && Date.now() - this.netAt < NET_PROBE_MAX_AGE_MS) return this.netProbe;
    this.netProbing = true;
    const probe = probeNetwork({ relay: this.forceRelay() }).then((net) => {
      this.netProbing = false;
      if (this.netProbe !== probe) return this.net;
      const before = this.netString();
      // A probe that got nothing (offline for a moment) keeps the last answer.
      if (net) this.net = net;
      this.netAt = Date.now();
      if (net && this.netString() !== before) {
        const label = { cone: 'P2P direto deve funcionar', symmetric: 'NAT simétrico (comum em 4G/5G): P2P direto quase nunca funciona, salas com outras pessoas usam o servidor de mídia', blocked: 'sem UDP/STUN: P2P direto só na mesma rede', relay: 'conexão via relay (servidor de mídia)' }[net.nat];
        this.log(`Rede: ${label}${net.v6 ? ' (tem IPv6)' : ''}.`, net.nat === 'cone' ? 'info' : 'warn');
      }
      return net;
    }).catch(() => {
      this.netProbing = false;
      return null;
    });
    this.netProbe = probe;
    return probe;
  }

  // "symmetric.1" = NAT type + public IPv6, for the server's prediction (server/sfu-nodes.js).
  netString() {
    return this.net ? `${this.net.nat}.${this.net.v6 ? 1 : 0}` : '';
  }

  // What everyone should know about us even without a connection to us: it goes to the server
  // with the poll and comes back to the others in the roster (see applyServerState).
  localState() {
    const { streaming, hasAudio, native } = this.screenStatus();
    return {
      s: streaming,
      a: hasAudio,
      n: native,
      m: this.isMicMuted,
      d: this.isDeafened,
      c: !!this.cameraStream,
      w: [...this.watching].slice(0, 32),
      sa: 1 // takes a phone's screen sound on its own link (lane "sa", screenAudioSignal)
    };
  }

  // Extra query for the poll: state (when it changed or now and then) and pairs that never connect.
  pollQuery() {
    let query = '';
    const json = JSON.stringify(this.localState());
    if (json !== this.lastStateJson || Date.now() - this.lastStateSentAt > STATE_REFRESH_MS) {
      if (json !== this.lastStateJson) this.stateSeq = Math.max(this.stateSeq + 1, Date.now());
      this.lastStateJson = json;
      this.lastStateSentAt = Date.now();
      query += `&st=${encodeURIComponent(JSON.stringify({ v: this.stateSeq, ...JSON.parse(json) }))}`;
    }
    const net = this.netString();
    if (net && net !== this.lastNetSent) {
      this.lastNetSent = net;
      query += `&net=${net}`;
    }
    const fails = this.failReport().join(',');
    if (fails !== this.lastFailSent) {
      this.lastFailSent = fails;
      query += `&fail=${encodeURIComponent(fails)}`;
    }
    return query;
  }

  // Ids we can't connect to at all (both tries failed), for the server.
  failReport() {
    return [...this.linkFails].filter(([id, f]) => f.unreachable && this.roster.has(id)).map(([id]) => id).slice(0, 16);
  }

  // peers: the full roster, to redraw crowns and shields when someone else's role changes.
  applyMod(role, token, peers = null) {
    if (typeof token === 'string' && token) this.modToken = token;
    const next = role === 'owner' || role === 'admin' ? role : null;
    const roles = peers ? peers.filter(p => p.role).map(p => `${p.id}:${p.role}`).join(',') : this.rolesSeen;
    if (next === this.myRole && roles === this.rolesSeen) return;
    this.myRole = next;
    this.rolesSeen = roles;
    this.notifyPeersUpdate();
  }

  applyBans(list) {
    const next = Array.isArray(list) ? list : [];
    const key = next.map(b => `${b.userId}:${b.at}`).join(',');
    if (key === (this.bansSeen || '')) return;
    this.bansSeen = key;
    this.roomBans = next;
    this.onBansChange(next);
  }

  // Owner/admin actions on someone in the room: kick | ban | admin | unadmin | unban (an account id).
  async moderate(peerId, action) {
    const res = await fetch('/api/room/mod', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: this.activeRoomId, peerId: this.myPeerId, target: peerId, action })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Não foi possível fazer isso agora.'), { status: res.status });
    this.applyBans(data.bans);
    if (Array.isArray(data.peers)) {
      this.applyMod(data.peers.find(p => p.id === this.myPeerId)?.role, data.mod, data.peers);
      this.syncRoster(data.peers.filter(p => p.id !== this.myPeerId));
      this.notifyPeersUpdate();
    }
    return data;
  }

  // Extra fields of the poll answer (room mode, media server): see sfu-engine.js.
  handlePollExtras() {}

  // Sequential loop: signals are always processed in order and requests never overlap.
  async pollLoop(session) {
    let failures = 0;
    while (this.session === session) {
      let delay = POLL_INTERVAL_MS;
      try {
        const routes = this.routeReport();
        const res = await fetch(`/api/room/poll?roomId=${encodeURIComponent(this.activeRoomId)}&peerId=${this.myPeerId}${routes ? `&routes=${encodeURIComponent(routes)}` : ''}${this.pollQuery()}`, { cache: 'no-store' });
        if (this.session !== session) return;
        if (res.status === 401) {
          // Session cookie expired or was revoked: stop instead of retrying forever.
          this.log('Sessão do Discord expirou.', 'error');
          this.onAuthRequired();
          return;
        }
        if (res.status === 409) {
          // The same account joined this room from another instance of this device kind.
          const err = await res.json().catch(() => ({}));
          if (err.code === 'REPLACED') {
            this.log('Você entrou nesta sala em outra janela deste dispositivo.', 'warn');
            this.onReplaced(err.device || this.myDevice);
            return;
          }
          throw new Error('HTTP 409');
        }
        if (res.status === 403) {
          const err = await res.json().catch(() => ({}));
          if (err.code === 'KICKED' || err.code === 'BANNED') {
            this.log(err.code === 'BANNED' ? 'Você foi banido desta sala.' : 'Você foi expulso da sala.', 'warn');
            this.onRemoved(err.code);
            return;
          }
          throw new Error('HTTP 403');
        }
        if (res.status === 404) {
          // Server restarted or timed us out (e.g. a long-throttled background tab): re-join silently.
          const err = await res.json().catch(() => ({}));
          if (err.code !== 'MODE_CHANGED') this.log('Sessão de sinalização expirou. Reentrando na sala...', 'warn');
          await this.register();
          failures = 0;
        } else if (res.ok) {
          const data = await res.json();
          if (this.session !== session) return;
          // Mode first: an offer for the P2P mesh can come in the same answer that tells us the
          // room left the SFU, and a page still in SFU mode drops mesh signals.
          this.handlePollExtras(data);
          for (const msg of data.signals || []) {
            try {
              await this.handleIncomingSignal(msg);
            } catch (err) {
              this.log(`Sinal de ${this.peerName(msg.fromPeerId)} ignorado: ${err.message}`, 'warn');
            }
          }
          this.applyMod((data.peers || []).find(p => p.id === this.myPeerId)?.role, data.mod, data.peers || []);
          this.applyBans(data.bans);
          this.syncRoster((data.peers || []).filter(p => p.id !== this.myPeerId));
          this.checkStuckPeers();
          failures = 0;
        } else {
          throw new Error(`HTTP ${res.status}`);
        }
      } catch (err) {
        failures++;
        delay = Math.min(MAX_POLL_BACKOFF_MS, POLL_INTERVAL_MS * 2 ** failures);
        if (failures === 3) this.log('Servidor de sinalização instável. As conexões P2P já abertas continuam funcionando.', 'warn');
      }
      await sleep(delay);
    }
  }

  // The peer with the smaller id always initiates, so each pair opens exactly one connection.
  syncRoster(list, initial = false) {
    const present = new Set();
    const now = Date.now();
    for (const [id, until] of this.departed) {
      if (until < now) this.departed.delete(id);
    }
    for (const info of list) {
      if (!info?.id || info.id === this.myPeerId || this.departed.has(info.id)) continue;
      present.add(info.id);
      this.roster.set(info.id, info);
      const peer = this.peers.get(info.id);
      if (peer) {
        peer.missing = 0;
        peer.name = info.name || peer.name;
        peer.avatarUrl = info.avatarUrl || peer.avatarUrl;
        peer.device = info.device || peer.device;
        // The SFU data channel is marked open locally even for Android peers that report
        // their streaming, voice and watching state only through the server roster.
        const hasControlState = peer.dc?.readyState === 'open' && (!peer.virtual || peer.receivedScreenStatus);
        if (info.state && !hasControlState) this.applyServerState(peer, info.state);
      } else if (this.myPeerId < info.id && !this.linkFails.get(info.id)?.waiting) {
        this.connectTo(info);
      }
    }
    if (initial) return;
    for (const id of [...this.roster.keys()]) {
      if (!present.has(id)) {
        this.roster.delete(id);
        this.linkFails.delete(id);
      }
    }
    for (const [id, peer] of this.peers) {
      // Two consecutive absences avoid racing a peer that is joining right now.
      if (!present.has(id) && ++peer.missing >= 2) {
        this.log(`"${peer.name}" saiu da sala.`);
        this.removePeer(id);
      }
    }
  }

  peerName(id) {
    return this.peers.get(id)?.name || this.roster.get(id)?.name || 'participante';
  }

  // --- SIGNAL TRANSPORT ---

  sendSignal(toPeerId, type, payload) {
    const roomId = this.activeRoomId;
    const fromPeerId = this.myPeerId;
    const previous = this.outbox.get(toPeerId) || Promise.resolve();
    const next = previous.then(async () => {
      if (!roomId || roomId !== this.activeRoomId) return;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch('/api/room/signal', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ roomId, fromPeerId, toPeerId, type, payload })
          });
          if (res.status === 400) return;
          // success: false = they aren't registered (yet): a joining peer may be a moment away.
          if (res.ok && (await res.json().catch(() => ({}))).success !== false) return;
        } catch { /* retried below */ }
        await sleep(400 * (attempt + 1));
      }
    });
    this.outbox.set(toPeerId, next);
    next.finally(() => {
      if (this.outbox.get(toPeerId) === next) this.outbox.delete(toPeerId);
    });
    return next;
  }

  async handleIncomingSignal(msg) {
    const { fromPeerId, type, payload } = msg || {};
    if (!fromPeerId || fromPeerId === this.myPeerId || !payload?.connId) return;
    let peer = this.peers.get(fromPeerId);

    // Older pages may still open their chat-media TURN link (same connId, lane "files"): its
    // offer/answer/candidates must never reach the main connection (an offer there would replace
    // the main session description). We don't answer it; they keep media on the main connection.
    if (payload.lane === 'sa') return this.screenAudioSignal(msg);
    if (payload.lane) return;

    if (type === 'redial') {
      this.handleRedial(fromPeerId, peer);
      return;
    }

    if (type === 'offer') {
      if (peer && peer.connId !== payload.connId) {
        // The other side rebuilt its connection: replace ours.
        this.removePeer(fromPeerId, { keepStream: true });
        peer = null;
      }
      if (!peer) {
        const info = { ...(this.roster.get(fromPeerId) || {}), id: fromPeerId };
        if (payload.name) info.name = payload.name;
        peer = this.createPeer(info, payload.connId, false);
      }
      await this.handleDescription(peer, payload.description);
      return;
    }

    if (!peer || peer.connId !== payload.connId) {
      if (type === 'candidate') {
        const key = `${fromPeerId}:${payload.connId}`;
        const list = this.orphanedCandidates.get(key) || [];
        if (list.length < 50) list.push(payload.candidate);
        this.orphanedCandidates.set(key, list);
      }
      return;
    }

    if (type === 'answer') {
      await this.handleDescription(peer, payload.description);
    } else if (type === 'candidate') {
      await this.addCandidate(peer, payload.candidate);
    } else if (type === 'bye') {
      this.markDeparted(fromPeerId);
      this.removePeer(fromPeerId);
    }
  }

  // --- PHONE SCREEN SOUND (lane "sa") ---
  // The Android app records with one audio input per WebRTC factory (its microphone), so the
  // sound of its screen share can't ride the main connection. It opens, to each viewer that
  // announced support (caps screenAudio / poll state sa), this receive-only link from a second
  // factory fed by the phone's playback capture. Its track is the person's screen sound: stream
  // volume, heard only while watching (main.js getParticipantList). STUN only (no TURN, see
  // docs/webrtc-regras.md); in SFU rooms it is a direct link just for the sound.
  async screenAudioSignal({ fromPeerId: id, type, payload }) {
    if (!id || id === this.myPeerId || !payload?.connId) return;
    const connId = payload.connId;
    if (type === 'offer') {
      if (!payload.description?.sdp) return;
      this.closeScreenAudio(id);
      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      const link = { pc, connId, track: null };
      this.screenAudioLinks.set(id, link);
      const live = () => this.screenAudioLinks.get(id) === link;
      pc.onicecandidate = (event) => {
        if (event.candidate && live()) this.sendSignal(id, 'candidate', { connId, lane: 'sa', candidate: event.candidate.toJSON() });
      };
      pc.ontrack = (event) => {
        if (!live() || event.track.kind !== 'audio') return;
        link.track = event.track;
        event.track.onended = () => this.notifyPeersUpdate();
        this.notifyPeersUpdate();
      };
      pc.onconnectionstatechange = () => {
        if (live() && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) this.closeScreenAudio(id);
      };
      try {
        await pc.setRemoteDescription(payload.description);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (live()) this.sendSignal(id, 'answer', { connId, lane: 'sa', description: pc.localDescription });
      } catch (error) {
        if (!live()) return;
        this.log(`Som da tela de "${this.peerName(id)}" falhou: ${error?.message || error}`);
        this.closeScreenAudio(id);
      }
      return;
    }
    const link = this.screenAudioLinks.get(id);
    if (!link || link.connId !== connId) return;
    if (type === 'candidate' && payload.candidate) {
      await link.pc.addIceCandidate(payload.candidate).catch(() => {});
    } else if (type === 'bye') {
      this.closeScreenAudio(id);
    }
  }

  closeScreenAudio(id) {
    const link = this.screenAudioLinks.get(id);
    if (!link) return;
    this.screenAudioLinks.delete(id);
    if (link.track) link.track.onended = null;
    link.pc.ontrack = link.pc.onicecandidate = link.pc.onconnectionstatechange = null;
    try { link.pc.close(); } catch { /* already closed */ }
    this.notifyPeersUpdate();
  }

  // The phone's screen sound from its "sa" link, while it plays.
  laneScreenAudio(id) {
    const track = this.screenAudioLinks.get(id)?.track;
    return track?.readyState === 'live' ? track : null;
  }

  // The server roster can still list a peer that just said goodbye (until its
  // 60 s timeout if the leave request was lost); don't dial it back meanwhile.
  markDeparted(peerId) {
    if (this.peers.has(peerId)) this.log(`"${this.peerName(peerId)}" saiu da sala.`);
    this.departed.set(peerId, Date.now() + 75000);
    this.roster.delete(peerId);
  }

  async handleDescription(peer, description) {
    const { pc } = peer;
    if (!description?.type || typeof description.sdp !== 'string') return;
    const offerCollision = description.type === 'offer'
      && (peer.makingOffer || pc.signalingState !== 'stable');
    peer.ignoreOffer = !peer.polite && offerCollision;
    if (peer.ignoreOffer) {
      this.log(`Colisão de oferta com "${peer.name}" resolvida (mantendo a nossa).`);
      return;
    }
    if (description.type === 'answer' && pc.signalingState !== 'have-local-offer') return;

    const bitrate = this.getTargetBitrate();
    const remoteDesc = enhanceSdp(description, bitrate);
    await pc.setRemoteDescription(remoteDesc);
    this.bindTransceivers(peer);
    await this.flushCandidates(peer);

    if (description.type === 'offer') {
      // Our own description must say stereo too, or Chrome decodes the stream audio as mono.
      const answer = await pc.createAnswer();
      await pc.setLocalDescription({ type: 'answer', sdp: enhanceOpus(answer.sdp) });
      // Our answer's b=AS caps the sender: never limit it by OUR own share settings.
      const localDesc = enhanceSdp(pc.localDescription, MAX_RECEIVE_BITRATE);
      this.sendSignal(peer.id, 'answer', { connId: peer.connId, description: localDesc });
    }
    if (this.localStream) {
      if (this.nativeCapture) this.attachLocalTracks(peer);
      this.applyVideoEncoding(peer);
    }
  }

  async addCandidate(peer, candidate) {
    if (!candidate) return;
    countIceCandidate(peer.ice?.remote, candidate.candidate);
    if (!peer.pc.remoteDescription) {
      peer.pendingCandidates.push(candidate);
      return;
    }
    try {
      await peer.pc.addIceCandidate(candidate);
    } catch (err) {
      if (!peer.ignoreOffer) this.log(`Candidato de "${peer.name}" recusado: ${err.message}`, 'warn');
    }
  }

  async flushCandidates(peer) {
    const key = `${peer.id}:${peer.connId}`;
    const orphaned = this.orphanedCandidates.get(key) || [];
    this.orphanedCandidates.delete(key);
    const candidates = [...orphaned, ...peer.pendingCandidates];
    peer.pendingCandidates = [];
    for (const candidate of candidates) await this.addCandidate(peer, candidate);
  }

  // --- PEER CONNECTION MANAGEMENT ---

  connectTo(info) {
    this.log(`Abrindo conexão P2P com "${info.name || 'participante'}"...`);
    return this.createPeer(info, randomId('c_', 8), true);
  }

  // "Forçar conexão via relay" (hidden setting, localStorage kscreen.forceRelay = '1'): this device
  // never connects directly. It reports the network as "relay" (see probeNetwork), so the server
  // puts its rooms in the SFU right away; direct attempts get no candidates at all (relay policy
  // with no relay server), in case a room is still in P2P.
  forceRelay() {
    try {
      return localStorage.getItem(FORCE_RELAY_KEY) === '1';
    } catch {
      return false;
    }
  }

  createPeer(info, connId, initiator) {
    const blocked = this.forceRelay();
    const pc = new RTCPeerConnection({
      iceServers: blocked ? [] : ICE_SERVERS,
      bundlePolicy: 'max-bundle',
      iceTransportPolicy: blocked ? 'relay' : 'all'
    });
    const peer = {
      id: info.id,
      name: info.name || `Usuário-${info.id.slice(-4)}`,
      avatarUrl: info.avatarUrl || '/avatar.png',
      connId,
      initiator,
      // The initiator is "impolite": in a glare its offer wins.
      polite: !initiator,
      pc,
      dc: null,
      makingOffer: false,
      ignoreOffer: false,
      pendingCandidates: [],
      transceivers: null,
      remoteStream: new MediaStream(),
      // Separate streams so a <video> never has to guess between screen and camera
      screenStream: null,
      cameraStream: null,
      isStreaming: false,
      screenNative: null,
      remoteHasAudio: false,
      // Voice state reported by the peer itself (Discord-style mute/deafen/speaking)
      micMuted: true,
      deafened: false,
      speaking: false,
      cameraOn: false,
      // Streamer ids this peer watches; nothing is sent to it until it watches us.
      watching: new Set(),
      // Still frame of its stream while we don't watch it
      preview: null,
      status: this.linkFails.get(info.id)?.unreachable ? 'failed' : 'connecting',
      missing: 0,
      iceRestarts: 0,
      // ICE diagnostics: candidate types seen on each side and STUN errors, logged on timeout.
      ice: { local: newIceCount(), remote: newIceCount(), errors: new Map() },
      createdAt: Date.now(),
      timers: {},
      stats: { pingMs: 0, rttMs: 0, isIpv6: false, isRelay: false, connectionShort: 'Conectando...', connectionName: 'Estabelecendo rota P2P' }
    };
    this.seedServerState(peer);
    this.peers.set(peer.id, peer);

    // Pre-negotiated channel: both sides create it, no ondatachannel race.
    this.setupDataChannel(peer, pc.createDataChannel('control', { negotiated: true, id: 0 }));
    // Chat media (src/p2p-files.js): its own channel so big transfers never delay control messages.
    peer.fileDc = pc.createDataChannel('files', { negotiated: true, id: 1 });
    peer.fileDc.binaryType = 'arraybuffer';
    peer.directFileDc = peer.fileDc;
    this.onFileChannel(peer, peer.fileDc);

    if (initiator) {
      // Fixed m-line order: screen video, screen audio, mic, camera. The responder maps by the same order.
      const videoTrack = this.nativeCapture ? null : this.localStream?.getVideoTracks()[0] || null;
      const screenAudioTrack = this.localStream?.getAudioTracks()[0] || null;
      const micTrack = this.micStream?.getAudioTracks()[0] || null;
      const cameraTrack = this.cameraStream?.getVideoTracks()[0] || null;
      const video = pc.addTransceiver(videoTrack || 'video', { direction: 'sendrecv' });
      const screenAudio = pc.addTransceiver(screenAudioTrack || 'audio', { direction: 'sendrecv' });
      const mic = pc.addTransceiver(micTrack || 'audio', { direction: 'sendrecv' });
      const camera = pc.addTransceiver(cameraTrack || 'video', { direction: 'sendrecv' });
      peer.transceivers = { video, screenAudio, mic, camera };
      if (this.nativeCaptureEnabled && !this.isSfu?.()) prepareNativeSender(peer);
      preferHardwareCodecs(peer.transceivers);
      groupScreenSenders(peer.transceivers);
      this.bindRemoteVideoStreams(peer);
      this.attachLocalTracks(peer);
    }

    pc.onnegotiationneeded = async () => {
      try {
        peer.makingOffer = true;
        const offer = await pc.createOffer();
        if (pc.signalingState !== 'stable') return; // an offer from them arrived meanwhile
        await pc.setLocalDescription({ type: 'offer', sdp: enhanceOpus(offer.sdp) });
        // The b=AS we send caps what the OTHER side may send us: always advertise the ceiling.
        const desc = enhanceSdp(pc.localDescription, MAX_RECEIVE_BITRATE);
        this.sendSignal(peer.id, 'offer', { connId, name: this.myPeerName, description: desc });
      } catch (err) {
        this.log(`Falha ao criar oferta para "${peer.name}": ${err.message}`, 'warn');
      } finally {
        peer.makingOffer = false;
      }
    };

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) countIceCandidate(peer.ice.local, candidate.candidate);
      if (candidate && this.peers.get(peer.id) === peer) {
        this.sendSignal(peer.id, 'candidate', { connId, candidate: candidate.toJSON() });
      }
    };

    pc.ontrack = (event) => this.handleRemoteTrack(peer, event.track);
    pc.onconnectionstatechange = () => this.handleConnectionState(peer);
    pc.onicecandidateerror = (event) => {
      // Only server errors matter (STUN unreachable...). Kept for the diagnosis, once per url+code.
      const url = event.url || '';
      if (!url) return;
      const key = `${url}|${event.errorCode}`;
      if (peer.ice.errors.has(key)) return;
      peer.ice.errors.set(key, `${url} → ${event.errorCode} ${event.errorText || ''}`.trim());
    };

    // A connection that never gets anywhere is rebuilt from scratch by the initiator. The other
    // side can't rebuild (two offers would cross): it asks the initiator to (redial).
    peer.timers.connect = setTimeout(() => {
      if (this.peers.get(peer.id) !== peer || peer.status === 'connected' || peer.pc.connectionState === 'connected') return;
      if (peer.initiator) {
        this.log(`Conexão com "${peer.name}" não respondeu. Recomeçando...`, 'warn');
        this.logIceDiagnosis(peer);
        this.rebuildPeer(peer.id, { failed: true });
      } else {
        this.responderStuck(peer);
      }
    }, initiator ? CONNECT_TIMEOUT_MS : RESPONDER_TIMEOUT_MS);

    this.notifyPeersUpdate();
    return peer;
  }

  // Responder side: transceivers are created by the remote offer, in m-line order.
  bindTransceivers(peer) {
    if (peer.transceivers) return;
    const list = peer.pc.getTransceivers();
    const videos = list.filter(t => t.receiver.track?.kind === 'video');
    const audios = list.filter(t => t.receiver.track?.kind === 'audio');
    if (!videos.length) return;
    // An older client offers no camera m-line: camera stays null and simply isn't shown.
    peer.transceivers = { video: videos[0], screenAudio: audios[0] || null, mic: audios[1] || null, camera: videos[1] || null };
    if (this.nativeCaptureEnabled && !this.isSfu?.()) prepareNativeSender(peer);
    for (const transceiver of Object.values(peer.transceivers)) {
      if (transceiver) transceiver.direction = 'sendrecv';
    }
    preferHardwareCodecs(peer.transceivers);
    groupScreenSenders(peer.transceivers);
    this.bindRemoteVideoStreams(peer);
    this.attachLocalTracks(peer);
  }

  // A transceiver's receiver track never changes, so these streams are built once.
  bindRemoteVideoStreams(peer) {
    const t = peer.transceivers;
    peer.screenStream = new MediaStream([t.video.receiver.track]);
    peer.cameraStream = t.camera ? new MediaStream([t.camera.receiver.track]) : null;
  }

  attachLocalTracks(peer) {
    const t = peer.transceivers;
    if (!t) return;
    // Nobody pays for a stream they aren't watching: the screen goes only to its viewers.
    const watched = this.isWatchedBy(peer);
    const usable = !this.nativeCapture || (!peer.nativeCodecMissing && this.nativeCapture.attach(peer, watched));
    const video = watched && usable ? this.localStream?.getVideoTracks()[0] || null : null;
    const screenAudio = watched ? this.localStream?.getAudioTracks()[0] || null : null;
    const mic = this.micStream?.getAudioTracks()[0] || null;
    const camera = this.cameraStream?.getVideoTracks()[0] || null;
    const replace = (transceiver, track) => {
      if (!transceiver || transceiver.sender.track === track) return;
      transceiver.sender.replaceTrack(track).catch(err => {
        if (track && track === this.nativeCapture?.track) this.fallbackNativeCapture(err);
        else this.log(`replaceTrack falhou com "${peer.name}": ${err.message}`, 'warn');
      });
    };
    replace(t.video, video);
    replace(t.screenAudio, screenAudio);
    replace(t.mic, mic);
    replace(t.camera, camera);
    if (video) this.applyVideoEncoding(peer);
    if (camera) this.applyCameraEncoding(peer);
    if (screenAudio || mic) this.applyAudioEncoding(peer);
  }

  isWatchedBy(peer) {
    return !!peer?.watching?.has(this.myPeerId);
  }

  // Stream audio at the chosen quality; the mic stays at a voice bitrate.
  async applyAudioEncoding(peer) {
    const t = peer.transceivers;
    const quality = SHARE_AUDIO_QUALITIES[this.shareSettings.audioQuality] || SHARE_AUDIO_QUALITIES.max;
    const apply = async (sender, bitrate) => {
      if (!sender) return;
      try {
        const params = sender.getParameters();
        if (!params?.encodings?.length) return;
        params.encodings[0].maxBitrate = bitrate;
        params.encodings[0].priority = 'high';
        params.encodings[0].networkPriority = 'high';
        await sender.setParameters(params);
      } catch { /* Not negotiated yet; applied again once connected. */ }
    };
    await apply(t?.screenAudio?.sender, quality.bitrate);
    await apply(t?.mic?.sender, MIC_BITRATE);
  }

  // Camera is secondary to the screen: modest bitrate, and it may drop resolution under pressure.
  async applyCameraEncoding(peer) {
    const sender = peer.transceivers?.camera?.sender;
    if (!sender?.track) return;
    try {
      const params = sender.getParameters();
      if (!params?.encodings?.length) return;
      params.encodings[0].maxBitrate = 1_200_000;
      params.encodings[0].maxFramerate = 30;
      await sender.setParameters(params);
    } catch { /* Not negotiated yet; applied again once connected. */ }
  }

  getTargetBitrate() {
    const { fps, resolution } = this.shareSettings;
    const track = this.localStream?.getVideoTracks()[0];
    const actual = this.nativeCapture || track?.getSettings() || {};
    const preset = SHARE_RESOLUTIONS[resolution] || SHARE_RESOLUTIONS[DEFAULT_SHARE_SETTINGS.resolution];
    const width = actual.width || preset.width || 1920;
    const height = actual.height || preset.height || 1080;
    const viewers = this.bitrateViewers();
    // Mesh: one upload per viewer. Two viewers keep the full ceiling; from three on it is shared.
    const perViewer = viewers > 2 ? 2 / Math.min(viewers, 4) : 1;
    return Math.round(streamBitrate(width, height, fps) * perViewer);
  }

  async applyVideoEncoding(peer) {
    const sender = peer.transceivers?.video?.sender;
    const track = this.localStream?.getVideoTracks()[0];
    if (!sender || !track) return;
    try {
      const params = sender.getParameters();
      if (!params?.encodings?.length) return;
      const { fps } = this.shareSettings;
      params.encodings[0].maxBitrate = this.getTargetBitrate();
      // Native capture: the helper paces the frames. A cap here dropped carrier frames.
      if (this.nativeCapture) delete params.encodings[0].maxFramerate;
      else params.encodings[0].maxFramerate = fps;
      // No fixed scale (the encoder adapts), except for a viewer whose decoder needed a smaller
      // picture (video_fix "limit"): that one connection is capped, the others are untouched.
      const limit = peer.videoLimit;
      const native = this.nativeCapture;
      const height = native ? native.height : track.getSettings().height || 0;
      if (native && limit && height > limit && this.isWatchedBy(peer)) {
        this.fallbackNativeCapture(new Error('Um viewer precisa de uma resolução menor'));
        return;
      }
      if (!native && limit && height > limit) params.encodings[0].scaleResolutionDownBy = height / limit;
      else delete params.encodings[0].scaleResolutionDownBy;
      try {
        params.degradationPreference = this.nativeCapture ? 'maintain-framerate-and-resolution' : this.videoDegradation();
      } catch { /* read-only in some browsers */ }

      try {
        await sender.setParameters(params);
      } catch {
        // Retry without degradationPreference if the browser rejected that specific field
        delete params.degradationPreference;
        await sender.setParameters(params).catch(() => {});
      }
    } catch { /* Not negotiated yet; applied again once connected. */ }
  }

  // Chrome lowers the resolution whenever it thinks the encoder is overloaded, even with a GPU
  // encoder that keeps up and a network carrying 28 Mbps (2580×1080 fell to 1720×720). With a GPU
  // encoder the resolution and framerate are locked; if the sent FPS then really sinks below what
  // is captured, the lock is dropped for this share and Chrome adapts again.
  videoDegradation() {
    const d = this.degradation;
    const track = this.localStream?.getVideoTracks()[0];
    return d && d.track === track?.id && d.hardware && !d.failed ? 'maintain-framerate-and-resolution' : 'maintain-framerate';
  }

  // One sample of what we send per stats round.
  tuneDegradation(flow) {
    const track = this.localStream?.getVideoTracks()[0];
    if (!track || !flow?.diag) return;
    if (this.degradation?.track !== track.id) this.degradation = { track: track.id, hardware: false, failed: false, slow: 0 };
    const d = this.degradation;
    if (d.failed) return;
    if (!d.hardware) {
      // Only browsers that may name the encoder say this (the desktop app always does).
      if (flow.diag.hardware !== true) return;
      d.hardware = true;
      this.log('Encoder de vídeo pela placa: resolução travada na escolhida.');
      return;
    }
    // A still screen captures few frames: only count it when the capture keeps up and the encoder doesn't.
    const capture = flow.diag.captureFps;
    const slow = capture != null && flow.fps != null && capture >= this.shareSettings.fps * 0.8 && flow.fps < capture * 0.75;
    d.slow = slow ? d.slow + 1 : 0;
    if (d.slow < 3) return;
    d.failed = true;
    this.log(`O encoder não manteve o FPS com a resolução travada (${flow.fps} de ${capture} FPS): a resolução volta a se ajustar.`, 'warn');
  }

  // Applies the current choice to a video sender, only when it differs.
  async syncDegradation(sender) {
    if (!sender?.track) return;
    const wanted = this.videoDegradation();
    try {
      const params = sender.getParameters();
      if (!params?.encodings?.length || (params.degradationPreference ?? 'maintain-framerate') === wanted) return;
      params.degradationPreference = wanted;
      await sender.setParameters(params);
    } catch {
      // Browsers that don't know the lock reject it: don't ask again during this share.
      if (wanted !== 'maintain-framerate' && this.degradation) this.degradation.failed = true;
    }
  }

  videoConstraints() {
    const { resolution, fps } = this.shareSettings;
    const preset = SHARE_RESOLUTIONS[resolution] || SHARE_RESOLUTIONS[DEFAULT_SHARE_SETTINGS.resolution];
    const constraints = { frameRate: { ideal: fps, max: fps } };
    if (preset.width) {
      // Limit by height only ("1080p" = 1080 lines) and never ask for an exact width:
      // with ideal width AND height browsers output exactly 16:9 and letterbox ultrawide screens.
      // The width cap (32:9) only guards against absurd multi-monitor captures.
      constraints.height = { max: preset.height };
      constraints.width = { max: Math.round(preset.height * 32 / 9) };
    }
    return constraints;
  }

  // Can be called mid-share: the capture is rescaled in place, no renegotiation.
  async setShareSettings(settings) {
    const merged = { ...this.shareSettings, ...settings };
    if (!SHARE_RESOLUTIONS[merged.resolution] || !SHARE_FPS.includes(merged.fps) || !SHARE_AUDIO_QUALITIES[merged.audioQuality]) throw new Error('Configuração inválida');
    const next = validShareSettings(merged);
    const audioChanged = next.audioQuality !== this.shareSettings.audioQuality;
    this.shareSettings = next;
    if (audioChanged) {
      await Promise.all([...this.peers.values()].map(peer => this.applyAudioEncoding(peer)));
      this.log(`Áudio da transmissão: ${SHARE_AUDIO_QUALITIES[next.audioQuality].detail}, estéreo.`, 'success');
      if (!('resolution' in settings) && !('fps' in settings)) return next;
    }
    const track = this.localStream?.getVideoTracks()[0];
    if (!track) return next;
    if (this.nativeCapture) {
      this.nativeCapture.configure(next);
      await Promise.all([...this.peers.values()].map(peer => this.applyVideoEncoding(peer)));
      return next;
    }
    try {
      // Constraints are replaced wholesale, so "Original" drops the size limits.
      if (this.androidCapture) this.androidCapture.configure(next);
      else await track.applyConstraints(this.videoConstraints());
    } catch (err) {
      this.log(`O navegador não aceitou ${SHARE_RESOLUTIONS[next.resolution].label} a ${next.fps} FPS: ${err.message}`, 'warn');
    }
    await Promise.all([...this.peers.values()].map(peer => this.applyVideoEncoding(peer)));
    const actual = track.getSettings();
    this.log(`Qualidade da transmissão: ${actual.width || '?'}×${actual.height || '?'} a ${next.fps} FPS.`, 'success');
    return next;
  }

  handleRemoteTrack(peer, track) {
    if (!peer.remoteStream.getTracks().includes(track)) peer.remoteStream.addTrack(track);
    if (track.kind === 'audio') peer.remoteHasAudio = true;
    track.onunmute = () => {
      if (track.kind === 'video' && !peer.statusFromChannel) peer.isStreaming = true;
      this.onPeerStream(peer.id, peer.remoteStream, track, peer);
      this.notifyPeersUpdate();
    };
    track.onended = () => {
      try { peer.remoteStream.removeTrack(track); } catch { /* already removed */ }
      this.onPeerStreamEnded(peer.id, track.kind);
      this.notifyPeersUpdate();
    };
  }

  handleConnectionState(peer) {
    if (this.peers.get(peer.id) !== peer) return;
    const state = peer.pc.connectionState;
    clearTimeout(peer.timers.disconnect);

    if (state === 'connected') {
      clearTimeout(peer.timers.connect);
      if (peer.status !== 'connected') this.log(`Conexão P2P com "${peer.name}" estabelecida.`, 'success');
      peer.status = 'connected';
      peer.iceRestarts = 0;
      peer.rebuilds = 0;
      if (this.linkFails.has(peer.id)) {
        this.linkFails.delete(peer.id);
        this.log(`Conexão com "${peer.name}" recuperada.`, 'success');
      }
      clearTimeout(peer.timers.restart);
      if (this.localStream) this.applyVideoEncoding(peer);
      if (this.cameraStream) this.applyCameraEncoding(peer);
      this.applyAudioEncoding(peer);
    } else if (state === 'disconnected') {
      peer.status = 'reconnecting';
      this.log(`Conexão com "${peer.name}" instável. Aguardando recuperação...`, 'warn');
      peer.timers.disconnect = setTimeout(() => {
        if (peer.pc.connectionState === 'disconnected') this.recoverPeer(peer);
      }, DISCONNECT_GRACE_MS);
    } else if (state === 'failed') {
      peer.status = 'reconnecting';
      this.recoverPeer(peer);
    } else if (state === 'connecting' || state === 'new') {
      if (peer.status !== 'reconnecting' && peer.status !== 'failed') peer.status = 'connecting';
    }
    this.refreshStatus();
    this.notifyPeersUpdate();
  }

  // Only the initiator drives recovery so both sides never restart at once.
  recoverPeer(peer) {
    if (this.peers.get(peer.id) !== peer || !peer.initiator) return;
    if (peer.iceRestarts >= MAX_ICE_RESTARTS) {
      this.log(`Rota com "${peer.name}" não se recuperou. Recriando a conexão...`, 'warn');
      this.logIceDiagnosis(peer);
      this.rebuildPeer(peer.id, { failed: true });
      return;
    }
    peer.iceRestarts++;
    this.log(`Renovando rotas ICE com "${peer.name}" (${peer.iceRestarts}/${MAX_ICE_RESTARTS})...`, 'warn');
    peer.pc.restartIce();
    clearTimeout(peer.timers.restart);
    peer.timers.restart = setTimeout(() => {
      if (this.peers.get(peer.id) === peer && peer.pc.connectionState !== 'connected') this.recoverPeer(peer);
    }, RESTART_WATCHDOG_MS);
  }

  // Explains in the log why a connection never got a route: which candidate types each side
  // gathered and the most likely cause.
  logIceDiagnosis(peer) {
    const { local, remote, errors } = peer.ice;
    const fmt = (c) => `host ${c.host}, srflx ${c.srflx}, relay ${c.relay}${c.prflx ? `, prflx ${c.prflx}` : ''}`;
    this.log(`ICE com "${peer.name}": meus candidatos [${fmt(local)}] · dele [${fmt(remote)}]`, 'warn');
    for (const text of errors.values()) this.log(`ICE erro: ${text}`, 'warn');
    let hint = '';
    if (!local.host && !local.srflx) hint = 'Meu aparelho não gerou nenhuma rota (rede bloqueando WebRTC).';
    else if (!remote.host && !remote.srflx) hint = `O aparelho de "${peer.name}" não gerou nenhuma rota: a rede dele bloqueia WebRTC.`;
    else if (!local.srflx || !remote.srflx) hint = 'Um dos lados não descobriu o próprio IP público (STUN bloqueado): só funciona na mesma rede.';
    else hint = 'Os dois lados têm IP público, mas nenhum par funcionou: NAT simétrico/CGNAT dos dois lados.';
    this.log(`Diagnóstico: ${hint} A sala passa para o servidor de mídia se a falha continuar.`, 'warn');
    peer.ice = { local: newIceCount(), remote: newIceCount(), errors: new Map() };
  }

  // One more failed attempt with this person. Returns the ladder step for the next one.
  linkFailed(peerId, name) {
    const f = this.linkFails.get(peerId) || { count: 0, unreachable: false, since: Date.now() };
    f.count++;
    if (!f.unreachable && f.count >= UNREACHABLE_AFTER) {
      f.unreachable = true;
      this.log(`Sem P2P direto com "${name}". Avisando o servidor (a sala passa para o servidor de mídia, se houver um) e tentando de novo a cada ${UNREACHABLE_RETRY_MS / 1000} s.`, 'error');
    }
    this.linkFails.set(peerId, f);
    return f;
  }

  // Initiator side: start over with a new connection. failed: this attempt never worked, so climb
  // the ladder (one more try right away, then "sem conexão" with slow retries). The person stays
  // on screen meanwhile (see ghosts()).
  rebuildPeer(peerId, { failed = false, now = false } = {}) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    const info = { id: peer.id, name: peer.name, avatarUrl: peer.avatarUrl };
    const rebuilds = (peer.rebuilds || 0) + 1;
    this.removePeer(peerId, { keepStream: true });
    if (!this.roster.has(peerId) || !this.activeRoomId) return;
    const f = failed ? this.linkFailed(peerId, info.name) : this.linkFails.get(peerId);
    let delay = Math.min(30000, 1000 * 2 ** Math.min(rebuilds, 5));
    if (f) delay = f.unreachable ? UNREACHABLE_RETRY_MS : 1000;
    if (now) delay = 300;
    const pending = this.linkFails.get(peerId) || { count: 0, unreachable: false, since: Date.now() };
    pending.waiting = true;
    this.linkFails.set(peerId, pending);
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      pending.waiting = false;
      if (this.activeRoomId && this.roster.has(peerId) && !this.peers.has(peerId)) {
        const next = this.connectTo(info);
        if (next) next.rebuilds = rebuilds;
      }
      this.notifyPeersUpdate();
    }, delay);
    this.notifyPeersUpdate();
  }

  // Answering side: the connection never came up. Ask the initiator for a new one (it may be a
  // background tab whose timers barely run) and count the failure like the initiator does.
  responderStuck(peer) {
    const f = this.linkFailed(peer.id, peer.name);
    peer.status = f.unreachable ? 'failed' : 'reconnecting';
    const wait = f.unreachable ? UNREACHABLE_RETRY_MS : RESPONDER_TIMEOUT_MS;
    // checkStuckPeers only steps in if this timer doesn't run (throttled background tab).
    peer.nextCheckAt = Date.now() + wait + 5000;
    this.log(`Conexão com "${peer.name}" não respondeu. Pedindo uma nova...`, 'warn');
    this.logIceDiagnosis(peer);
    this.sendRedial(peer.id, peer.connId);
    // Keep asking while it stays down.
    clearTimeout(peer.timers.connect);
    peer.timers.connect = setTimeout(() => {
      if (this.peers.get(peer.id) === peer && peer.pc.connectionState !== 'connected') this.responderStuck(peer);
    }, wait);
    this.refreshStatus();
    this.notifyPeersUpdate();
  }

  sendRedial(peerId, connId = '') {
    // Only pages that know it (v2 in the roster); older ones would ignore it anyway.
    if (!this.roster.get(peerId)?.v2) return;
    this.sendSignal(peerId, 'redial', { connId: connId || 'none' });
  }

  // The other side asks for a new connection: we are the initiator of this pair.
  handleRedial(fromPeerId, peer) {
    if (this.myPeerId > fromPeerId || !this.roster.has(fromPeerId)) return;
    if (peer) {
      // A connection still young or working is left alone.
      if (peer.pc?.connectionState === 'connected' || Date.now() - peer.createdAt < 10000) return;
      this.log(`"${peer.name}" pediu uma nova conexão.`);
      this.rebuildPeer(fromPeerId, { failed: peer.status !== 'reconnecting', now: true });
      return;
    }
    const pending = this.linkFails.get(fromPeerId);
    if (pending?.waiting) {
      // We were waiting to retry: do it now.
      clearTimeout(pending.timer);
      pending.waiting = false;
    }
    const info = this.roster.get(fromPeerId);
    if (info && !this.peers.has(fromPeerId)) this.connectTo(info);
  }

  // Run on every poll answer, not only by timers: a background tab's timers can be throttled to
  // once a minute, and a responder never got a nudge before. Peers we should dial but don't have
  // (and aren't waiting for) are dialed; a responder whose initiator vanished asks for a call.
  checkStuckPeers() {
    const now = Date.now();
    for (const peer of this.peers.values()) {
      if (peer.virtual || peer.status === 'connected' || peer.pc.connectionState === 'connected') continue;
      if (peer.initiator) {
        // "reconnecting" = it worked before and recoverPeer is on it.
        if (peer.status !== 'reconnecting' && now > peer.createdAt + CONNECT_TIMEOUT_MS + 5000) this.rebuildPeer(peer.id, { failed: true });
      } else if (now > (peer.nextCheckAt || peer.createdAt + RESPONDER_TIMEOUT_MS + 5000)) {
        this.responderStuck(peer);
      }
    }
    for (const [id, info] of this.roster) {
      if (this.peers.has(id) || this.departed.has(id)) continue;
      const f = this.linkFails.get(id);
      if (this.myPeerId < id) {
        if (!f?.waiting) this.connectTo(info);
      } else if (!f || now - (f.askedAt || 0) > (f.unreachable ? UNREACHABLE_RETRY_MS : RESPONDER_TIMEOUT_MS)) {
        // They should dial us and haven't: nudge them (only after the first attempt window).
        const g = f || { count: 0, unreachable: false, since: now };
        g.askedAt = now;
        if (now - g.since > RESPONDER_TIMEOUT_MS) this.sendRedial(id);
        this.linkFails.set(id, g);
      }
    }
  }

  // People in the room with no connection object right now (between attempts, or never dialed):
  // shown anyway, with the state the server has for them.
  ghosts() {
    const list = [];
    for (const [id, info] of this.roster) {
      if (this.peers.has(id)) continue;
      const f = this.linkFails.get(id);
      list.push({ ...info, status: f?.unreachable ? 'failed' : f?.count ? 'reconnecting' : 'connecting', state: info.state || null });
    }
    return list;
  }

  removePeer(peerId, { keepStream = false } = {}) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    this.nativeCapture?.detach(peer);
    this.peers.delete(peerId);
    for (const timer of Object.values(peer.timers)) clearTimeout(timer);
    peer.pc.onnegotiationneeded = null;
    peer.pc.onicecandidate = null;
    peer.pc.ontrack = null;
    peer.pc.onconnectionstatechange = null;
    try { peer.dc?.close(); } catch { /* already closed */ }
    try { peer.directFileDc?.close(); } catch { /* already closed */ }
    try { peer.pc.close(); } catch { /* already closed */ }
    peer.nativeVideo?.worker?.terminate();
    for (const key of this.orphanedCandidates.keys()) {
      if (key.startsWith(`${peerId}:`)) this.orphanedCandidates.delete(key);
    }
    if (!keepStream) {
      this.closeScreenAudio(peerId);
      this.watching.delete(peerId);
      this.onPeerStreamEnded(peerId, 'all');
      const f = this.linkFails.get(peerId);
      clearTimeout(f?.timer);
      this.linkFails.delete(peerId);
    }
    this.refreshStatus();
    this.notifyPeersUpdate();
  }

  // --- DATA CHANNEL ---

  setupDataChannel(peer, channel) {
    peer.dc = channel;
    channel.onopen = () => {
      // Capabilities for new features (see docs/webrtc-regras.md, rule 2). No relayLink: the
      // chat-media TURN link is gone, so older pages never try to open one with us.
      // handoff: when the room moves P2P -> SFU we keep this connection until both sides see each
      // other through the media server (see sfu-engine.js, sfuHandoffCheck).
      // videoFix: understands video_fix (black-screen recovery asked by a viewer, see healVideo).
      // codecNotice: shows codec_missing (our browser has no H.264 for a native stream).
      // screenAudio: takes a phone's screen sound on its own link (lane "sa", screenAudioSignal).
      this.sendTo(peer, { type: 'caps', handoff: true, videoFix: 1, codecNotice: 1, screenAudio: 1 });
      this.sendTo(peer, this.screenStatus());
      this.sendTo(peer, this.voiceState());
      this.sendTo(peer, { type: 'watching', ids: [...this.watching] });
      if (this.localStream) setTimeout(() => this.sendPreview(peer), 800);
    };
    channel.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'caps') {
        peer.canHandoff = !!msg.handoff;
        peer.canVideoFix = msg.videoFix >= 1;
        peer.canCodecNotice = msg.codecNotice >= 1;
        return;
      }
      if (msg.type === 'handoff_ready') {
        peer.handoffPeerReady = true;
        this.meshHandoffReady(peer);
        return;
      }
      // P2P -> SFU handoff: this old connection still carries their messages until it closes, but
      // the person on screen is already the media-server one (peer.handoffTo).
      const to = this.handoffTarget(peer);
      if (msg.type === 'ping') {
        this.sendTo(peer, { type: 'pong', timestamp: msg.timestamp });
      } else if (msg.type === 'pong') {
        if (typeof msg.timestamp === 'number') to.stats.pingMs = Math.max(1, Math.round(performance.now() - msg.timestamp));
      } else if (msg.type === 'voice_state') {
        this.applyVoiceState(to, msg);
      } else if (msg.type === 'screen_status') {
        if (peer.virtual) peer.receivedScreenStatus = true;
        this.applyScreenStatus(to, !!msg.streaming, msg.native);
      } else if (msg.type === 'watching') {
        this.applyWatching(to, msg.ids);
      } else if (msg.type === 'preview') {
        const image = msg.image;
        if (to.isStreaming && typeof image === 'string' && image.length < 400_000 && image.startsWith('data:image/jpeg;base64,')) {
          to.preview = image;
          this.notifyPeersUpdate();
        }
      } else if (msg.type === 'video_fix') {
        this.handleVideoFix(to, msg);
      } else if (msg.type === 'codec_missing') {
        // Their native stream needs H.264 and this browser has none: no black-screen recovery.
        if (!to.codecMissing) {
          to.codecMissing = true;
          this.log(`A transmissão de "${to.name}" usa H.264, que este navegador não tem.`, 'warn');
          this.onCodecMissing(to);
        }
      } else if (msg.type === 'bye') {
        this.markDeparted(to.id);
        this.removePeer(to.id);
      } else {
        this.onPeerMessage({ fromPeerId: to.id, fromName: to.name, message: msg });
      }
    };
  }

  // P2P -> SFU handoff hooks (see sfu-engine.js): the peer that should get messages arriving on an
  // old P2P channel, and the other side saying it sees us through the media server.
  handoffTarget(peer) {
    const next = peer.handoffTo;
    return next && this.peers.get(peer.id) === next ? next : peer;
  }

  meshHandoffReady() {}

  applyVoiceState(peer, msg) {
    peer.micMuted = !!msg.micMuted;
    peer.deafened = !!msg.deafened;
    peer.speaking = !!msg.speaking && !peer.micMuted;
    peer.cameraOn = !!msg.camera && !!peer.cameraStream;
    this.onVoiceStateChange(peer.id);
  }

  screenStatus() {
    const stream = this.localStream;
    return {
      type: 'screen_status',
      streaming: !!stream,
      hasAudio: !!stream?.getAudioTracks().length,
      native: !!stream && this.nativeCapture?.stream === stream
    };
  }

  applyScreenStatus(peer, streaming, native) {
    const was = peer.isStreaming;
    peer.statusFromChannel = true;
    peer.isStreaming = streaming;
    peer.screenNative = streaming && typeof native === 'boolean' ? native : null;
    if (!streaming) peer.codecMissing = false;
    if (peer.isStreaming && !was) {
      this.log(`"${peer.name}" começou a transmitir.`, 'success');
      this.onPeerStream(peer.id, peer.remoteStream, peer.remoteStream.getVideoTracks()[0], peer);
    } else if (!peer.isStreaming && was) {
      this.log(`"${peer.name}" parou de transmitir.`);
      peer.preview = null;
      // Watching ends with the stream; the next one starts unwatched again.
      if (this.watching.delete(peer.id)) this.broadcastWatching();
      this.onPeerStreamEnded(peer.id, 'video');
    }
    this.notifyPeersUpdate();
  }

  applyWatching(peer, list) {
    const ids = Array.isArray(list) ? list.filter(id => typeof id === 'string').slice(0, 32) : [];
    const was = this.isWatchedBy(peer);
    peer.watching = new Set(ids);
    const now = this.isWatchedBy(peer);
    if (this.localStream && was !== now) {
      if (now) this.log(`"${peer.name}" está assistindo.`);
      this.watchTrace(peer, now);
      // A new viewer needs a keyframe to start from, and our GPU encoder may not send one (see
      // keyframeOwed): give it one as soon as the video is attached.
      if (now) setTimeout(() => { if (this.isWatchedBy(peer)) this.forceKeyframe(peer); }, 400);
      this.attachLocalTracks(peer);
      // Fewer or more viewers changes the bitrate each one gets.
      for (const other of this.peers.values()) if (other !== peer && this.isWatchedBy(other)) this.applyVideoEncoding(other);
      if (!now) this.sendPreview(peer);
    }
    this.notifyPeersUpdate();
  }

  // Streamer side, works whatever version the viewer runs. Older viewers recover a black screen by
  // stopping and resuming watching within a second: the streamer only saw "X está assistindo"
  // again and nothing else. Now the log says so, with what we were sending them; and a viewer who
  // started watching but got nothing sent within 8 s is reported too.
  watchTrace(peer, watching) {
    const now = Date.now();
    if (!watching) {
      peer.unwatchedAt = now;
      peer.sendingAtStop = peer.stats?.sending || null;
      return;
    }
    if (peer.unwatchedAt && now - peer.unwatchedAt < 3000) {
      this.log(`"${peer.name}" parou e voltou a assistir em seguida: provável tela preta do lado dela. Enviando para ela: ${this.describeSending(peer.sendingAtStop)}.`, 'warn');
    }
    peer.unwatchedAt = 0;
    const started = peer.watchStartedAt = now;
    setTimeout(async () => {
      if (peer.watchStartedAt !== started || !this.isWatchedBy(peer) || !this.localStream || this.peers.get(peer.id) !== peer) return;
      let out = null;
      try {
        (await peer.pc?.getStats())?.forEach(s => { if (s.type === 'outbound-rtp' && s.kind === 'video') out = s; });
      } catch { /* closed */ }
      if (out && !out.framesSent) {
        this.log(`Nenhum quadro de vídeo saiu para "${peer.name}" em 8 s desde que começou a assistir (${out.qualityLimitationReason || '?'}).`, 'warn');
      }
    }, 8000);
  }

  describeSending(flow) {
    if (!flow) return 'sem medição ainda';
    const d = flow.diag || {};
    const parts = [
      flow.width ? `${flow.codec || '?'} ${flow.width}×${flow.height}` : null,
      flow.fps != null ? `${flow.fps} FPS` : null,
      flow.kbps != null ? `${(flow.kbps / 1000).toFixed(1)} Mbps` : null,
      d.availableKbps != null ? `banda estimada ${(d.availableKbps / 1000).toFixed(1)} Mbps` : null,
      d.lossPct != null ? `perda ${d.lossPct}%` : null,
      d.pli ? `${d.pli} PLI` : null,
      d.nack ? `${d.nack} NACK` : null,
      d.rttMs != null ? `RTT ${d.rttMs} ms` : null
    ];
    return parts.filter(Boolean).join(', ') || 'sem medição ainda';
  }

  // The server's copy of a person's state (see localState), used while there's no channel to them.
  // Only real changes are applied, so the same copy every poll doesn't spam the log. It is checked
  // every time (not only when its version changes): a video track that "unmutes" without a working
  // connection used to mark people as streaming, and the server's copy has to correct that.
  // A new connection object (the room moved SFU <-> P2P, or the connection was rebuilt) starts
  // with the server's copy of their state, silently: the person is the same, and their stream
  // card must not vanish until the next poll or the control channel says they stream.
  seedServerState(peer) {
    const state = this.roster.get(peer.id)?.state;
    if (!state) return;
    peer.statusFromChannel = true;
    peer.isStreaming = !!state.s;
    peer.screenNative = peer.isStreaming ? state.n ?? null : null;
    peer.micMuted = !!state.m;
    peer.deafened = !!state.d;
    peer.cameraOn = !!state.c;
    if (Array.isArray(state.w)) peer.watching = new Set(state.w.filter(id => typeof id === 'string').slice(0, 32));
  }

  applyServerState(peer, state) {
    if (!state) return;
    // From here on the server, not the track heuristic in handleRemoteTrack, says who streams.
    peer.statusFromChannel = true;
    if (peer.micMuted !== !!state.m || peer.deafened !== !!state.d) {
      this.applyVoiceState(peer, { micMuted: !!state.m, deafened: !!state.d, speaking: false, camera: !!state.c });
    }
    const streaming = !!state.s;
    const native = streaming ? state.n ?? null : null;
    if (peer.isStreaming !== streaming || peer.screenNative !== native) {
      this.applyScreenStatus(peer, streaming, native);
    }
    const ids = Array.isArray(state.w) ? state.w : [];
    if (ids.join(',') !== [...peer.watching].join(',')) this.applyWatching(peer, ids);
  }

  sendTo(peer, message) {
    try {
      if (peer.dc?.readyState === 'open') peer.dc.send(JSON.stringify(message));
    } catch { /* closing */ }
  }

  broadcast(message) {
    for (const peer of this.peers.values()) this.sendTo(peer, message);
  }

  // --- WATCHING ---

  setWatching(peerId, on) {
    if (on) this.watching.add(peerId);
    else this.watching.delete(peerId);
    this.broadcastWatching();
    this.notifyPeersUpdate();
  }

  broadcastWatching() {
    this.broadcast({ type: 'watching', ids: [...this.watching] });
  }

  // Peers that don't watch our stream get a still frame now and then, for the card.
  startPreviews() {
    this.stopPreviews();
    const tick = () => {
      for (const peer of this.peers.values()) {
        if (!this.isWatchedBy(peer)) this.sendPreview(peer);
      }
    };
    // One frame right away (so the card isn't empty), then only every 5 minutes.
    this.previewTimers = [setTimeout(tick, 1200), setInterval(tick, 5 * 60 * 1000)];
  }

  stopPreviews() {
    for (const timer of this.previewTimers) clearTimeout(timer);
    this.previewTimers = [];
    this.previewCache = null;
    if (this.previewVideo) this.previewVideo.srcObject = null;
  }

  async capturePreview() {
    const native = this.nativeCapture;
    if (native && !native.preview?.ready) return null;
    const stream = native ? native.preview.stream : this.localStream;
    const track = stream?.getVideoTracks()[0];
    if (!track || track.readyState !== 'live' || this.capturePaused) return null;
    if (this.previewCache?.track === track && Date.now() - this.previewCache.time < 3000) return this.previewCache.image;
    if (!this.previewVideo) {
      this.previewVideo = document.createElement('video');
      this.previewVideo.muted = true;
      this.previewVideo.playsInline = true;
    }
    const video = this.previewVideo;
    if (video.srcObject?.getVideoTracks()[0] !== track) {
      video.srcObject = new MediaStream([track]);
      await video.play().catch(() => {});
      for (let i = 0; i < 20 && !video.videoWidth; i++) await sleep(50);
    }
    if (!video.videoWidth || !video.videoHeight) return null;
    const canvas = this.previewCanvas || (this.previewCanvas = document.createElement('canvas'));
    canvas.width = 480;
    canvas.height = Math.max(1, Math.min(480, Math.round(480 * video.videoHeight / video.videoWidth)));
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = canvas.toDataURL('image/jpeg', 0.72);
    this.previewCache = { track, time: Date.now(), image };
    return image;
  }

  async sendPreview(peer, tries = 0) {
    const image = await this.capturePreview().catch(() => null);
    // Right after going live the capture may not have a frame yet: try again shortly, or the
    // card would stay empty until the next round (5 min).
    if (!image && this.localStream && tries < 4) {
      setTimeout(() => {
        if (this.peers.get(peer.id) === peer) this.sendPreview(peer, tries + 1);
      }, 1500);
      return;
    }
    if (image && this.localStream && !this.isWatchedBy(peer)) this.sendTo(peer, { type: 'preview', image });
  }

  // --- SCREEN SHARING ---

  // Opens the picker (the browser's, or the desktop app's own one with quality settings) and
  // returns the new capture, its audio already attached. Does not touch the current share.
  async captureDisplay({ beforeAudio } = {}) {
    if (!window.isSecureContext) throw new Error('O compartilhamento de tela exige HTTPS.');
    const getDisplayMedia = displayMediaFn();
    if (!getDisplayMedia) throw screenShareUnsupported();
    const desktop = window.kscreenDesktop?.share;
    // A new pick starts unpaused; the app re-sends the state if it watches a game window.
    this.captureHidden = false;
    // Desktop app: its picker shows (and can change) resolution/FPS before going live.
    desktop?.prepare?.({ ...this.shareSettings, audio: this.shareAudioEnabled });

    this.log('Solicitando captura de tela...');
    const stream = await requestDisplayMedia(getDisplayMedia, [
      {
        video: this.videoConstraints(),
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 }, sampleRate: { ideal: 48000 } },
        // Chrome: offer the "share system audio" checkbox for whole-screen captures too.
        systemAudio: 'include'
      },
      // Older and mobile browsers reject what they don't know (audio, constraints): ask for less.
      { video: true, audio: true },
      { video: true }
    ]);

    const picked = await desktop?.result?.().catch(() => null);
    if (picked) {
      // Older app versions don't send the audio quality: keep ours.
      this.shareSettings = validShareSettings({ ...this.shareSettings, ...picked });
      this.onShareSettingsChange(this.shareSettings);
    }
    const [videoTrack] = stream.getVideoTracks();
    if (videoTrack) {
      try { videoTrack.contentHint = 'motion'; } catch { /* optional */ }
      if (picked) await videoTrack.applyConstraints(this.videoConstraints()).catch(() => {});
    }
    // The desktop app's PC-audio capture is one at a time: release the old one first.
    beforeAudio?.();
    if (!stream.getAudioTracks().length) await this.attachDesktopSystemAudio(stream);
    return stream;
  }

  async startScreenShare() {
    if (this.localStream) return this.localStream;
    if (isAndroidApp) return this.shareAndroidScreen();
    const bridge = window.kscreenDesktop?.nativeVideo;
    const room = this.activeRoomId;
    let stream;
    if (bridge && room && this.nativeCaptureEnabled) {
      try {
        stream = await this.captureNativeDisplay(bridge, room);
      } catch (err) {
        if (err.name === 'NotAllowedError') throw err;
        this.log(`Captura nativa: ${err.message}. Abrindo a captura padrão.`, 'warn');
      }
      if (room !== this.activeRoomId) throw new DOMException('A sala mudou.', 'AbortError');
    }
    stream ??= await this.captureDisplay();
    // A new share always starts with its audio on.
    this.shareAudioEnabled = true;
    this.goLive(stream);
    this.log('Compartilhamento de tela iniciado.', 'success');
    return stream;
  }

  async shareAndroidScreen() {
    if (this.androidPending) throw new DOMException('Seleção em andamento.', 'AbortError');
    const room = this.activeRoomId;
    if (!room) throw new DOMException('A sala mudou.', 'AbortError');
    const previous = this.androidCapture;
    const capture = new AndroidCapture(tr);
    this.androidPending = capture;
    capture.onEnded = (err) => {
      if (this.androidCapture !== capture || this.androidPending) return;
      this.stopScreenShare();
      if (err.name !== 'AbortError') this.log(err.message, 'warn');
    };
    let stream;
    try {
      stream = await capture.start(this.shareSettings, previous ? this.shareAudioEnabled : true);
      if (room !== this.activeRoomId || capture.closed) throw new DOMException('A sala mudou.', 'AbortError');
    } catch (err) {
      capture.end(err, true);
      if (this.androidPending === capture) {
        this.androidPending = null;
        if (previous?.closed && this.androidCapture === previous) this.stopScreenShare();
      }
      throw err;
    }
    this.androidPending = null;
    this.androidCapture = capture;
    previous?.end(undefined, true);
    this.captureHidden = false;
    this.shareAudioEnabled = true;
    this.goLive(stream);
    this.log('Compartilhamento de tela iniciado.', 'success');
    return stream;
  }

  async captureNativeDisplay(bridge, room) {
    if (typeof RTCRtpScriptTransform !== 'function') throw new Error('RTCRtpScriptTransform indisponível');
    const capture = new NativeCapture(bridge, {
      onError: (err) => queueMicrotask(() => {
        if (this.nativeCapture === capture) this.fallbackNativeCapture(err);
      }),
      onIncompatible: (peer) => queueMicrotask(() => {
        if (this.nativeCapture !== capture) return;
        // The media server's sender (not a person) has no one else to fall back on.
        if (this.peers.get(peer.id) !== peer) {
          this.fallbackNativeCapture(new Error(`codec de "${peer.name}" incompatível com H.264`));
          return;
        }
        this.nativeCodecMissing(peer);
      }),
      onKeyframe: (ms) => this.log(`Captura nativa: IDR recebido em ${ms.toFixed(1)} ms.`),
      onPaused: (paused) => {
        if (this.nativeCapture === capture) this.setCapturePaused(paused);
      },
      onEncoder: () => {
        if (this.nativeCapture === capture) this.onNativeCaptureChange();
      },
      onSize: () => {
        if (this.nativeCapture !== capture) return;
        this.onNativeCaptureChange();
        this.nativeCaptureSizeChanged?.(capture);
        for (const peer of this.peers.values()) {
          if (peer.videoLimit && this.isWatchedBy(peer)) this.applyVideoEncoding(peer);
        }
      },
      onLog: (message) => this.log(message, 'warn'),
      maxBitrate: () => this.getTargetBitrate()
    });
    try {
      // Viewers without H.264 do not stop the native capture: they get a notice instead (attach).
      const senders = [];
      for (const peer of this.peers.values()) {
        const sender = peer.transceivers?.video?.sender;
        if (this.isWatchedBy(peer) && capture.codecCompatible(sender)) senders.push(sender);
      }
      const settings = await capture.start({
        ...this.shareSettings, bitrate: this.getTargetBitrate(), profile: capture.profileFor(senders)
      });
      if (!settings) throw new DOMException('Seleção cancelada.', 'NotAllowedError');
      if (this.activeRoomId !== room) throw new DOMException('A sala mudou.', 'AbortError');
      if (settings.camera) {
        capture.close();
        return await this.captureCameraDevice(settings);
      }
      await this.applyNativeChoice(capture, settings);
      if (this.activeRoomId !== room) {
        this.stopDesktopSystemAudio();
        throw new DOMException('A sala mudou.', 'AbortError');
      }
      this.nativeCapture = capture;
      this.onNativeCaptureChange();
      this.log('Captura nativa iniciada.', 'success');
      return capture.stream;
    } catch (err) {
      capture.close();
      throw err;
    }
  }

  // A viewer whose browser negotiated no H.264: the native stream can't reach them. Instead of
  // dropping the native capture for everyone, they go without the screen and are told to fix it.
  nativeCodecMissing(peer) {
    if (!peer.nativeCodecMissing) {
      peer.nativeCodecMissing = true;
      const told = peer.canCodecNotice && peer.dc?.readyState === 'open';
      if (told) this.sendTo(peer, { type: 'codec_missing', codec: 'h264' });
      this.log(`"${peer.name}" não tem H.264 no navegador: fica sem a transmissão nativa${told ? ' e foi avisado para ativar ou atualizar os codecs' : ''}.`, 'warn');
    }
    this.attachLocalTracks(peer);
  }

  async applyNativeChoice(capture, settings) {
    this.shareSettings = validShareSettings({ ...this.shareSettings, ...settings });
    this.onShareSettingsChange(this.shareSettings);
    this.captureHidden = capture.paused;
    if (settings.audio) await this.attachDesktopSystemAudio(capture.stream);
    else if (settings.audioInput) await this.attachInputAudio(capture.stream, settings.audioInput);
    if (settings.device) this.log('Transmitindo um dispositivo pela captura nativa.', 'success');
  }

  // "Dispositivos" tab, a camera Media Foundation can't open (OBS Virtual Camera on Windows 10):
  // Chromium captures and encodes it, like a browser webcam.
  async captureCameraDevice(settings) {
    this.shareSettings = validShareSettings({ ...this.shareSettings, ...settings });
    this.onShareSettingsChange(this.shareSettings);
    this.captureHidden = false;
    const list = await navigator.mediaDevices.enumerateDevices();
    const camera = list.find(d => d.kind === 'videoinput' && d.label === settings.camera);
    if (!camera) throw new Error(`dispositivo "${settings.camera}" não encontrado`);
    // The device's own picture, whole: its largest mode (up to 4K) with no crop or scale by
    // Chromium (its default may crop and scale to fit what was asked). The screen resolution
    // picked doesn't apply to a device, same as in the native capture.
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        deviceId: { exact: camera.deviceId },
        width: { ideal: 3840 },
        height: { ideal: 2160 },
        frameRate: { ideal: this.shareSettings.fps },
        resizeMode: 'none'
      }
    });
    const [track] = stream.getVideoTracks();
    try { track.contentHint = 'motion'; } catch { /* optional */ }
    if (settings.audioInput) await this.attachInputAudio(stream, settings.audioInput);
    stream.kscreenCamera = true;
    this.log(`Transmitindo "${settings.camera}" pelo navegador (sem captura nativa para esse dispositivo).`, 'warn');
    return stream;
  }

  // The audio input picked with a device (a capture card's own audio), untouched: no echo
  // cancellation, noise suppression or gain control, in stereo.
  async attachInputAudio(stream, label) {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const input = list.find(d => d.kind === 'audioinput' && d.label === label);
      if (!input) throw new Error('entrada não encontrada');
      const audio = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: { exact: input.deviceId },
          echoCancellation: false, noiseSuppression: false, autoGainControl: false,
          channelCount: { ideal: 2 }, sampleRate: { ideal: 48000 }
        }
      });
      for (const track of audio.getAudioTracks()) stream.addTrack(track);
      this.log(`Áudio da transmissão: ${label}.`, 'success');
    } catch (err) {
      this.log(`Não foi possível capturar o áudio "${label}": ${err.message}`, 'warn');
    }
  }

  async switchNativeSource(capture) {
    const settings = await capture.switchSource({ ...this.shareSettings, bitrate: this.getTargetBitrate() });
    if (!settings) throw new DOMException('Seleção cancelada.', 'NotAllowedError');
    if (this.nativeCapture !== capture || capture.closed) throw new DOMException('Captura encerrada.', 'AbortError');
    if (settings.camera) {
      // From the native capture to a camera through the browser.
      const stream = await this.captureCameraDevice(settings);
      if (this.nativeCapture !== capture || capture.closed) {
        stream.getTracks().forEach(track => track.stop());
        throw new DOMException('Captura encerrada.', 'AbortError');
      }
      const old = this.localStream;
      this.stopDesktopSystemAudio();
      this.nativeCapture = null;
      capture.close();
      this.onNativeCaptureChange();
      for (const track of old?.getTracks() || []) {
        track.onended = null;
        track.stop();
      }
      this.goLive(stream);
      this.log('Fonte da transmissão alterada.', 'success');
      return stream;
    }
    this.stopDesktopSystemAudio();
    for (const track of capture.stream.getAudioTracks()) {
      capture.stream.removeTrack(track);
      track.stop();
    }
    await this.applyNativeChoice(capture, settings);
    if (this.nativeCapture !== capture || capture.closed) {
      for (const track of capture.stream.getAudioTracks()) track.stop();
      if (!this.localStream) this.stopDesktopSystemAudio();
      throw new DOMException('Captura encerrada.', 'AbortError');
    }
    this.goLive(capture.stream);
    this.log('Fonte da transmissão alterada.', 'success');
    return capture.stream;
  }

  async fallbackNativeCapture(err) {
    const capture = this.nativeCapture;
    if (!capture) return;
    if (capture.closed) {
      if (this.isSfu?.()) this.stopScreenShare();
      return;
    }
    const room = this.activeRoomId;
    this.log(`Captura nativa: ${err.message}. Abrindo a captura padrão.`, 'warn');
    if (room && !this.isSfu?.()) {
      const old = this.localStream;
      capture.close();
      for (const peer of this.peers.values()) this.attachLocalTracks(peer);
      try {
        await this.switchScreenShare();
      } catch (captureErr) {
        if (this.localStream === old) this.stopScreenShare();
        this.log(`Captura padrão: ${captureErr.message}`, 'warn');
      }
      return;
    }
    this.stopScreenShare();
    if (!room) return;
    try {
      const stream = await this.captureDisplay();
      if (this.activeRoomId === room && !this.localStream) this.goLive(stream);
      else stream.getTracks().forEach(track => track.stop());
    } catch (captureErr) {
      this.log(`Captura padrão: ${captureErr.message}`, 'warn');
    }
  }

  // "Alterar a transmissão": pick another window/screen without ending the live.
  async switchScreenShare() {
    if (!this.localStream) return this.startScreenShare();
    if (isAndroidApp) return this.shareAndroidScreen();
    const old = this.localStream;
    const native = this.nativeCapture;
    if (native && !native.closed) return this.switchNativeSource(native);
    // A camera through the browser: the next source comes from the native picker again.
    const bridge = window.kscreenDesktop?.nativeVideo;
    const room = this.activeRoomId;
    if (old.kscreenCamera && bridge && room && this.nativeCaptureEnabled) {
      const stream = await this.captureNativeDisplay(bridge, room);
      if (this.localStream !== old || this.activeRoomId !== room) {
        if (!stream.kscreenCamera) {
          const native = this.nativeCapture;
          this.nativeCapture = null;
          native?.close();
        }
        stream.getTracks().forEach(track => track.stop());
        return this.localStream;
      }
      for (const track of old.getTracks()) {
        track.onended = null;
        track.stop();
      }
      this.goLive(stream);
      this.log('Fonte da transmissão alterada.', 'success');
      return stream;
    }
    const stream = await this.captureDisplay({ beforeAudio: () => this.stopDesktopSystemAudio() });
    if (native && this.localStream !== old) {
      stream.getTracks().forEach(track => track.stop());
      return this.localStream;
    }
    this.nativeCapture?.close();
    this.nativeCapture = null;
    if (native) this.onNativeCaptureChange();
    for (const track of old.getTracks()) {
      track.onended = null;
      track.stop();
    }
    this.goLive(stream);
    this.log('Fonte da transmissão alterada.', 'success');
    return stream;
  }

  setCapturePaused(paused) {
    this.captureHidden = !!paused;
    this.capturePaused = this.captureHidden && !!this.localStream;
    const track = this.localStream?.getVideoTracks()[0];
    if (track) track.enabled = !this.capturePaused; // disabled video tracks send black frames
    this.onCapturePaused(this.capturePaused);
  }

  goLive(stream) {
    const [videoTrack] = stream.getVideoTracks();
    if (videoTrack) {
      videoTrack.onended = () => {
        if (this.localStream === stream) this.stopScreenShare();
      };
    }
    this.localStream = stream;
    this.applyShareAudioEnabled();
    this.setCapturePaused(this.captureHidden);
    for (const peer of this.peers.values()) {
      this.attachLocalTracks(peer);
      if (peer.status === 'connected') this.applyVideoEncoding(peer);
    }
    this.broadcast(this.screenStatus());
    this.startPreviews();
    this.onLocalStream(stream);
    this.notifyPeersUpdate();
  }

  // "Compartilhar áudio da transmissão": off sends silence, no renegotiation.
  setShareAudioEnabled(on) {
    this.shareAudioEnabled = !!on;
    this.applyShareAudioEnabled();
    return this.shareAudioEnabled;
  }

  applyShareAudioEnabled() {
    for (const track of this.localStream?.getAudioTracks() || []) track.enabled = this.shareAudioEnabled;
  }

  hasShareAudio() {
    return !!this.localStream?.getAudioTracks().length;
  }

  // kScreen desktop app: the PC's audio arrives as PCM from a native capture that leaves out the
  // app itself (so friends never hear their own voices back) and becomes a normal audio track.
  async attachDesktopSystemAudio(stream) {
    const bridge = window.kscreenDesktop?.systemAudio;
    if (!bridge) return;
    let ctx = null;
    try {
      ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      await ctx.audioWorklet.addModule('/desktop-audio-worklet.js');
      const node = new AudioWorkletNode(ctx, 'kscreen-pcm-player', {
        numberOfInputs: 0,
        outputChannelCount: [2],
        processorOptions: { channels: 2 }
      });
      const dest = ctx.createMediaStreamDestination();
      dest.channelCount = 2;
      node.connect(dest);
      const format = await bridge.start({
        data: (chunk) => {
          // Copy into a fresh buffer we can transfer to the audio thread.
          const copy = new Uint8Array(chunk.byteLength);
          copy.set(chunk);
          node.port.postMessage(copy.buffer, [copy.buffer]);
        },
        ended: () => this.log('A captura de áudio do PC parou.', 'warn')
      });
      if (!format) {
        await ctx.close();
        return;
      }
      await ctx.resume();
      const [track] = dest.stream.getAudioTracks();
      stream.addTrack(track);
      this.desktopAudio = { ctx, stop: () => bridge.stop() };
      this.log('Áudio do PC capturado.', 'success');
    } catch (err) {
      this.log(`Não foi possível capturar o áudio do PC: ${err.message}`, 'warn');
      try { bridge.stop(); } catch { /* ignore */ }
      ctx?.close().catch(() => {});
    }
  }

  stopDesktopSystemAudio() {
    const audio = this.desktopAudio;
    if (!audio) return;
    this.desktopAudio = null;
    try { audio.stop(); } catch { /* app closing */ }
    audio.ctx.close().catch(() => {});
  }

  stopScreenShare() {
    const android = this.androidCapture;
    const pending = this.androidPending;
    this.androidCapture = this.androidPending = null;
    pending?.end(undefined, true);
    android?.end(undefined, true);
    const stream = this.localStream;
    if (!stream) return;
    this.localStream = null;
    const native = this.nativeCapture;
    native?.close();
    this.nativeCapture = null;
    if (native) this.onNativeCaptureChange();
    this.capturePaused = false;
    window.kscreenDesktop?.share?.ended?.();
    this.stopDesktopSystemAudio();
    this.stopPreviews();
    for (const track of stream.getTracks()) {
      track.onended = null;
      track.stop();
    }
    for (const peer of this.peers.values()) this.attachLocalTracks(peer);
    this.broadcast(this.screenStatus());
    this.onScreenShareEnded();
    this.log('Compartilhamento de tela encerrado.');
    this.notifyPeersUpdate();
  }

  // --- MICROPHONE ---

  // Returns the new muted state. The mic is only captured on first unmute.
  async toggleMute() {
    // Once the user unmutes, the mic is theirs: Instant Replay no longer closes it.
    this.micOpenedMuted = false;
    if (!this.micStream) {
      await this.openMic();
      this.isMicMuted = false;
      for (const peer of this.peers.values()) this.attachLocalTracks(peer);
      this.startSpeakingDetector();
      this.log('Microfone ativado.', 'success');
      this.broadcastVoiceState();
      return this.isMicMuted;
    }
    this.isMicMuted = !this.isMicMuted;
    for (const track of this.micStream.getAudioTracks()) track.enabled = !this.isMicMuted;
    this.broadcastVoiceState();
    return this.isMicMuted;
  }

  // Opens the mic WITHOUT unmuting (Instant Replay's "record the mic even muted"). Peers get the
  // track already off (silence, as before), so a later unmute is the usual on/off.
  async openMicMuted() {
    if (this.micStream) return this.micStream;
    await this.openMic();
    for (const track of this.micStream.getAudioTracks()) track.enabled = false;
    this.isMicMuted = true;
    this.micOpenedMuted = true;
    for (const peer of this.peers.values()) this.attachLocalTracks(peer);
    this.startSpeakingDetector();
    return this.micStream;
  }

  // Closes a mic that openMicMuted opened, if the user never unmuted it (Instant Replay stopped
  // or its "even muted" option was turned off). Returns whether it was closed.
  releaseMutedMic() {
    if (!this.micOpenedMuted || !this.micStream || !this.isMicMuted) return false;
    this.micOpenedMuted = false;
    this.stopMic();
    for (const peer of this.peers.values()) this.attachLocalTracks(peer);
    return true;
  }

  // The mic goes through a gain node (input volume). Peers get the gain's output track, which
  // stays the same when the device changes, so switching mics needs no renegotiation.
  async captureMicRaw() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microfone indisponível neste navegador.');
    const id = this.micDeviceId && this.micDeviceId !== 'default' ? this.micDeviceId : null;
    return navigator.mediaDevices.getUserMedia({
      audio: {
        ...(id ? { deviceId: { exact: id } } : {}),
        echoCancellation: this.echoCancellation,
        // Our RNNoise does the noise suppression; stacking the browser's on top muffles voices.
        noiseSuppression: this.noiseSuppression && this.noiseFallback,
        autoGainControl: true
      }
    });
  }

  async openMic() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    // 48 kHz: RNNoise only works at that rate (the browser resamples the mic if needed).
    const ctx = new AudioContextClass({ sampleRate: 48000 });
    const gain = ctx.createGain();
    gain.gain.value = this.micVolume / 100;
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 1;
    gain.connect(dest);
    // Voice detection taps the raw mic (before the input volume) through these:
    // - the RNNoise node, which also reports voice activity; when suppression is off it is
    //   kept out of the audio path and its output goes to a silent sink so it still runs;
    // - an analyser for the fallback detector (RNNoise unavailable).
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    ctx.resume().catch(() => {});
    this.mic = { ctx, gain, dest, sink, analyser, raw: null, source: null, noise: null };
    await this.ensureNoiseNode();
    this.plugMicRaw(await this.captureMicRaw());
    this.micStream = dest.stream;
  }

  // Creates the RNNoise node once per mic context. On failure (old browser, blocked download)
  // the browser's own noise suppression takes over.
  async ensureNoiseNode() {
    const mic = this.mic;
    if (!mic || mic.noise || this.noiseFallback) return mic?.noise || null;
    try {
      const [bytes] = await Promise.all([loadRnnoise(), mic.ctx.audioWorklet.addModule(noiseWorkletUrl)]);
      if (this.mic !== mic) return null;
      mic.noise = new AudioWorkletNode(mic.ctx, 'kscreen-noise-suppressor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { wasm: bytes, strength: this.noiseStrength / 100 }
      });
      mic.noise.port.onmessage = (e) => {
        if (typeof e.data?.speaking === 'boolean') this.voiceActivity = e.data.speaking;
      };
      return mic.noise;
    } catch (err) {
      console.warn('Supressor de ruído indisponível, usando o do navegador:', err);
      this.log('Supressor de ruído indisponível. Usando o do navegador.', 'warn');
      this.noiseFallback = true;
      return null;
    }
  }

  // mic -> [noise suppressor] -> input volume -> what peers receive
  // The RNNoise node always listens to the raw mic (voice detection); it only sits in the
  // audio path while noise suppression is on.
  routeMic() {
    const mic = this.mic;
    if (!mic?.source) return;
    try { mic.source.disconnect(); } catch { /* not connected */ }
    try { mic.noise?.disconnect(); } catch { /* not connected */ }
    mic.source.connect(mic.analyser);
    if (mic.noise) mic.source.connect(mic.noise);
    if (this.noiseSuppression && mic.noise) {
      mic.noise.connect(mic.gain);
    } else {
      mic.source.connect(mic.gain);
      mic.noise?.connect(mic.sink);
    }
  }

  // Applies the voice menu's settings. Echo cancellation (and the fallback suppressor) are
  // capture options, so changing them re-opens the mic; the RNNoise part switches live.
  async setMicProcessing({ noiseSuppression, noiseStrength, echoCancellation } = {}) {
    const before = { ns: this.noiseSuppression && this.noiseFallback, ec: this.echoCancellation };
    if (noiseSuppression !== undefined) this.noiseSuppression = !!noiseSuppression;
    if (noiseStrength !== undefined) this.noiseStrength = Math.max(0, Math.min(100, Number(noiseStrength) || 0));
    if (echoCancellation !== undefined) this.echoCancellation = !!echoCancellation;
    const mic = this.mic;
    if (!mic) return;
    await this.ensureNoiseNode();
    if (this.mic !== mic) return;
    mic.noise?.port.postMessage({ strength: this.noiseStrength / 100 });
    const after = { ns: this.noiseSuppression && this.noiseFallback, ec: this.echoCancellation };
    if (before.ns !== after.ns || before.ec !== after.ec) this.plugMicRaw(await this.captureMicRaw());
    else this.routeMic();
  }

  plugMicRaw(raw) {
    const mic = this.mic;
    if (mic.raw) {
      try { mic.source.disconnect(); } catch { /* not connected */ }
      for (const track of mic.raw.getTracks()) { track.onended = null; track.stop(); }
    }
    mic.raw = raw;
    mic.source = mic.ctx.createMediaStreamSource(raw);
    this.routeMic();
    const [track] = raw.getAudioTracks();
    track.onended = () => {
      if (this.mic?.raw !== raw) return;
      this.stopMic();
      for (const peer of this.peers.values()) this.attachLocalTracks(peer);
      this.broadcastVoiceState();
      this.notifyPeersUpdate();
    };
  }

  async setMicDevice(id) {
    this.micDeviceId = id || 'default';
    if (this.mic) this.plugMicRaw(await this.captureMicRaw());
  }

  setMicVolume(volume) {
    this.micVolume = Math.max(0, Math.min(200, Number(volume) || 0));
    if (this.mic) this.mic.gain.gain.value = this.micVolume / 100;
  }

  // Settings > "Teste do microfone": the same chain the others hear (device, echo cancellation,
  // RNNoise at the current strength, input volume), played back on `sinkId`. Separate from the
  // call's mic, so it works outside a room too. Returns the analyser and a close().
  async openMicTest({ sinkId = '', outputVolume = 100 } = {}) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioContextClass({ sampleRate: 48000 }); // RNNoise needs 48 kHz
    let raw = null;
    let noise = null;
    const close = () => {
      for (const track of raw?.getTracks() || []) track.stop();
      noise?.port.postMessage({ destroy: true });
      ctx.close().catch(() => {});
    };
    try {
      if (sinkId && ctx.setSinkId) await ctx.setSinkId(sinkId).catch(() => {});
      raw = await this.captureMicRaw();
      const source = ctx.createMediaStreamSource(raw);
      const gain = ctx.createGain();
      gain.gain.value = this.micVolume / 100;
      if (this.noiseSuppression && !this.noiseFallback) {
        try {
          const [bytes] = await Promise.all([loadRnnoise(), ctx.audioWorklet.addModule(noiseWorkletUrl)]);
          noise = new AudioWorkletNode(ctx, 'kscreen-noise-suppressor', {
            numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
            processorOptions: { wasm: bytes, strength: this.noiseStrength / 100 }
          });
        } catch { noise = null; }
      }
      if (noise) source.connect(noise).connect(gain);
      else source.connect(gain);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      const out = ctx.createGain();
      out.gain.value = outputVolume / 100;
      gain.connect(analyser);
      gain.connect(out).connect(ctx.destination);
      await ctx.resume().catch(() => {});
      return {
        analyser,
        suppressed: !!noise || (this.noiseSuppression && this.noiseFallback),
        setMicVolume: (v) => { gain.gain.value = v / 100; },
        setOutputVolume: (v) => { out.gain.value = v / 100; },
        setStrength: (v) => noise?.port.postMessage({ strength: v / 100 }),
        close
      };
    } catch (err) {
      close();
      throw err;
    }
  }

  // --- CAMERA ---

  async captureCamera() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Câmera indisponível neste navegador.');
    const id = this.cameraDeviceId && this.cameraDeviceId !== 'default' ? this.cameraDeviceId : null;
    return navigator.mediaDevices.getUserMedia({
      video: { ...(id ? { deviceId: { exact: id } } : {}), width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } }
    });
  }

  // Switches the camera; if it is on, the new one replaces it right away.
  async setCameraDevice(id) {
    this.cameraDeviceId = id || 'default';
    if (!this.cameraStream) return;
    const stream = await this.captureCamera();
    const old = this.cameraStream;
    this.useCameraStream(stream);
    for (const track of old.getTracks()) { track.onended = null; track.stop(); }
  }

  useCameraStream(stream) {
    const [track] = stream.getVideoTracks();
    try { track.contentHint = 'motion'; } catch { /* optional */ }
    track.onended = () => {
      if (this.cameraStream === stream) this.stopCamera();
    };
    this.cameraStream = stream;
    for (const peer of this.peers.values()) this.attachLocalTracks(peer);
    this.notifyPeersUpdate();
  }

  // Returns whether the camera is now on. Turning it off releases the device (camera light goes off).
  async toggleCamera() {
    if (this.cameraStream) {
      this.stopCamera();
      return false;
    }
    const stream = await this.captureCamera();
    this.useCameraStream(stream);
    this.log('Câmera ligada.', 'success');
    this.broadcastVoiceState();
    return true;
  }

  stopCamera() {
    const stream = this.cameraStream;
    if (!stream) return;
    this.cameraStream = null;
    for (const track of stream.getTracks()) {
      track.onended = null;
      track.stop();
    }
    for (const peer of this.peers.values()) this.attachLocalTracks(peer);
    this.log('Câmera desligada.');
    this.broadcastVoiceState();
  }

  setDeafened(deafened) {
    this.isDeafened = !!deafened;
    this.broadcastVoiceState();
  }

  voiceState() {
    return { type: 'voice_state', micMuted: this.isMicMuted, deafened: this.isDeafened, speaking: this.isSpeaking, camera: !!this.cameraStream };
  }

  broadcastVoiceState() {
    if (this.isMicMuted) this.isSpeaking = false;
    this.broadcast(this.voiceState());
    this.onVoiceStateChange('local');
  }

  // Each client detects its OWN voice and tells the others, so the "speaking" ring
  // works even where the listener's audio is still blocked by autoplay rules.
  //
  // Like Discord, it looks for a VOICE, not for a volume above a fixed line (which missed
  // quiet voices and quiet mics): RNNoise's voice-activity estimate, measured on the raw mic so
  // the input volume doesn't matter (see noise-worklet.js). Without RNNoise, a level detector
  // that follows each person's background noise takes over: speech is whatever stands clearly
  // above their own noise floor.
  startSpeakingDetector() {
    this.stopSpeakingDetector();
    const mic = this.mic;
    if (!mic) return;
    const samples = new Float32Array(mic.analyser.fftSize);
    // Background noise of this mic: the quiet end (10th percentile) of the last 3 s of readings.
    const history = new Float32Array(60).fill(-100);
    let historyIndex = 0;
    let lastVoice = 0;
    const timer = setInterval(() => {
      if (this.mic !== mic) return;
      if (mic.ctx.state === 'suspended') mic.ctx.resume().catch(() => {});
      // Muted means silent, whatever else touched the track (LiveKit re-enables tracks it wraps).
      for (const track of this.micStream?.getAudioTracks() || []) {
        if (track.enabled === this.isMicMuted) {
          track.enabled = !this.isMicMuted;
          if (this.isMicMuted) this.log('Microfone religado por fora enquanto mutado; silenciado de novo.', 'warn');
        }
      }
      let voice;
      if (mic.noise) {
        voice = this.voiceActivity;
      } else {
        mic.analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const value of samples) sum += value * value;
        const db = 10 * Math.log10(sum / samples.length + 1e-12);
        history[historyIndex] = db;
        historyIndex = (historyIndex + 1) % history.length;
        const floor = Float32Array.from(history).sort()[6];
        // Speech stands clearly above that background (speech has pauses, so the background
        // estimate stays on the noise, not on the voice).
        if (db > Math.max(floor + 8, -72)) lastVoice = performance.now();
        voice = performance.now() - lastVoice < 300;
      }
      const speaking = !this.isMicMuted && !!voice;
      if (speaking !== this.isSpeaking) {
        this.isSpeaking = speaking;
        this.broadcastVoiceState();
      }
    }, 50);
    this.speakingDetector = { timer };
  }

  stopSpeakingDetector() {
    if (!this.speakingDetector) return;
    clearInterval(this.speakingDetector.timer);
    this.speakingDetector = null;
    this.isSpeaking = false;
    this.voiceActivity = false;
  }

  stopMic() {
    if (!this.micStream) return;
    for (const stream of [this.micStream, this.mic?.raw]) {
      for (const track of stream?.getTracks() || []) {
        track.onended = null;
        track.stop();
      }
    }
    this.mic?.noise?.port.postMessage({ destroy: true });
    this.mic?.ctx.close().catch(() => {});
    this.mic = null;
    this.micStream = null;
    this.isMicMuted = true;
    this.micOpenedMuted = false;
    this.stopSpeakingDetector();
  }

  restartIce() {
    for (const peer of this.peers.values()) {
      peer.iceRestarts = 0;
      try { peer.pc.restartIce(); } catch { /* closed */ }
    }
    this.log('Renovando rotas ICE com todos os participantes...');
  }

  // --- TELEMETRY ---

  startStatsMonitoring() {
    this.stopStatsMonitoring();

    this.pingInterval = setInterval(() => {
      this.broadcast({ type: 'ping', timestamp: performance.now() });
    }, 2000);

    this.statsInterval = setInterval(async () => {
      for (const peer of this.peers.values()) {
        if (!peer.pc || peer.pc.connectionState !== 'connected') continue;
        try {
          const report = await peer.pc.getStats();
          let pair = null;
          report.forEach(item => {
            if (item.type === 'transport' && item.selectedCandidatePairId) pair = report.get(item.selectedCandidatePairId);
          });
          if (!pair) {
            report.forEach(item => {
              if (item.type === 'candidate-pair' && item.nominated && item.state === 'succeeded') pair = item;
            });
          }
          if (!pair) continue;
          const local = report.get(pair.localCandidateId) || {};
          const remote = report.get(pair.remoteCandidateId) || {};
          const address = `${local.address || local.ip || ''}${remote.address || remote.ip || ''}`;
          const isIpv6 = address.includes(':');
          // relayProtocol only exists on candidates allocated on a TURN server. Chrome can report
          // such a candidate as "prflx" (when a check found that address before the relay
          // candidate was gathered), so candidateType alone misses connections that do go
          // through the TURN.
          const isRelay = local.candidateType === 'relay' || remote.candidateType === 'relay' || !!local.relayProtocol;
          const isLan = local.candidateType === 'host' && remote.candidateType === 'host';

          let connectionShort = isIpv6 ? 'P2P IPv6' : 'P2P IPv4';
          let connectionName = 'P2P direto (STUN)';
          if (isRelay) {
            connectionShort = 'Relay TURN';
            connectionName = 'Via servidor TURN';
          } else if (isLan) {
            connectionShort = 'Rede local';
            connectionName = 'P2P direto na rede local';
          } else if (isIpv6) {
            connectionName = 'P2P direto (IPv6)';
          }

          peer.stats = {
            ...peer.stats,
            routeKnown: true,
            rttMs: typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : peer.stats.rttMs,
            isIpv6,
            isRelay,
            connectionShort,
            connectionName,
            protocol: (local.protocol || 'udp').toUpperCase(),
            // What is actually flowing, to tell bandwidth ramp-up apart from CPU/network limits
            sending: this.localStream ? this.videoFlow(report, 'outbound-rtp', peer.stats.sending) : null,
            receiving: peer.isStreaming ? this.videoFlow(report, 'inbound-rtp', peer.stats.receiving) : null
          };
          this.checkVideoHealth(peer);
        } catch { /* closed during getStats */ }
      }
      if (this.localStream) {
        this.tuneDegradation([...this.peers.values()].map(p => p.stats?.sending).find(Boolean));
        for (const peer of this.peers.values()) {
          if (this.keyframeOwed(peer, peer.stats?.sending)) this.forceKeyframe(peer);
        }
        for (const peer of this.peers.values()) await this.syncDegradation(peer.transceivers?.video?.sender);
      }
      this.notifyPeersUpdate();
    }, 2000);
  }

  stopStatsMonitoring() {
    clearInterval(this.pingInterval);
    clearInterval(this.statsInterval);
    this.pingInterval = null;
    this.statsInterval = null;
  }

  videoFlow(report, type, previous) {
    let rtp = null;
    // Several video streams can exist (camera, simulcast layers): the one carrying the most is
    // the screen.
    const bytesOf = (item) => (type === 'outbound-rtp' ? item.bytesSent : item.bytesReceived) || 0;
    report.forEach(item => {
      if (item.type === type && (item.kind ?? item.mediaType) === 'video' && (!rtp || bytesOf(item) > bytesOf(rtp))) rtp = item;
    });
    if (!rtp) return null;
    const bytes = type === 'outbound-rtp' ? rtp.bytesSent : rtp.bytesReceived;
    const kbps = previous && bytes >= previous.bytes && rtp.timestamp > previous.time
      ? Math.round((bytes - previous.bytes) * 8 / (rtp.timestamp - previous.time))
      : null;
    const { raw, diag } = this.videoDiagnostics(report, type, rtp, previous);
    return {
      raw,
      diag,
      bytes,
      time: rtp.timestamp,
      kbps,
      width: rtp.frameWidth || null,
      height: rtp.frameHeight || null,
      fps: typeof rtp.framesPerSecond === 'number' ? Math.round(rtp.framesPerSecond) : null,
      // "bandwidth" | "cpu" | "none" (sender only)
      limitation: rtp.qualityLimitationReason || null,
      // Receiver only: frames that arrived vs. frames the decoder turned into images. Arriving
      // but not decoded = black screen with the network fine (see checkVideoHealth).
      framesReceived: rtp.framesReceived ?? null,
      framesDecoded: rtp.framesDecoded ?? null,
      keyFramesDecoded: rtp.keyFramesDecoded ?? null,
      decoder: rtp.decoderImplementation || rtp.encoderImplementation || null,
      codec: report.get?.(rtp.codecId)?.mimeType?.replace(/^video\//i, '') || null
    };
  }

  // Numbers that tell the causes of a bad stream apart, measured over the last stats interval:
  // capture FPS vs. encoded FPS (capture/copy bottleneck vs. encoder), GPU or software encoder,
  // time per frame, share of time limited by CPU/network, loss, retransmissions and keyframe
  // requests, and the bandwidth WebRTC thinks it has.
  videoDiagnostics(report, type, rtp, previous) {
    const get = (id) => (id ? report.get?.(id) : null);
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const prev = previous?.raw || null;
    const delta = (key) => (prev && num(raw[key]) != null && num(prev[key]) != null && raw[key] >= prev[key] ? raw[key] - prev[key] : null);
    const perFrame = (timeKey, framesKey) => {
      const t = delta(timeKey);
      const f = delta(framesKey);
      return t != null && f ? Math.round(t / f * 10000) / 10 : null;
    };
    const transport = get(rtp.transportId);
    const pair = get(transport?.selectedCandidatePairId);
    const raw = { nack: num(rtp.nackCount), pli: num(rtp.pliCount) };
    const diag = {};

    if (type === 'outbound-rtp') {
      const source = get(rtp.mediaSourceId);
      const remote = [...(report.values?.() || [])].find(s => s.type === 'remote-inbound-rtp' && s.localId === rtp.id);
      Object.assign(raw, {
        framesEncoded: num(rtp.framesEncoded),
        keyFrames: num(rtp.keyFramesEncoded),
        encodeTime: num(rtp.totalEncodeTime),
        retransmitted: num(rtp.retransmittedBytesSent),
        bytes: num(rtp.bytesSent),
        limits: { ...(rtp.qualityLimitationDurations || {}) }
      });
      diag.captureFps = num(source?.framesPerSecond) != null ? Math.round(source.framesPerSecond) : null;
      diag.hardware = typeof rtp.powerEfficientEncoder === 'boolean' ? rtp.powerEfficientEncoder : null;
      diag.encodeMs = perFrame('encodeTime', 'framesEncoded');
      diag.targetKbps = num(rtp.targetBitrate) != null ? Math.round(rtp.targetBitrate / 1000) : null;
      diag.availableKbps = num(pair?.availableOutgoingBitrate) != null ? Math.round(pair.availableOutgoingBitrate / 1000) : null;
      diag.lossPct = num(remote?.fractionLost) != null ? Math.round(remote.fractionLost * 1000) / 10 : null;
      const sent = delta('bytes');
      const again = delta('retransmitted');
      diag.retransmitPct = sent && again != null ? Math.round(again / sent * 1000) / 10 : null;
      // Share of the interval spent limited by CPU / network (the "limitation" field is only "now").
      if (prev?.limits) {
        const spent = {};
        let total = 0;
        for (const [reason, seconds] of Object.entries(raw.limits)) {
          const d = Math.max(0, seconds - (prev.limits[reason] || 0));
          spent[reason] = d;
          total += d;
        }
        if (total > 0) {
          diag.cpuPct = Math.round((spent.cpu || 0) / total * 100);
          diag.bandwidthPct = Math.round((spent.bandwidth || 0) / total * 100);
        }
      }
    } else {
      Object.assign(raw, {
        framesDecoded: num(rtp.framesDecoded),
        decodeTime: num(rtp.totalDecodeTime),
        framesDropped: num(rtp.framesDropped),
        packetsLost: num(rtp.packetsLost),
        packetsReceived: num(rtp.packetsReceived),
        jbDelay: num(rtp.jitterBufferDelay),
        jbCount: num(rtp.jitterBufferEmittedCount),
        freezes: num(rtp.freezeCount)
      });
      diag.hardware = typeof rtp.powerEfficientDecoder === 'boolean' ? rtp.powerEfficientDecoder : null;
      diag.decodeMs = perFrame('decodeTime', 'framesDecoded');
      diag.bufferMs = perFrame('jbDelay', 'jbCount');
      diag.dropped = delta('framesDropped');
      diag.freezes = delta('freezes');
      const lost = delta('packetsLost');
      const got = delta('packetsReceived');
      diag.lossPct = lost != null && got != null && lost + got > 0 ? Math.round(lost / (lost + got) * 1000) / 10 : null;
    }
    diag.nack = delta('nack');
    diag.pli = delta('pli');
    diag.rttMs = num(pair?.currentRoundTripTime) != null ? Math.round(pair.currentRoundTripTime * 1000) : null;
    return { raw, diag };
  }

  // "Estatísticas para nerds": the stats reports of the stream we watch from this person (video and
  // stream audio). Mesh: the receivers' own reports. The SFU overrides this.
  async nerdReports(peer) {
    const t = peer.transceivers;
    const get = async (receiver) => {
      try { return receiver ? await receiver.getStats() : null; } catch { return null; }
    };
    return { video: await get(t?.video?.receiver), audio: await get(t?.screenAudio?.receiver), route: peer.stats?.isRelay ? 'TURN' : 'P2P' };
  }

  // Everything about the watched stream, measured since the previous call, without anything that
  // identifies the network (no IP, port or ICE credentials: only the candidate types).
  async nerdStats(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return null;
    const { video, audio, route, layer } = await this.nerdReports(peer);
    const prev = peer.nerdPrev || {};
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const find = (report, type, kind) => {
      let best = null;
      report?.forEach(s => {
        if (s.type === type && (s.kind ?? s.mediaType) === kind && (!best || (s.bytesReceived || 0) > (best.bytesReceived || 0))) best = s;
      });
      return best;
    };
    const delta = (cur, old, key) => (old && num(cur?.[key]) != null && num(old[key]) != null && cur[key] >= old[key] ? cur[key] - old[key] : null);
    const rate = (cur, old) => {
      const bytes = delta(cur, old, 'bytesReceived');
      const ms = cur && old ? cur.timestamp - old.timestamp : 0;
      return bytes != null && ms > 0 ? Math.round(bytes * 8 / ms) : null;
    };
    const perUnit = (cur, old, timeKey, countKey, scale = 1000) => {
      const t = delta(cur, old, timeKey);
      const n = delta(cur, old, countKey);
      return t != null && n ? Math.round(t / n * scale * 10) / 10 : null;
    };
    const lossPct = (cur, old) => {
      const lost = delta(cur, old, 'packetsLost');
      const got = delta(cur, old, 'packetsReceived');
      return lost != null && got != null && lost + got > 0 ? Math.round(lost / (lost + got) * 1000) / 10 : null;
    };
    const codecOf = (report, rtp) => {
      const c = rtp?.codecId && report.get?.(rtp.codecId);
      if (!c) return null;
      const profile = /profile-level-id=([0-9a-f]{6})/i.exec(c.sdpFmtpLine || '')?.[1];
      return [c.mimeType?.replace(/^(video|audio)\//i, ''), profile && `perfil ${profile}`, c.channels > 1 && `${c.channels} canais`, c.clockRate && `${c.clockRate / 1000} kHz`]
        .filter(Boolean).join(' · ');
    };

    const v = find(video, 'inbound-rtp', 'video');
    const a = find(audio, 'inbound-rtp', 'audio');
    const vo = prev.video;
    const ao = prev.audio;
    peer.nerdPrev = { video: v && { ...v }, audio: a && { ...a } };

    // The connection the video arrives on: protocol and candidate types only.
    let connection = null;
    const report = video || audio;
    if (report) {
      let pair = null;
      report.forEach(s => {
        if (s.type === 'transport' && s.selectedCandidatePairId) pair = report.get(s.selectedCandidatePairId) || pair;
      });
      if (!pair) report.forEach(s => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
      const local = pair && report.get(pair.localCandidateId);
      const remote = pair && report.get(pair.remoteCandidateId);
      connection = {
        route,
        layer: layer || null,
        protocol: (local?.relayProtocol || local?.protocol || '').toUpperCase() || null,
        candidates: local && remote ? `${local.candidateType} → ${remote.candidateType}` : null,
        ipv6: local?.address ? local.address.includes(':') : null,
        rttMs: num(pair?.currentRoundTripTime) != null ? Math.round(pair.currentRoundTripTime * 1000) : null,
        incomingKbps: num(pair?.availableIncomingBitrate) != null ? Math.round(pair.availableIncomingBitrate / 1000) : null
      };
    }

    return {
      native: peer.screenNative ?? null,
      video: v && {
        codec: codecOf(video, v),
        width: v.frameWidth || null,
        height: v.frameHeight || null,
        fps: num(v.framesPerSecond) != null ? Math.round(v.framesPerSecond) : null,
        kbps: rate(v, vo),
        decoder: v.decoderImplementation || null,
        hardware: typeof v.powerEfficientDecoder === 'boolean' ? v.powerEfficientDecoder : null,
        decodeMs: perUnit(v, vo, 'totalDecodeTime', 'framesDecoded'),
        bufferMs: perUnit(v, vo, 'jitterBufferDelay', 'jitterBufferEmittedCount'),
        bufferTargetMs: perUnit(v, vo, 'jitterBufferTargetDelay', 'jitterBufferEmittedCount'),
        qp: (() => { const q = delta(v, vo, 'qpSum'); const f = delta(v, vo, 'framesDecoded'); return q != null && f ? Math.round(q / f) : null; })(),
        jitterMs: num(v.jitter) != null ? Math.round(v.jitter * 1000) : null,
        lossPct: lossPct(v, vo),
        packetsLost: num(v.packetsLost),
        framesDecoded: num(v.framesDecoded),
        framesDropped: num(v.framesDropped),
        keyFrames: num(v.keyFramesDecoded),
        freezes: num(v.freezeCount),
        freezeSeconds: num(v.totalFreezesDuration) != null ? Math.round(v.totalFreezesDuration * 10) / 10 : null,
        nack: num(v.nackCount),
        pli: num(v.pliCount)
      },
      audio: a && {
        codec: codecOf(audio, a),
        kbps: rate(a, ao),
        bufferMs: perUnit(a, ao, 'jitterBufferDelay', 'jitterBufferEmittedCount'),
        jitterMs: num(a.jitter) != null ? Math.round(a.jitter * 1000) : null,
        lossPct: lossPct(a, ao),
        concealedPct: (() => { const c = delta(a, ao, 'concealedSamples'); const t = delta(a, ao, 'totalSamplesReceived'); return c != null && t ? Math.round(c / t * 1000) / 10 : null; })(),
        level: num(a.audioLevel) != null ? Math.round(a.audioLevel * 100) : null
      },
      connection
    };
  }

  // Black screen while watching: frames reach us but the decoder shows none, or nothing was ever
  // decoded. Happened with H.264 at high resolutions (480p fixed it: a fresh stream). Logs why
  // and asks for a fresh stream (new keyframe); see healVideo.
  checkVideoHealth(peer) {
    const flow = peer.stats?.receiving;
    const health = peer.videoHealth ||= { since: 0, tries: 0, lastReceived: null, lastDecoded: null, watchedAt: 0, okSince: 0 };
    if (!this.watching.has(peer.id) || !peer.isStreaming || peer.codecMissing || peer.status !== 'connected' || !flow || flow.framesDecoded == null) {
      Object.assign(health, { since: 0, lastReceived: null, lastDecoded: null, watchedAt: 0 });
      return;
    }
    const now = Date.now();
    health.watchedAt ||= now;
    const received = flow.framesReceived ?? 0;
    const decoded = flow.framesDecoded;
    const newReceived = health.lastReceived == null ? 0 : received - health.lastReceived;
    const newDecoded = health.lastDecoded == null ? 0 : decoded - health.lastDecoded;
    health.lastReceived = received;
    health.lastDecoded = decoded;
    // Frames arriving but none decoded, or watching for a while and never a single frame.
    const stuck = (newReceived > 0 && newDecoded === 0) || (decoded === 0 && now - health.watchedAt > 6000);
    if (!stuck) {
      health.since = 0;
      if (newDecoded > 0) {
        health.okSince ||= now;
        if (now - health.okSince > 30000 && health.tries) {
          health.tries = 0;
          this.videoRecovered(peer);
        }
      }
      return;
    }
    // Starting to watch, or the room just moved between P2P and the SFU: the first keyframe can
    // take a few seconds (more with loss). That is not a black screen yet.
    if (now - health.watchedAt < VIDEO_HEALTH_GRACE_MS) return;
    health.okSince = 0;
    health.since ||= now;
    if (now - health.since < 4000) return;
    health.since = now;
    health.tries++;
    const what = newReceived > 0 ? `chegam ${newReceived} quadros mas nenhum é decodificado` : 'nenhum quadro chegou';
    this.log(`Tela preta na transmissão de "${peer.name}": ${what} (${flow.codec || '?'} ${flow.width || '?'}×${flow.height || '?'}, decodificador ${flow.decoder || '?'}, ${flow.kbps ?? '?'} kbps). Recuperando (${health.tries})...`, 'warn');
    this.healVideo(peer, health.tries, flow);
  }

  // The picture has been fine for a while after a recovery (the SFU restores its quality here).
  videoRecovered() {}

  // Mesh black screen (frames arrive but nothing decodes, or nothing arrives). Stopping and
  // resuming watching, as before, sends NO new keyframe (measured: keyFramesDecoded unchanged), so
  // a stuck decoder stayed stuck and the streamer saw the viewer leave and come back forever.
  // Now, step by step:
  //   1-2: ask the streamer for a keyframe (it restarts the encoder for this connection only);
  //   3:   stop using the codec that fails here (H.264 hardware decoders that reject a stream):
  //        renegotiate without it (plain SDP, works with older streamers too), at up to 720p;
  //   4+:  keyframes again.
  // Streamers without videoFix (older versions) get the old stop/resume.
  healVideo(peer, tries = 1, flow = null) {
    if (!this.watching.has(peer.id)) return;
    if (tries === 3 && this.fallbackCodec(peer, flow?.codec)) {
      this.askVideoFix(peer, 'limit', flow, { height: 720 });
      return;
    }
    if (this.askVideoFix(peer, 'keyframe', flow)) return;
    this.watching.delete(peer.id);
    this.broadcastWatching();
    setTimeout(() => {
      if (this.peers.get(peer.id) !== peer || !peer.isStreaming) return;
      this.watching.add(peer.id);
      this.broadcastWatching();
      this.notifyPeersUpdate();
    }, 800);
  }

  // What the streamer's log shows about our black screen. No network details.
  videoFixInfo(flow) {
    if (!flow) return null;
    return {
      codec: flow.codec || null,
      width: flow.width || null,
      height: flow.height || null,
      decoder: flow.decoder || null,
      received: flow.framesReceived ?? null,
      decoded: flow.framesDecoded ?? null,
      device: navigator.userAgentData?.mobile ? 'mobile' : /Android|iPhone|iPad/i.test(navigator.userAgent) ? 'mobile' : 'desktop',
      app: !!window.kscreenDesktop
    };
  }

  // Returns whether the streamer understands it (caps) and it was sent.
  askVideoFix(peer, action, flow, extra = {}) {
    if (!peer.canVideoFix || peer.dc?.readyState !== 'open') return false;
    this.sendTo(peer, { type: 'video_fix', action, info: this.videoFixInfo(flow), ...extra });
    return true;
  }

  // Our decoder can't show this codec from them: take it out of this connection and renegotiate.
  // Their encoder for us then uses the next one we offer (VP8 first: every browser decodes it in
  // software). Once per connection; the others keep their codec.
  fallbackCodec(peer, codec) {
    const transceiver = peer.transceivers?.video;
    const bad = String(codec || '').toLowerCase();
    if (!bad || peer.codecFallback || !transceiver?.setCodecPreferences || !peer.pc) return false;
    let codecs;
    try {
      codecs = RTCRtpReceiver.getCapabilities?.('video')?.codecs;
    } catch { /* old browser */ }
    if (!codecs?.length) return false;
    const media = (c) => !/^video\/(rtx|red|ulpfec|flexfec-03)$/i.test(c.mimeType);
    const keep = codecs.filter(c => c.mimeType.toLowerCase() !== `video/${bad}`);
    const rank = (c) => ['video/vp8', 'video/vp9', 'video/av1', 'video/h264', 'video/h265'].indexOf(c.mimeType.toLowerCase());
    const ordered = [...keep.filter(media).sort((a, b) => (rank(a) < 0 ? 99 : rank(a)) - (rank(b) < 0 ? 99 : rank(b))), ...keep.filter(c => !media(c))];
    if (!ordered.some(media)) return false;
    try {
      transceiver.setCodecPreferences(ordered);
    } catch (err) {
      this.log(`Não deu para trocar o codec com "${peer.name}": ${err.message}`, 'warn');
      return false;
    }
    peer.codecFallback = bad;
    this.log(`O decodificador daqui não mostra ${codec} de "${peer.name}": trocando de codec só nesta conexão.`, 'warn');
    peer.pc.onnegotiationneeded?.();
    return true;
  }

  // A viewer's black-screen recovery (their healVideo). Logged here, where the streamer looks.
  handleVideoFix(peer, msg) {
    const i = msg.info && typeof msg.info === 'object' ? msg.info : {};
    const size = i.width ? `${i.width}×${i.height}` : '?';
    const where = [i.device === 'mobile' ? 'celular' : i.device === 'desktop' ? 'computador' : null, i.app ? 'app' : 'site'].filter(Boolean).join(', ');
    const what = `${String(i.codec || '?').slice(0, 12)} ${size}, decodificador ${String(i.decoder || '?').slice(0, 40)}, ${Number(i.received) || 0} quadros recebidos e ${Number(i.decoded) || 0} decodificados`;
    const action = msg.action === 'limit' ? `limitando a transmissão para essa pessoa a ${Number(msg.height) || 720}p`
      : msg.action === 'keyframe' ? 'enviando um quadro completo novo' : 'servidor de mídia recuperando';
    this.log(`Tela preta em "${peer.name}" (${where}): ${what}. ${action[0].toUpperCase()}${action.slice(1)}.`, 'warn');
    if (peer.virtual || !this.localStream) return; // media server: the viewer re-subscribes itself
    if (msg.action === 'keyframe') this.forceKeyframe(peer);
    else if (msg.action === 'limit') {
      const h = Math.round(Number(msg.height));
      peer.videoLimit = h >= 240 && h <= 2160 ? h : 720;
      this.applyVideoEncoding(peer);
      this.forceKeyframe(peer);
    }
  }

  // Keyframe watchdog (streamer side, any viewer version, mesh and SFU). A receiver that can't
  // decode (lost packet of a keyframe, joined mid-stream) asks for a keyframe with an RTCP PLI.
  // The GPU encoders don't answer it: measured 5 PLIs with the keyframe count stuck at 3, and a
  // viewer ("Fatal", 3440×1440) with 829 frames received and 0 decoded, black until a forced
  // keyframe. So: PLIs arrived since the last round but no keyframe left -> force one. Given the
  // flow measured this round (videoFlow), returns whether a keyframe is owed.
  keyframeOwed(holder, flow) {
    const pli = flow?.raw?.pli;
    const keys = flow?.raw?.keyFrames;
    if (pli == null || keys == null) return false;
    const last = holder.keyWatch;
    holder.keyWatch = { pli, keys, at: last?.at || 0 };
    if (!last || pli <= last.pli || keys > last.keys) return false;
    const now = Date.now();
    if (now - holder.keyWatch.at < 1500) return false; // the one we forced is still on its way
    holder.keyWatch.at = now;
    if (!holder.keyWatchLogged) {
      holder.keyWatchLogged = true;
      this.log(`O encoder não respondeu a um pedido de quadro completo${holder.name ? ` de "${holder.name}"` : ''}: enviando um novo à força (e daqui em diante, sempre que preciso).`, 'warn');
    }
    return true;
  }

  // Restarts our encoder for this one connection: the next frame is a full keyframe (with the
  // codec headers), which a decoder that lost track can start from. Measured: +1 keyframe sent
  // and decoded right away; waiting for the receiver's own PLI did not bring one.
  async forceKeyframe(peer) {
    const sender = peer.transceivers?.video?.sender;
    if (!sender?.track || peer.forcingKeyframe) return;
    peer.forcingKeyframe = true;
    try {
      let params = sender.getParameters();
      if (!params?.encodings?.length) return;
      params.encodings[0].active = false;
      await sender.setParameters(params);
      await new Promise(r => setTimeout(r, 120));
      params = sender.getParameters();
      params.encodings[0].active = true;
      await sender.setParameters(params);
    } catch { /* renegotiating or closed: the next request tries again */ } finally {
      peer.forcingKeyframe = false;
    }
  }

  // The route each connection actually uses (from the selected ICE pair), sent with the poll so
  // the admin panel can say P2P or TURN for every room: "p_abc.p,p_def.t" (p = P2P, t = TURN).
  // Only the browser knows this; the TURN server also sees relays that are merely reserved.
  routeReport() {
    const parts = [];
    for (const peer of this.peers.values()) {
      if (peer.pc?.connectionState === 'connected' && peer.stats.routeKnown) parts.push(`${peer.id}.${peer.stats.isRelay ? 't' : 'p'}`);
    }
    return parts.join(',');
  }

  getPeersSummary() {
    return [...this.peers.values()].map(p => ({
      id: p.id,
      name: p.name,
      avatarUrl: p.avatarUrl,
      status: p.status,
      isStreaming: p.isStreaming,
      pingMs: p.stats.pingMs || p.stats.rttMs,
      isIpv6: p.stats.isIpv6,
      isRelay: p.stats.isRelay,
      // How this connection travels: P2P direct, TURN relay or the media server (SFU).
      route: p.virtual ? 'SFU' : p.stats.isRelay ? 'TURN' : 'P2P',
      connectionShort: p.stats.connectionShort,
      connectionName: p.stats.connectionName,
      protocol: p.stats.protocol,
      sending: p.stats.sending || null,
      receiving: p.stats.receiving || null
    }));
  }

  notifyPeersUpdate() {
    this.onPeersUpdate(this.getPeersSummary());
  }

  // --- DISCONNECT & TEARDOWN ---

  sendLeaveBeacon() {
    if (!this.activeRoomId) return;
    const body = JSON.stringify({ roomId: this.activeRoomId, peerId: this.myPeerId });
    try {
      navigator.sendBeacon?.('/api/room/leave', new Blob([body], { type: 'application/json' }));
    } catch { /* best effort */ }
  }

  disconnect({ quiet = false } = {}) {
    const wasInRoom = !!this.activeRoomId;
    this.session = null;
    this.stopStatsMonitoring();
    this.broadcast({ type: 'bye' });
    this.stopScreenShare();
    this.stopMic();
    this.stopCamera();

    if (wasInRoom) {
      fetch('/api/room/leave', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // final: left on purpose (not a reload/closed tab), so an empty room can go right away.
        body: JSON.stringify({ roomId: this.activeRoomId, peerId: this.myPeerId, final: true }),
        keepalive: true
      }).catch(() => {});
    }

    for (const id of [...this.peers.keys()]) this.removePeer(id);
    for (const id of [...this.screenAudioLinks.keys()]) this.closeScreenAudio(id);
    this.watching.clear();
    this.roster.clear();
    this.orphanedCandidates.clear();
    this.outbox.clear();
    this.activeRoomId = null;
    this.roomJoined = false;
    this.setStatus('closed');
    this.notifyPeersUpdate();
    if (wasInRoom && !quiet) this.log('Desconectado da sala.');
  }

  leaveRoom() {
    this.disconnect();
  }
}
