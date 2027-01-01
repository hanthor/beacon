/* A 1:1 call's video as VP8 over RTP (RFC 7741), the way WebRTC in the other Signal apps sends and expects it. This side only moves encoded frames: the app encodes the camera and decodes what arrives. The receiver puts packets back into frames, asks for lost ones, and falls back to asking for a key frame; the sender answers the same requests from the other side. */

import { buildNack, buildPli, buildReceiverReport, buildRemb, compound, type RtcpFeedback } from './rtcp';
import { ORIENTATION_EXT, RED_PT, RED_RTX_PT, rtpExtension, type RtpPacket, seqDiff, ULPFEC_PT, VIDEO_CLOCK_KHZ, VP8_PT, VP8_RTX_PT } from './rtp';

/** One encoded VP8 frame. */
export interface VideoFrame {
  data: Uint8Array;
  key: boolean;
  /** Degrees clockwise to turn the picture for display. */
  rotation: number;
}

/** What we ask the other side to send at most, and what we send at most: both streams share one TCP connection to the relay, and the phone's screen is 240 by 320. */
export const MAX_RECEIVE_BPS = 500_000;
export const MAX_SEND_BPS = 250_000;
const START_RECEIVE_BPS = 300_000;
const START_SEND_BPS = 150_000;
const MIN_BPS = 50_000;

/** How often the owner calls `tick`. */
export const VIDEO_TICK_MS = 50;
const MAX_BUFFERED = 1024;
const NACK_RETRY_MS = 150;
const MAX_NACK_TRIES = 5;
/** A frame still missing packets after this long is given up for a key frame. */
const GIVE_UP_MS = 800;
const KEY_RETRY_MS = 1000;
const REPORT_MS = 1000;
/** Packets this much later than the quickest recent one are queuing somewhere, so we ask for less. */
const SLOW_MS = 300;
/** Payload bytes per packet, leaving room for the header, tag, and relay framing in a 1200-byte datagram. */
const MAX_CHUNK = 1100;
const HISTORY = 512;
const KEY_MIN_GAP_MS = 300;

interface Part {
  /** Null for padding and FEC packets, which only use up a sequence number. */
  data: Uint8Array | null;
  start: boolean;
  marker: boolean;
  rotation: number;
}

/** Skips the VP8 payload descriptor (RFC 7741 section 4.2). Null when it's malformed. */
export function parseVp8(b: Uint8Array): { start: boolean; data: Uint8Array } | null {
  if (!b.length) return null;
  let off = 1;
  const start = (b[0] & 0x10) !== 0 && (b[0] & 0x07) === 0;
  if (b[0] & 0x80) {
    const ext = b[off++];
    if (ext & 0x80) off += b[off] & 0x80 ? 2 : 1;
    if (ext & 0x40) off++;
    if (ext & 0x30) off++;
  }
  return off < b.length ? { start, data: b.subarray(off) } : null;
}

/** VP8 marks key frames with a clear first bit. */
export const isKeyFrame = (data: Uint8Array): boolean => data.length > 0 && !(data[0] & 1);

export interface ReceiverDeps {
  localSsrc: number;
  remoteSsrc: number;
  sendRtcp(packet: Uint8Array): void;
  frame(f: VideoFrame): void;
  now(): number;
}

export class VideoReceiver {
  private parts = new Map<number, Part>();
  private next = -1;
  private highest = -1;
  private cycles = 0;
  private needKey = true;
  private keyAskedAt = -Infinity;
  private missing = new Map<number, { since: number; askedAt: number; tries: number }>();
  private reportedAt = -Infinity;
  private received = 0;
  private baseSeq = 0;
  private priorExpected = 0;
  private priorReceived = 0;
  private quickest = Infinity;
  private late = 0;
  private bps = START_RECEIVE_BPS;
  stats = { frames: 0, keyFrames: 0, nacked: 0, recovered: 0, keyRequests: 0 };

  constructor(private readonly deps: ReceiverDeps) {}

