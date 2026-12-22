// Kennyy para o kScreen. Lê a configuração do .env desta pasta (veja .env.example).
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { KScreen } from './kscreen.js';
import { NodePool, parseNodes } from './lavalink.js';
import { createMusic } from './music.js';

const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const need = (name) => {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Preencha ${name} no bot/.env (modelo em bot/.env.example).`);
    process.exit(1);
  }
  return value;
};

const kscreen = new KScreen({ url: need('KSCREEN_URL'), token: need('KSCREEN_BOT_TOKEN') });
const me = await kscreen.me().catch((err) => {
  console.error(`Não consegui falar com o kScreen em ${kscreen.url}: ${err.message}`);
  process.exit(1);
});

let nodes;
try {
  nodes = parseNodes(process.env);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const pool = new NodePool(nodes, { userId: me.userId });
const music = createMusic({ kscreen, pool, defaultSearch: process.env.DEFAULT_SEARCH?.trim() || 'spsearch' });

pool.on('event', music.onNodeEvent);
pool.on('playerUpdate', music.onPlayerUpdate);
pool.on('nodeDown', music.onNodeDown);
pool.on('nodeReady', music.onNodeReady);
await pool.connect();
console.log(`[Bot] Nodes: ${pool.describe()}`);

await kscreen.setCommands(music.commands);
console.log(`[Bot] "${me.name}" online no kScreen (${kscreen.url}) com ${music.commands.length} comandos.`);

const shutdown = () => {
  kscreen.stopped = true;
  pool.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// The command list lives in the server's memory: sent again when the server restarts.
kscreen.onRestart = () => {
  music.onServerRestart();
  return kscreen.setCommands(music.commands).catch(() => {});
};

await kscreen.listen(async (ev) => {
  if (ev.type === 'command') {
    await music.onCommand(ev);
  } else if (ev.type === 'button') {
    await music.onButton(ev);
  } else if (ev.type === 'voice_closed') {
    music.onVoiceClosed(ev);
  }
});
