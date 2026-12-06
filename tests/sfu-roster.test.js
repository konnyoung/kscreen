import assert from 'node:assert/strict';
import test from 'node:test';
import { P2PEngine } from '../src/webrtc.js';

function viewer() {
  const peer = {
    id: 'p_streamer',
    virtual: true,
    isStreaming: false,
    micMuted: true,
    deafened: false,
    watching: new Set(),
    remoteStream: { getVideoTracks: () => [] },
  };
  const engine = Object.assign(Object.create(P2PEngine.prototype), {
    myPeerId: 'p_viewer',
    peers: new Map([[peer.id, peer]]),
    roster: new Map(),
    departed: new Map(),
    watching: new Set(),
    log() {},
    notifyPeersUpdate() {},
    onPeerStream() {},
    onPeerStreamEnded() {},
  });
  const channel = { readyState: 'open' };
  engine.setupDataChannel(peer, channel);
  return {
    peer,
    poll: streaming => engine.syncRoster([{ id: peer.id, state: { s: streaming, m: true } }]),
    report: streaming => channel.onmessage({ data: JSON.stringify({ type: 'screen_status', streaming }) }),
  };
}

test('an already-connected Android peer starts and stops streaming via the SFU roster', () => {
  const { peer, poll } = viewer();
  poll(false);
  poll(true);
  assert.equal(peer.isStreaming, true);
  poll(false);
  assert.equal(peer.isStreaming, false);
});

test('an SFU peer that sends control status keeps it when an older roster arrives', () => {
  const { peer, poll, report } = viewer();
  poll(false);
  report(true);
  poll(false);
  assert.equal(peer.isStreaming, true);
});
