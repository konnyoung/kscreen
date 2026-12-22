// The Discord socket client of the desktop app (desktop/src/discord-rpc.js) against a fake Discord.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createDiscordRpc, cleanActivity, encodeFrame, decodeFrame, socketPaths, OP } = require('../desktop/src/discord-rpc.js');

const APP = '123456789012345678';
let seq = 0;
const pipe = () => (process.platform === 'win32'
  ? `\\\\?\\pipe\\kscreen-test-${process.pid}-${++seq}`
  : path.join(os.tmpdir(), `kscreen-test-${process.pid}-${++seq}`));

async function until(check, what) {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timeout: ${what}`);
    await new Promise(r => setTimeout(r, 5));
  }
}

async function fakeDiscord(file, onHandshake) {
  const got = [];
  const sockets = new Set();
  const server = net.createServer((s) => {
    sockets.add(s);
    s.on('error', () => {});
    s.on('close', () => sockets.delete(s));
    let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (let f = decodeFrame(buf); f; f = decodeFrame(buf)) {
        buf = buf.subarray(f.size);
        got.push(f);
        if (f.op === OP.HANDSHAKE) (onHandshake || (() => s.write(encodeFrame(OP.FRAME, { cmd: 'DISPATCH', evt: 'READY' }))))(s);
      }
    });
  });
  await new Promise(r => server.listen(file, r));
  return {
    got, sockets,
    activities: () => got.filter(f => f.data?.cmd === 'SET_ACTIVITY').map(f => f.data.args.activity),
    stop: () => { for (const s of sockets) s.destroy(); return new Promise(r => server.close(r)); }
  };
}

test('frames survive a round trip and wait for the missing bytes', () => {
  const frame = encodeFrame(1, { a: 'olá' });
  assert.equal(decodeFrame(frame.subarray(0, 5)), null);
  assert.equal(decodeFrame(frame.subarray(0, frame.length - 1)), null);
  assert.deepEqual(decodeFrame(frame), { op: 1, data: { a: 'olá' }, size: frame.length });
});

test('activity: only known fields, within the limits', () => {
  const a = cleanActivity({
    details: 'x'.repeat(300), state: 'a', start: 5, party: { id: 'x' }, image: 'http://example.com/a.png',
    buttons: [{ label: 'Ok', url: 'https://example.com/' }, { label: 'Bad', url: 'javascript:alert(1)' }]
  });
  assert.equal(a.details.length, 128);
  assert.equal(a.state, undefined);
  assert.equal(a.party, undefined);
  assert.equal(a.assets, undefined);
  assert.deepEqual(a.timestamps, { start: 5 });
  assert.deepEqual(a.buttons, [{ label: 'Ok', url: 'https://example.com/' }]);
  assert.equal(cleanActivity(null), null);
});

test('socket paths: Windows pipes and Linux folders (plain, Flatpak, Snap)', () => {
  assert.equal(socketPaths('win32', {})[0], '\\\\?\\pipe\\discord-ipc-0');
  const linux = socketPaths('linux', { XDG_RUNTIME_DIR: '/run/user/1000' });
  assert.equal(linux[0], '/run/user/1000/discord-ipc-0');
  assert.ok(linux.includes('/run/user/1000/app/com.discordapp.Discord/discord-ipc-0'));
});

test('handshake, activity, latest update wins, ping, and turning off closes the connection', async () => {
  const file = pipe();
  const discord = await fakeDiscord(file);
  const statuses = [];
  const rpc = createDiscordRpc({ paths: [pipe(), file], minIntervalMs: 60, onStatus: s => statuses.push(s) });
  try {
    rpc.set(APP, { details: 'one' });
    await until(() => discord.activities().length === 1, 'first activity');
    assert.deepEqual(discord.got[0].data, { v: 1, client_id: APP });
    rpc.set(APP, { details: 'two' });
    rpc.set(APP, { details: 'three' });
    await until(() => discord.activities().length === 2, 'second activity');
    assert.deepEqual(discord.activities().map(a => a.details), ['one', 'three']);
    [...discord.sockets][0].write(encodeFrame(OP.PING, { n: 1 }));
    await until(() => discord.got.some(f => f.op === OP.PONG && f.data.n === 1), 'pong');
    rpc.set(APP, null);
    await until(() => discord.sockets.size === 0, 'closed');
    assert.deepEqual(statuses, ['searching', 'connected', 'off']);
  } finally { rpc.close(); await discord.stop(); }
});

test('Discord opened later, and restarted: connects and shows the activity again', async () => {
  const file = pipe();
  const rpc = createDiscordRpc({ paths: [file], minIntervalMs: 0, retryMs: 30 });
  rpc.set(APP, { details: 'here' });
  await new Promise(r => setTimeout(r, 60));
  assert.equal(rpc.status, 'searching');
  let discord = await fakeDiscord(file);
  try {
    await until(() => discord.activities().length === 1, 'opened later');
    await discord.stop();
    await until(() => rpc.status === 'searching', 'noticed it closed');
    discord = await fakeDiscord(file);
    await until(() => discord.activities().length === 1, 'restarted');
  } finally { rpc.close(); await discord.stop(); }
});

test('refused application id: says so and does not hammer Discord', async () => {
  const file = pipe();
  const discord = await fakeDiscord(file, s => s.end(encodeFrame(OP.CLOSE, { code: 4000, message: 'Invalid Client ID' })));
  const rpc = createDiscordRpc({ paths: [file], retryMs: 10 });
  try {
    rpc.set(APP, { details: 'here' });
    await until(() => rpc.status === 'refused', 'refused');
    await new Promise(r => setTimeout(r, 80));
    assert.equal(discord.got.length, 1);
    rpc.set('not-an-id', { details: 'here' });
    assert.equal(rpc.status, 'off');
  } finally { rpc.close(); await discord.stop(); }
});
