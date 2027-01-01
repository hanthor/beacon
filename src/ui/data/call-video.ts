/* A call's video. Signal's calls can't run over `RTCPeerConnection`, but its codecs can be borrowed: a connection from the page to itself encodes the camera, and a second one decodes the peer's frames, with `call-video-worker.ts` taking frames out and putting them in. That uses Gecko's own VP8, off the main thread, and adds no codec to the app. */

import type { VideoFrame } from '../../engine';
import type { VideoWorkerReply, VideoWorkerRequest } from './call-video-worker';
import { dbg } from './log';

export const VIDEO_WORKER_URL = 'build/call-video-worker.js';
const CAMERA = { facingMode: 'environment', width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15, max: 15 } };
/** The local connection must never be what limits the peer's picture. */
const DECODE_BPS = 2_000_000;
const GATHER_MS = 5000;
/** Opening takes well under a second when it works. */
const OPEN_MS = 6000;
const MAX_TRIES = 3;
/** Frames kept while the decoder starts. */
const MAX_EARLY = 60;
/** The stand-in picture's size; only its timing matters. */
const STAND_IN = 64;

export interface CallVideoEngine {
  callSendVideo(data: Uint8Array, ms: number): void;
  callRestartVideo(): void;
}

/** WebRTC from this page to itself, with the worker in the middle of its sending side. */
class Loop {
  private a = new RTCPeerConnection();
  private b = new RTCPeerConnection();
  private worker = new Worker(VIDEO_WORKER_URL);
  private sender: RTCRtpSender | null = null;
  private closed = false;
  private step = 'worker';

  constructor(private readonly onReply: (msg: VideoWorkerReply) => void) {}

  /** Rejects, rather than leaving the call without a picture, if any step never finishes. */
  open(track: MediaStreamTrack, role: 'encode' | 'decode', bps: number): Promise<MediaStream> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`video ${role} stuck at ${this.step}`)), OPEN_MS);
      this.connect(track, role, bps).then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  private async connect(track: MediaStreamTrack, role: 'encode' | 'decode', bps: number): Promise<MediaStream> {
    await new Promise<void>((resolve, reject) => {
      this.worker.onmessage = () => resolve();
      this.worker.onerror = () => reject(new Error('video worker failed to load'));
    });
    this.worker.onmessage = (e: MessageEvent<VideoWorkerReply>) => this.onReply(e.data);
    const sender = this.a.addTrack(track, new MediaStream([track]));
    this.sender = sender;
    sender.transform = new RTCRtpScriptTransform(this.worker, { role });
    const stream = new Promise<MediaStream>((resolve) => {
      this.b.ontrack = (e) => resolve(e.streams[0]);
    });
    this.step = 'offer';
    await this.a.setLocalDescription(await this.a.createOffer());
    await gathered(this.a);
    this.step = 'answer';
    await this.b.setRemoteDescription(this.a.localDescription!);
    await this.b.setLocalDescription(await this.b.createAnswer());
    await gathered(this.b);
    await this.a.setRemoteDescription(this.b.localDescription!);
    this.step = 'bitrate';
    await this.setBitrate(bps);
    this.step = 'track';
    return stream;
  }

  async setBitrate(bps: number): Promise<void> {
    if (!this.sender || this.closed) return;
    const p = this.sender.getParameters();
    if (!p.encodings || !p.encodings[0]) return;
    p.encodings[0].maxBitrate = bps;
    await this.sender.setParameters(p);
  }

  post(msg: VideoWorkerRequest, transfer: Transferable[] = []): void {
    if (!this.closed) this.worker.postMessage(msg, transfer);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.a.close();
    this.b.close();
    this.worker.onmessage = null;
    this.worker.terminate();
  }
}

