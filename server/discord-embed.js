// Discord link preview with buttons ("component embed"):
// https://docs.discord.com/developers/link-previews/component-embeds
// Discord reads a JSON payload from <script id="discord:component-embed"> in the server-rendered
// <head> (it runs no JS). The "Entrar na sala" button needs the room from the shared link, so the
// payload is built per request, only for Discord's crawler; people get the page unchanged.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const SITE_NAME = 'kScreen - Compartilhamento de tela';
const DESCRIPTION = 'Transmita sua tela de maneira fácil, com o máximo de FPS e resolução, grátis.';
const ACCENT = 0xe8365d; // --accent in src/style.css
const GITHUB_URL = 'https://github.com/konnyoung/kscreen';
const APP_URL = 'https://github.com/konnyoung/kscreen/releases/latest';

const isDiscordBot = (req) => /Discordbot/i.test(req.headers['user-agent'] || '');

const button = (label, url) => ({ type: 2, style: 5, label, url });

export function buildDiscordEmbed(baseUrl, roomId) {
  const roomUrl = roomId ? `${baseUrl}/?room=${encodeURIComponent(roomId)}` : `${baseUrl}/`;
  const text = roomId
    ? `### [${SITE_NAME}](${roomUrl})\nVocê foi convidado para a sala \`${roomId}\`.\n${DESCRIPTION}`
    : `### [${SITE_NAME}](${roomUrl})\n${DESCRIPTION}`;
  return {
    component: {
      type: 17,
      accent_color: ACCENT,
      components: [
        { type: 12, items: [{ media: { url: `${baseUrl}/kscreen-splash.png` }, description: 'kScreen — Transmita sua tela em alta qualidade' }] },
        { type: 10, content: text },
        {
          type: 1,
          components: [
            button(roomId ? 'Entrar na sala' : 'Abrir o kScreen', roomUrl),
            button('GitHub', GITHUB_URL),
            button('App Oficial', APP_URL)
          ]
        }
      ]
    }
  };
}

const escapeAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

// Inserts the payload (and points og:url at the shared room) into the page's <head>.
export function injectDiscordEmbed(html, baseUrl, roomId) {
  // "<" escaped so a value can never close the <script> early.
  const json = JSON.stringify(buildDiscordEmbed(baseUrl, roomId)).replace(/</g, '\\u003c');
  const tag = `<script type="application/json" id="discord:component-embed">${json}</script>`;
  let out = html.replace(/<script[^>]*id="discord:component-embed"[^>]*>[\s\S]*?<\/script>\s*/i, '');
  if (roomId) {
    out = out.replace(/(<meta property="og:url" content=")[^"]*(")/i, `$1${escapeAttr(`${baseUrl}/?room=${encodeURIComponent(roomId)}`)}$2`);
  }
  return out.replace(/<\/head>/i, `    ${tag}\n  </head>`);
}

// Connect middleware for `vite` and `vite preview`: GET / (or /index.html) from Discord's crawler.
export function createDiscordEmbedMiddleware({ server, publicUrl, normalizeRoomId }) {
  return async (req, res, next) => {
    if (req.method !== 'GET' || !isDiscordBot(req)) return next();
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return next(); }
    if (url.pathname !== '/' && url.pathname !== '/index.html') return next();
    try {
      const { root, build } = server.config;
      // Preview serves the build; dev has no build, and Discord needs no JS, so the source page is enough.
      let html;
      try { html = await readFile(path.resolve(root, build.outDir, 'index.html'), 'utf8'); }
      catch { html = await readFile(path.resolve(root, 'index.html'), 'utf8'); }
      const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.socket.encrypted ? 'https' : 'http');
      const baseUrl = publicUrl || `${proto}://${req.headers.host}`;
      const roomId = normalizeRoomId(url.searchParams.get('room'));
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(injectDiscordEmbed(html, baseUrl, roomId));
    } catch (err) {
      console.warn('[DISCORD-EMBED] Falha ao montar a prévia:', err.message);
      next();
    }
  };
}
