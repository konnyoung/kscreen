// "Tocando agora" card, the same as the original Kennyy's (services/nowplaying_card.py):
// background, rounded cover, title in white and artist in pink (K2D Bold), the site at the
// bottom and the source icon tinted pink in the top-right corner. Authored at 3120×784 and drawn
// at half size (1560×392), WebP.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';

const asset = (path) => fileURLToPath(new URL(`../assets/${path}`, import.meta.url));
const SCALE = 0.5;
const px = (v) => Math.max(1, Math.round(v * SCALE));

const CARD_W = px(3120);
const CARD_H = px(784);
const ACCENT = '#F53F5F';
const THUMB_X = px(120);
const THUMB_Y = px(120);
const THUMB_SIZE = px(544);
const THUMB_RADIUS = px(32);
const TEXT_X = px(720);
const TITLE_Y = px(120);
const ARTIST_Y = px(290);
const ICON_X = px(2804);
const ICON_Y = px(120);
const ICON_SIZE = px(120);
const MAX_TEXT_W = ICON_X - TEXT_X - px(100);
const TITLE_PX = px(154);
const ARTIST_PX = px(90);
const WEBSITE_PX = px(72);
// Below this horizontal squeeze the text is cut with "…" instead.
const MIN_SQUEEZE = 0.6;

const SOURCE_ICONS = {
  youtube: 'https://cdn.discordapp.com/emojis/1483286021297672315.webp',
  ytmusic: 'https://cdn.discordapp.com/emojis/1446620983267037395.webp',
  spotify: 'https://cdn.discordapp.com/emojis/1446621523631931423.webp',
  deezer: 'https://cdn.discordapp.com/emojis/1483286023604670674.webp',
  applemusic: 'https://cdn.discordapp.com/emojis/1483286022401036408.webp',
  soundcloud: 'https://cdn.discordapp.com/emojis/1483286020005826660.webp',
  twitch: 'https://cdn.discordapp.com/emojis/1483286084514484286.webp'
};

GlobalFonts.registerFromPath(asset('fonts/K2D-Bold.ttf'), 'K2D');
// Japanese, Korean and Chinese titles: the original uses Noto Sans CJK JP Bold. Any CJK font the
// system has also works (the canvas falls back per character along the family list).
const cjk = process.env.CARD_CJK_FONT?.trim();
if (cjk && existsSync(cjk)) GlobalFonts.registerFromPath(cjk, 'KennyyCJK');
const font = (size) => `bold ${size}px K2D, KennyyCJK, "Noto Sans CJK JP", "Noto Sans JP", sans-serif`;

let background = null;
const icons = new Map();

async function fetchImage(url) {
  if (!url) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    return await loadImage(Buffer.from(await res.arrayBuffer()));
  } catch {
    return null;
  }
}

export function detectSource(sourceName, uri) {
  const src = String(sourceName || '').toLowerCase();
  const url = String(uri || '').toLowerCase();
  const has = (s) => src.includes(s) || url.includes(s);
  if (has('music.youtube') || has('ytm')) return 'ytmusic';
  if (has('youtube') || has('youtu.be')) return 'youtube';
  if (has('deezer')) return 'deezer';
  if (has('spotify')) return 'spotify';
  if (has('apple')) return 'applemusic';
  if (has('soundcloud')) return 'soundcloud';
  if (has('twitch')) return 'twitch';
  return null;
}

async function sourceIcon(key) {
  if (!key || !SOURCE_ICONS[key]) return null;
  if (!icons.has(key)) {
    const img = await fetchImage(SOURCE_ICONS[key]);
    if (!img) return null;
    // Tinted pink, alpha kept.
    const c = createCanvas(ICON_SIZE, ICON_SIZE);
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, ICON_SIZE, ICON_SIZE);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = ACCENT;
    ctx.fillRect(0, 0, ICON_SIZE, ICON_SIZE);
    icons.set(key, c);
  }
  return icons.get(key);
}

// Fits at full width, squeezed down to 60%, or cut with "…" at 60%.
function fit(ctx, text, max) {
  if (!text) return { text: '', scale: 1 };
  const width = ctx.measureText(text).width;
  if (width <= max) return { text, scale: 1 };
  if (max / width >= MIN_SQUEEZE) return { text, scale: max / width };
  const target = max / MIN_SQUEEZE;
  let cut = text;
  while (cut.length > 1) {
    cut = cut.slice(0, -1);
    if (ctx.measureText(`${cut}…`).width <= target) break;
  }
  return { text: `${cut.trimEnd()}…`, scale: MIN_SQUEEZE };
}

function drawFitted(ctx, text, x, y, size, color) {
  ctx.font = font(size);
  ctx.fillStyle = color;
  ctx.textBaseline = 'top';
  const fitted = fit(ctx, text, MAX_TEXT_W);
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(fitted.scale, 1);
  ctx.fillText(fitted.text, 0, 0);
  ctx.restore();
}

export async function nowPlayingCard({ title, artist, coverUrl, sourceName, uri }) {
  const [cover, icon] = await Promise.all([fetchImage(coverUrl), sourceIcon(detectSource(sourceName, uri))]);
  background ??= await loadImage(asset('background.png')).catch(() => null);

  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext('2d');
  if (background) ctx.drawImage(background, 0, 0, CARD_W, CARD_H);
  else {
    ctx.fillStyle = '#1a0a1a';
    ctx.fillRect(0, 0, CARD_W, CARD_H);
  }

  // Cover with rounded corners (grey placeholder without one).
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(THUMB_X, THUMB_Y, THUMB_SIZE, THUMB_SIZE, THUMB_RADIUS);
  ctx.clip();
  if (cover) {
    // Centered square crop, like the square covers the catalogs send.
    const side = Math.min(cover.width, cover.height);
    ctx.drawImage(cover, (cover.width - side) / 2, (cover.height - side) / 2, side, side, THUMB_X, THUMB_Y, THUMB_SIZE, THUMB_SIZE);
  } else {
    ctx.fillStyle = '#333333';
    ctx.fillRect(THUMB_X, THUMB_Y, THUMB_SIZE, THUMB_SIZE);
  }
  ctx.restore();

  drawFitted(ctx, title || '', TEXT_X, TITLE_Y, TITLE_PX, '#ffffff');
  drawFitted(ctx, artist || '', TEXT_X, ARTIST_Y, ARTIST_PX, ACCENT);

  ctx.font = font(WEBSITE_PX);
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'bottom';
  ctx.fillText('www.kennyy.com.br', TEXT_X, THUMB_Y + THUMB_SIZE);

  if (icon) ctx.drawImage(icon, ICON_X, ICON_Y);
  return canvas.encode('webp', 90);
}

export const CARD_SIZE = { width: CARD_W, height: CARD_H };
