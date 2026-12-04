const MAX_QUEUE = 8;
const queue = [];
let payloads = [];
let active = false;
let waitingForIdr = true;
let idrRequested = false;
let lastCarrierRequest = -Infinity;
let failed = false;

function fail(err) {
  failed = true;
  self.postMessage({ type: 'error', message: err.message });
}

function requestIdr() {
  if (idrRequested) return;
  idrRequested = true;
  self.postMessage({ type: 'keyframe' });
}

function generateCarrierKeyframe() {
  const now = performance.now();
  if (now - lastCarrierRequest < 200) return;
  lastCarrierRequest = now;
  self.postMessage({ type: 'carrier-keyframe' });
}

self.onmessage = ({ data }) => {
  if ('active' in data || data.reset) {
    if ('active' in data) active = data.active;
    queue.length = 0;
    waitingForIdr = true;
    idrRequested = false;
    lastCarrierRequest = -Infinity;
    failed = false;
    if (data.reset) return;
  }
  if (data.payloads) {
    payloads = data.payloads;
    return;
  }
  if (!active) return;
  if (queue.length >= MAX_QUEUE) {
    // Losing any delta breaks the reference chain for this viewer.
    queue.length = 0;
    waitingForIdr = true;
    idrRequested = false;
  }
  if (data.key) {
    idrRequested = false;
  }
  if (!waitingForIdr || data.key || queue.length) queue.push(data);
  else requestIdr();
};

self.onrtctransform = ({ transformer: current }) => {
  current.readable.pipeThrough(new TransformStream({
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
      if (carrier.type === 'key' && !queue[0]?.key) {
        waitingForIdr = true;
        while (queue.length && !queue[0].key) queue.shift();
        if (!queue.length) requestIdr();
      }
      if (!queue.length) return;
      if (queue[0].key && carrier.type !== 'key') {
        generateCarrierKeyframe();
        return;
      }
      const frame = queue.shift();
      if (waitingForIdr && !frame.key) return;
      waitingForIdr = false;
      carrier.data = frame.data;
      // Chrome owns the RTP timestamp, sequence numbers and SSRC.
      controller.enqueue(carrier);
    }
  })).pipeTo(current.writable).catch(fail);
};