  /** `raw` is the decrypted packet `rtp` was parsed from, for its header extensions. */
  onRtp(rtp: RtpPacket, raw: Uint8Array): void {
    let { payloadType, seq, payload } = rtp;
    const resent = payloadType === VP8_RTX_PT || payloadType === RED_RTX_PT;
    if (resent) {
      // RFC 4588: the original sequence number comes first. Retransmission streams also carry bandwidth probes that are all padding.
      if (payload.length < 3) return;
      seq = (payload[0] << 8) | payload[1];
      payload = payload.subarray(2);
      payloadType = payloadType === RED_RTX_PT ? RED_PT : VP8_PT;
    }
    if (payloadType === RED_PT && payload.length) {
      // WebRTC puts one block in each video RED packet (RFC 2198), with a one-byte header.
      payloadType = payload[0] & 0x80 ? ULPFEC_PT : payload[0] & 0x7f;
      payload = payload.subarray(1);
    }
    if (payloadType !== VP8_PT && payloadType !== ULPFEC_PT && payloadType !== RED_PT) return;
    if (!resent) this.count(seq, rtp.timestamp);
    const vp8 = payloadType === VP8_PT ? parseVp8(payload) : null;
    const turn = vp8 && rtpExtension(raw, ORIENTATION_EXT);
    this.add(seq, { data: vp8 ? vp8.data : null, start: !!vp8 && vp8.start, marker: !!vp8 && rtp.marker, rotation: turn ? (turn[0] & 3) * 90 : 0 });
  }

  /** Repairs and reports; call every `VIDEO_TICK_MS` while video is expected. */
  tick(): void {
    const now = this.deps.now();
    this.repair(now);
    if (this.needKey && now - this.keyAskedAt >= KEY_RETRY_MS) this.askKey(now);
    if (now - this.reportedAt >= REPORT_MS) this.report(now);
  }

  /** The app's decoder lost its place: start again from a key frame. */
  restart(): void {
    if (!this.needKey) this.skipTo((this.next - 1) & 0xffff);
    const now = this.deps.now();
    if (now - this.keyAskedAt >= KEY_MIN_GAP_MS) this.askKey(now);
  }

  private count(seq: number, timestamp: number): void {
    const now = this.deps.now();
    if (this.highest < 0) {
      this.baseSeq = seq;
      this.highest = seq;
    } else if (seqDiff(seq, this.highest) > 0) {
      if (seq < this.highest) this.cycles += 0x10000;
      for (let s = (this.highest + 1) & 0xffff, n = 0; s !== seq && n < MAX_BUFFERED; s = (s + 1) & 0xffff, n++) this.missing.set(s, { since: now, askedAt: -Infinity, tries: 0 });
      this.highest = seq;
    }
    this.received++;
    const transit = now - timestamp / VIDEO_CLOCK_KHZ;
    // The RTP clock wraps, and sender clocks drift; either way, start measuring again.
    if (Math.abs(transit - this.quickest) > 10_000) this.quickest = transit;
    this.quickest = Math.min(this.quickest, transit);
    this.late = Math.max(this.late, transit - this.quickest);
  }

  private add(seq: number, part: Part): void {
    if (this.missing.delete(seq)) this.stats.recovered++;
    if (this.next >= 0 && seqDiff(seq, this.next) < 0) return;
    if (this.parts.size >= MAX_BUFFERED) this.parts.clear();
    this.parts.set(seq, part);
    this.drain();
  }

  private drain(): void {
    if (this.needKey && !this.findKey()) return;
    while (this.takeFrame());
  }

  /** Moves to the oldest buffered key frame's first packet. */
  private findKey(): boolean {
    let at = -1;
    for (const [seq, p] of this.parts) if (p.data && p.start && isKeyFrame(p.data) && (at < 0 || seqDiff(seq, at) < 0)) at = seq;
    if (at < 0) return false;
    for (const seq of [...this.parts.keys()]) if (seqDiff(seq, at) < 0) this.parts.delete(seq);
    for (const seq of [...this.missing.keys()]) if (seqDiff(seq, at) < 0) this.missing.delete(seq);
    this.next = at;
    this.needKey = false;
    return true;
  }

  /** Hands over the next frame once all of it is here. */
  private takeFrame(): boolean {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let seq = this.next;
    let rotation = 0;
    for (;;) {
      const p = this.parts.get(seq);
      if (!p) return false;
      if (p.data) {
        if (p.start !== !chunks.length) {
          // A new frame's first packet may itself be the key frame to go on from.
          this.lose(p.start ? (seq - 1) & 0xffff : seq);
          return false;
        }
        chunks.push(p.data);
        size += p.data.length;
        if (p.rotation) rotation = p.rotation;
      }
      this.trim(seq, !chunks.length);
      seq = (seq + 1) & 0xffff;
      if (p.marker) break;
    }
    for (let s = this.next; s !== seq; s = (s + 1) & 0xffff) this.parts.delete(s);
    this.next = seq;
    const data = new Uint8Array(size);
    let off = 0;
    for (const c of chunks) {
      data.set(c, off);
      off += c.length;
    }
    const key = isKeyFrame(data);
    this.stats.frames++;
    if (key) this.stats.keyFrames++;
    this.deps.frame({ data, key, rotation });
    return true;
  }

