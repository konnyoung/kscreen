const MAX_QUEUE = 8;
const states = new Map();
let payloads = [];
let ssrcLayers = new Map();
let simulcast = false;
let active = false;
let failed = false;

function layerState(layer) {
  if (!states.has(layer)) {
    states.set(layer, { queue: [], waitingForIdr: true, idrRequested: false, lastCarrierRequest: -Infinity });
  }
  return states.get(layer);
}

function fail(err) {
  failed = true;
  self.postMessage({ type: 'error', message: err.message });
}

function requestIdr(layer, state) {
  if (state.idrRequested) return;
  state.idrRequested = true;
  self.postMessage({ type: 'keyframe', layer });
}

function generateCarrierKeyframe(layer, state) {
  const now = performance.now();
  if (now - state.lastCarrierRequest < 200) return;
  state.lastCarrierRequest = now;
  self.postMessage({ type: 'carrier-keyframe', layer });
}

self.onmessage = ({ data }) => {
  if ('active' in data) {
    active = data.active;
    simulcast = !!data.simulcast;
    ssrcLayers.clear();
    states.clear();
    failed = false;
  }
  if (data.reset) {
    if (data.layer === undefined) states.clear();
    else states.delete(data.layer);
  }
  if (data.ssrcLayers) ssrcLayers = new Map(data.ssrcLayers);
  if (data.payloads) payloads = data.payloads;
  if (!active || !data.data) return;
  const state = layerState(data.layer);
  const { queue } = state;
  if (queue.length >= MAX_QUEUE) {
    // A lost delta breaks references for this layer only.
    queue.length = 0;
    state.waitingForIdr = true;
    state.idrRequested = false;
  }
  if (data.key) state.idrRequested = false;
  if (!state.waitingForIdr || data.key || queue.length) queue.push(data);
};

self.onrtctransform = ({ transformer }) => {
  transformer.readable.pipeThrough(new TransformStream({
    transform(carrier, controller) {
      if (!active) {
        controller.enqueue(carrier);
        return;
      }
      if (failed) return;
      const metadata = carrier.getMetadata();
      if ((metadata.mimeType && !/^video\/h264$/i.test(metadata.mimeType))
        || (payloads.length && metadata.payloadType !== undefined && !payloads.includes(metadata.payloadType))) {
        fail(new Error(`carrier negociou ${metadata.mimeType || metadata.payloadType}`));
        return;
      }
      const layer = simulcast ? ssrcLayers.get(metadata.synchronizationSource) : 0;
      if (layer === undefined) return;
      const state = layerState(layer);
      const { queue } = state;
      if (carrier.type === 'key' && !queue[0]?.key) {
        state.waitingForIdr = true;
        while (queue.length && !queue[0].key) queue.shift();
      }
      if (!queue.length) {
        if (state.waitingForIdr) requestIdr(layer, state);
        return;
      }
      if (queue[0].key && carrier.type !== 'key') {
        generateCarrierKeyframe(layer, state);
        return;
      }
      const frame = queue.shift();
      if (state.waitingForIdr && !frame.key) return;
      state.waitingForIdr = false;
      carrier.data = frame.data;
      // Chrome owns the RTP timestamp, sequence numbers and SSRC.
      controller.enqueue(carrier);
    }
  })).pipeTo(transformer.writable).catch(fail);
};