/** Resolves once the connection's own addresses are in its description, so none needs sending on. */
function gathered(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no local addresses')), GATHER_MS);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState !== 'complete') return;
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Turns the peer's encoded frames into a stream a `<video>` can play. */
class Decoder {
  stream: MediaStream | null = null;
  private loop: Loop;
  private ready = false;
  private early: Uint8Array[] = [];
  private canvas = document.createElement('canvas');
  private source: MediaStream & { requestFrame?(): void };
  private tick = 0;

  constructor(private readonly engine: CallVideoEngine) {
    this.canvas.width = STAND_IN;
    this.canvas.height = STAND_IN;
    this.paint();
    this.source = this.canvas.captureStream(0);
    this.loop = new Loop((msg) => {
      if ('more' in msg) this.nudge();
      if ('restart' in msg) this.engine.callRestartVideo();
    });
  }

  async start(): Promise<void> {
    this.stream = await this.loop.open(this.source.getVideoTracks()[0], 'decode', DECODE_BPS);
    this.ready = true;
    for (const data of this.early) this.push(data);
    this.early = [];
  }

  push(data: Uint8Array): void {
    if (!this.ready) {
      if (this.early.length < MAX_EARLY) this.early.push(data);
      else {
        this.early = [];
        this.engine.callRestartVideo();
      }
      return;
    }
    const buf = data.byteLength === data.buffer.byteLength ? (data.buffer as ArrayBuffer) : (data.slice().buffer as ArrayBuffer);
    this.loop.post({ frame: buf }, [buf]);
    this.nudge();
  }

  close(): void {
    this.source.getTracks().forEach((t) => t.stop());
    this.loop.close();
  }

  private paint(): void {
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = ++this.tick & 1 ? '#000' : '#fff';
    ctx.fillRect(0, 0, STAND_IN, STAND_IN);
  }

  /** Sends one stand-in frame, which carries one of the peer's through the decoder. Gecko has `requestFrame` on the stream rather than its track. */
  private nudge(): void {
    this.paint();
    const track = this.source.getVideoTracks()[0] as MediaStreamTrack & { requestFrame?(): void };
    if (this.source.requestFrame) this.source.requestFrame();
    else if (track && track.requestFrame) track.requestFrame();
  }
}

export class CallVideo {
  /** The peer's picture, once it's decoding. */
  remote: MediaStream | null = null;
  /** Our camera, for the small preview. */
  local: MediaStream | null = null;
  rotation = 0;
  private decoder: Decoder | null = null;
  private encoder: Loop | null = null;
  private cameraRun = 0;
  private bps = 150_000;

  constructor(private readonly engine: CallVideoEngine, private readonly changed: () => void) {}

  setRemote(on: boolean): void {
    if (on === !!this.decoder) return;
    if (!on) {
      this.decoder!.close();
      this.decoder = null;
      this.remote = null;
      this.changed();
      return;
    }
    this.startDecoder(1);
  }

  private startDecoder(tries: number): void {
    const d = new Decoder(this.engine);
    this.decoder = d;
    d.start().then(
      () => {
        if (this.decoder !== d) return;
        this.remote = d.stream;
        this.changed();
      },
      (e) => {
        dbg('call: video decoder failed ' + (e && e.message));
        d.close();
        if (this.decoder !== d || tries >= MAX_TRIES) return;
        this.startDecoder(tries + 1);
        this.engine.callRestartVideo();
      }
    );
  }

  /** Opens or closes the camera; rejects when it can't be opened. */
  async setCamera(on: boolean): Promise<void> {
    const run = ++this.cameraRun;
    this.closeCamera();
    if (!on) return;
    const stream = await navigator.mediaDevices.getUserMedia({ video: CAMERA });
    const stale = () => run !== this.cameraRun;
    if (stale()) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.local = stream;
    this.changed();
    for (let tries = 1; ; tries++) {
      const loop = new Loop((msg) => {
        if ('frame' in msg) this.engine.callSendVideo(new Uint8Array(msg.frame), msg.ms);
      });
      this.encoder = loop;
      try {
        await loop.open(stream.getVideoTracks()[0], 'encode', this.bps);
        await loop.setBitrate(this.bps);
        return;
      } catch (e) {
        if (stale()) return;
        dbg('call: video encoder failed ' + (e instanceof Error && e.message));
        loop.close();
        if (tries < MAX_TRIES) continue;
        this.closeCamera();
        this.changed();
        throw e;
      }
    }
  }

  frame(f: VideoFrame): void {
    if (!this.decoder) return;
    this.decoder.push(f.data);
    if (f.rotation !== this.rotation) {
      this.rotation = f.rotation;
      this.changed();
    }
  }

  wantKey(): void {
    if (this.encoder) this.encoder.post({ key: true });
  }

  bitrate(bps: number): void {
    this.bps = bps;
    if (this.encoder) this.encoder.setBitrate(bps).catch((e) => dbg('call: video bitrate not set ' + (e && e.name)));
  }

  stop(): void {
    this.cameraRun++;
    this.closeCamera();
    if (this.decoder) this.decoder.close();
    this.decoder = null;
    this.remote = null;
  }

  private closeCamera(): void {
    if (this.encoder) this.encoder.close();
    this.encoder = null;
    if (this.local) this.local.getTracks().forEach((t) => t.stop());
    this.local = null;
  }
}