  /** Steps past padding between frames, so it isn't walked again for every packet. */
  private trim(seq: number, between: boolean): void {
    if (!between) return;
    this.parts.delete(seq);
    this.next = (seq + 1) & 0xffff;
  }

  /** Gives up on everything through `seq` and waits for a key frame, which may already be here. */
  private skipTo(seq: number): void {
    for (const s of [...this.parts.keys()]) if (seqDiff(s, seq) <= 0) this.parts.delete(s);
    for (const s of [...this.missing.keys()]) if (seqDiff(s, seq) <= 0) this.missing.delete(s);
    this.next = -1;
    this.needKey = true;
  }

  private lose(seq: number): void {
    this.skipTo(seq);
    if (this.findKey()) {
      while (this.takeFrame());
      return;
    }
    const now = this.deps.now();
    if (now - this.keyAskedAt >= KEY_MIN_GAP_MS) this.askKey(now);
  }

  private repair(now: number): void {
    const ask: number[] = [];
    let lost = -1;
    for (const [seq, m] of this.missing) {
      if (this.next >= 0 && seqDiff(seq, this.next) < 0) this.missing.delete(seq);
      else if (now - m.since > GIVE_UP_MS) lost = lost < 0 || seqDiff(seq, lost) > 0 ? seq : lost;
      else if (m.tries < MAX_NACK_TRIES && now - m.askedAt >= NACK_RETRY_MS) {
        m.askedAt = now;
        m.tries++;
        ask.push(seq);
      }
    }
    if (lost >= 0) {
      if (this.needKey) for (const s of [...this.missing.keys()]) seqDiff(s, lost) <= 0 && this.missing.delete(s);
      else this.lose(lost);
    }
    // While waiting for a key frame, older packets are no use.
    if (!ask.length || this.needKey) return;
    ask.sort((a, b) => seqDiff(a, b));
    this.stats.nacked += ask.length;
    this.deps.sendRtcp(buildNack(this.deps.localSsrc, this.deps.remoteSsrc, ask.slice(0, 200)));
  }

  private askKey(now: number): void {
    this.keyAskedAt = now;
    this.stats.keyRequests++;
    this.deps.sendRtcp(buildPli(this.deps.localSsrc, this.deps.remoteSsrc));
  }

  private report(now: number): void {
    this.reportedAt = now;
    if (this.highest < 0) return;
    const highestSeq = this.cycles + this.highest;
    const expected = highestSeq - this.baseSeq + 1;
    const interval = expected - this.priorExpected;
    const lost = interval - (this.received - this.priorReceived);
    const fractionLost = interval > 0 && lost > 0 ? lost / interval : 0;
    this.priorExpected = expected;
    this.priorReceived = this.received;
    if (this.late > SLOW_MS || fractionLost > 0.1) this.bps = Math.max(MIN_BPS, this.bps * 0.7);
    else if (interval > 0) this.bps = Math.min(MAX_RECEIVE_BPS, this.bps * 1.08 + 2000);
    this.late = 0;
    // Let the quickest time creep up, so a sender whose clock runs slow doesn't look like a growing queue.
    this.quickest += 1;
    const { localSsrc, remoteSsrc } = this.deps;
    this.deps.sendRtcp(compound(buildReceiverReport(localSsrc, remoteSsrc, { fractionLost, lost: expected - this.received, highestSeq, jitter: 0 }), buildRemb(localSsrc, remoteSsrc, this.bps)));
  }
}

export interface SenderDeps {
  ssrc: number;
  /** Encrypts and sends a packet's parts; returns the encrypted packet for resending, and false in `clear` when the connection is backed up. */
  send(header: { marker: boolean; payloadType: number; seq: number; timestamp: number; ssrc: number }, payload: Uint8Array): { packet: Uint8Array; clear: boolean } | null;
  resend(packet: Uint8Array): void;
  /** The encoder should make its next frame a key frame. */
  wantKey(): void;
  bitrate(bps: number): void;
  now(): number;
}

