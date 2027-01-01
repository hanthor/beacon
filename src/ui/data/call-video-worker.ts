/* The encoded side of a call's video, off the main thread. As `encode`, it takes the camera's VP8 frames out of a local WebRTC connection before they're sent. As `decode`, it replaces a stand-in picture's frames with the peer's, so the connection's receiving end decodes those instead. Built on its own into `build/call-video-worker.js`, as a worker loads by URL. */

/** To the worker: a frame to decode, or a request for the encoder's next frame to be a key frame. */
export type VideoWorkerRequest = { frame: ArrayBuffer } | { key: true };

/** From the worker: it's listening, an encoded frame with its time in ms, more stand-in frames needed, or a key frame needed from the peer. */
export type VideoWorkerReply = { ready: true } | { frame: ArrayBuffer; ms: number } | { more: true } | { restart: true };

interface EncodedFrame {
  type: 'key' | 'delta' | 'empty';
  timestamp: number;
  data: ArrayBuffer;
}

interface Transformer {
  readable: ReadableStream<EncodedFrame>;
  writable: WritableStream<EncodedFrame>;
  options: { role: 'encode' | 'decode' };
  generateKeyFrame(): Promise<unknown>;
}

const scope = self as unknown as {
  postMessage(msg: VideoWorkerReply, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<VideoWorkerRequest>) => void) | null;
  onrtctransform: ((e: { transformer: Transformer }) => void) | null;
};

/** About two seconds; decoding that far behind has lost the race, so it starts again from a key frame. */
const MAX_QUEUED = 30;

let queue: ArrayBuffer[] = [];
let waitingForKey = true;
let transformer: Transformer | null = null;

const isKey = (data: ArrayBuffer) => data.byteLength > 0 && !(new Uint8Array(data, 0, 1)[0] & 1);

scope.onmessage = (e) => {
  const d = e.data;
  if ('key' in d) {
    if (transformer) transformer.generateKeyFrame().catch(() => {});
    return;
  }
  if (waitingForKey && !isKey(d.frame)) return;
  waitingForKey = false;
  queue.push(d.frame);
  if (queue.length > MAX_QUEUED) restart();
};

function restart(): void {
  queue = [];
  waitingForKey = true;
  scope.postMessage({ restart: true });
}

async function encode(t: Transformer): Promise<void> {
  const reader = t.readable.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    // Never written on, so nothing is sent over the local connection or decoded at its far end.
    const frame = value.data;
    scope.postMessage({ frame, ms: value.timestamp / 90 }, [frame]);
  }
}

async function decode(t: Transformer): Promise<void> {
  const reader = t.readable.getReader();
  const writer = t.writable.getWriter();
  let started = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    // The stand-in's encoder makes a key frame first, and again only when the decoder asks for one because it's lost.
    if (value.type === 'key' && started && !(queue.length && isKey(queue[0]))) {
      restart();
      continue;
    }
    const next = queue.shift();
    if (!next) continue;
    started = true;
    value.data = next;
    await writer.write(value);
    if (queue.length) scope.postMessage({ more: true });
  }
}

scope.onrtctransform = (e) => {
  transformer = e.transformer;
  (transformer.options.role === 'encode' ? encode(transformer) : decode(transformer)).catch(() => {});
};

// A transform made before the handler above exists would be lost, so the app waits for this.
scope.postMessage({ ready: true });