export class VideoSender {
  private seq = Math.floor(Math.random() * 0x8000);
  /** In ms, and only ever forward: each time the camera comes on, its encoder's own clock starts somewhere new. */
  private clock = Math.floor(Math.random() * 0x1000000);
  private captured = -1;
  private sentAt = 0;
  private history = new Map<number, Uint8Array>();
  private waitingForKey = true;
  private keyAskedAt = -Infinity;
  private pausedUntil = -Infinity;
  private target = START_SEND_BPS;
  private limit = MAX_SEND_BPS;
  private adjustedAt = -Infinity;
  stats = { frames: 0, dropped: 0, resent: 0 };

  constructor(private readonly deps: SenderDeps) {}

  get bitrate(): number {
    return this.target;
  }

  /** The camera came on, with a new encoder. */
  resume(): void {
    this.captured = -1;
    this.waitingForKey = true;
    this.pausedUntil = -Infinity;
    this.keyAskedAt = -Infinity;
  }

  /** Our encoder's next frame, captured at `ms` on any steady clock. */
  send(data: Uint8Array, ms: number): void {
    const key = isKeyFrame(data);
    const now = this.deps.now();
    if (now < this.pausedUntil || (this.waitingForKey && !key)) {
      // Later frames build on this one, so nothing is any use until the next key frame.
      this.waitingForKey = true;
      this.stats.dropped++;
      if (now >= this.pausedUntil) this.askKey(now);
      return;
    }
    this.waitingForKey = false;
    const step = this.captured < 0 ? 0 : ms - this.captured;
    this.clock += step > 0 && step < 10_000 ? step : Math.max(1, this.sentAt ? now - this.sentAt : 1);
    this.captured = ms;
    this.sentAt = now;
    const timestamp = Math.round(this.clock * VIDEO_CLOCK_KHZ) >>> 0;
    let clear = true;
    for (let off = 0; off < data.length; off += MAX_CHUNK) {
      const chunk = data.subarray(off, off + MAX_CHUNK);
      const payload = new Uint8Array(1 + chunk.length);
      payload[0] = off ? 0 : 0x10;
      payload.set(chunk, 1);
      const seq = this.seq;
      const sent = this.deps.send({ marker: off + MAX_CHUNK >= data.length, payloadType: VP8_PT, seq, timestamp, ssrc: this.deps.ssrc }, payload);
      this.seq = (this.seq + 1) & 0xffff;
      if (!sent) continue;
      this.history.set(seq, sent.packet);
      if (this.history.size > HISTORY) this.history.delete(this.history.keys().next().value!);
      if (!sent.clear) clear = false;
    }
    this.stats.frames++;
    if (!clear) {
      // Audio shares the connection, so stop until the backlog has had time to drain.
      this.pausedUntil = now + 500;
      this.setTarget(this.target * 0.6);
    }
  }

  onRtcp(fb: RtcpFeedback): void {
    const now = this.deps.now();
    const { ssrc } = this.deps;
    if (fb.keyFrames.includes(ssrc)) this.askKey(now);
    for (const n of fb.nacks) {
      if (n.ssrc !== ssrc) continue;
      for (const seq of n.seqs) {
        const packet = this.history.get(seq);
        if (!packet) continue;
        this.stats.resent++;
        // The same encrypted bytes again: a receiver that has it already drops it as a replay.
        this.deps.resend(packet);
      }
    }
    if (fb.remb !== null) this.setLimit(fb.remb);
    for (const r of fb.reports) {
      if (r.ssrc !== ssrc || now - this.adjustedAt < REPORT_MS / 2) continue;
      this.adjustedAt = now;
      if (r.fractionLost > 0.1) this.setTarget(this.target * (1 - r.fractionLost / 2));
      else if (r.fractionLost < 0.02) this.setTarget(this.target * 1.08 + 1000);
    }
  }

  /** The most the other side says it can take. */
  setLimit(bps: number): void {
    this.limit = Math.max(MIN_BPS, Math.min(MAX_SEND_BPS, bps));
    this.setTarget(this.target);
  }

  private setTarget(bps: number): void {
    const target = Math.round(Math.max(MIN_BPS, Math.min(this.limit, bps)));
    if (target === this.target) return;
    this.target = target;
    this.deps.bitrate(target);
  }

  private askKey(now: number): void {
    if (now - this.keyAskedAt < KEY_MIN_GAP_MS) return;
    this.keyAskedAt = now;
    this.deps.wantKey();
  }
}
