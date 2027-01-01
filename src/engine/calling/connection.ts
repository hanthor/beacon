/* One call leg with one of the peer's devices: ICE through our TURN relay, SRTP, Opus audio, VP8 video, and RingRTC's RTP data messages (accepted, hangup, sender status), resent every second like RingRTC's Connection::tick. */

import { isFieldSet } from '@bufbuild/protobuf';

import { create, fromBinary, toBinary } from '../net/proto';
import {
  AcceptedSchema,
  HangupSchema,
  type Hangup_Type,
  type Message as RtpDataMessage,
  MessageSchema as RtpDataMessageSchema,
  SenderStatusSchema,
} from '../gen/rtp_data_pb';
import { IceAgent } from './ice';
import { parseRtcp } from './rtcp';
import { audioSsrc, buildRtp, isRtcp, OPUS_CLOCK, OPUS_PT, parseRtp, RTP_DATA_PT, RTP_DATA_SSRC, videoRtxSsrc, videoSsrc } from './rtp';
import { VIDEO_TICK_MS, type VideoFrame, VideoReceiver, VideoSender } from './video';

/** The SRTP contexts from `libsignal.CallKeyPair.srtp`, or a stand-in in tests. */
export interface Srtp {
  protectRtp(packet: Uint8Array): Uint8Array;
  unprotectRtp(packet: Uint8Array): Uint8Array;
  protectRtcp(packet: Uint8Array): Uint8Array;
  unprotectRtcp(packet: Uint8Array): Uint8Array;
  free?(): void;
}

const RTP_DATA_INTERVAL_MS = 1000;
/** RingRTC `connection.rs` rejects RTP data messages larger than twice its in-memory size; ours never come close. */
const MAX_RTP_DATA_BYTES = 512;

export interface ConnectionEvents {
  connected(): void;
  failed(reason: string): void;
  accepted(callId: bigint): void;
  hangup(callId: bigint, type: Hangup_Type, deviceId: number): void;
  remoteAudio(enabled: boolean): void;
  audio(seq: number, timestamp: number, payload: Uint8Array): void;
  /** The peer turned its camera or screen sharing on or off. */
  remoteVideo(enabled: boolean): void;
  videoFrame(frame: VideoFrame): void;
  /** Our encoder should make a key frame next. */
  wantVideoKey(): void;
  videoBitrate(bps: number): void;
}

export class CallConnection {
  private data: RtpDataMessage = create(RtpDataMessageSchema, {});
  private dataSeq = 0;
  private dataTimer: ReturnType<typeof setInterval> | null = null;
  private lastRemoteDataTs = 0;
  private audioSeq = Math.floor(Math.random() * 0x8000);
  private audioTs = Math.floor(Math.random() * 0x7fffffff);
  private sendingAudio = false;
  private lastAudioAt = 0;
  private closed = false;
  private audioEnabled = true;
  private sender: VideoSender | null = null;
  private receiver: VideoReceiver | null = null;
  private remoteMaxBps = Infinity;
  private sendingVideo = false;
  private videoTickedAt = 0;
  private videoTimer: ReturnType<typeof setInterval> | null = null;
  stats = { sent: 0, received: 0, decryptFailures: 0 };

  constructor(
    readonly callId: bigint,
    readonly remoteDeviceId: number,
    private readonly weAreCaller: boolean,
    readonly ice: IceAgent,
    private readonly srtp: Srtp,
    private readonly events: ConnectionEvents
  ) {
    ice.onPacket = (pkt) => this.onPacket(pkt);
    ice.onConnected = () => {
      this.sendData();
      events.connected();
    };
    ice.onFailed = (reason) => events.failed(reason);
    this.dataTimer = setInterval(() => this.sendData(), RTP_DATA_INTERVAL_MS);
  }

  /** Our audio starts flowing only after the call is accepted, as RingRTC does. */
  setSendingAudio(on: boolean): void {
    this.sendingAudio = on;
  }

  sendAccepted(): void {
    this.data.accepted = create(AcceptedSchema, { id: this.callId });
    this.sendData();
  }

  sendHangup(type: Hangup_Type, deviceId: number): void {
    this.data.hangup = create(HangupSchema, { id: this.callId, type, deviceId });
    this.sendData();
  }

  sendAudioEnabled(enabled: boolean): void {
    this.audioEnabled = enabled;
    this.sendStatus();
  }

  /** Starts or stops our video, and tells the peer. */
  setSendingVideo(on: boolean): void {
    if (on && !this.sender) {
      // One for the whole connection, even while the camera is off: the packet numbers make the encryption nonces, so they must never start over.
      this.sender = new VideoSender({
        ssrc: videoSsrc(this.weAreCaller),
        send: (header, payload) => this.sendVideoPacket(buildRtp(header, payload)),
        resend: (packet) => this.ice.send(packet),
        wantKey: () => this.events.wantVideoKey(),
        bitrate: (bps) => this.events.videoBitrate(bps),
        now: Date.now,
      });
      this.sender.setLimit(this.remoteMaxBps);
    }
    if (on && !this.sendingVideo) {
      this.sender!.resume();
      this.events.videoBitrate(this.sender!.bitrate);
    }
    this.sendingVideo = on;
    this.sendStatus();
  }

  /** One of our encoded frames, captured at `ms`. */
  sendVideo(data: Uint8Array, ms: number): void {
    if (this.sender && this.sendingVideo && this.sendingAudio && !this.closed && this.ice.connected) this.sender.send(data, ms);
  }

  /** The most the peer wants to receive, from its offer or answer, or later over RTP data. */
  setRemoteMaxBitrate(bps: number): void {
    if (!(bps > 0)) return;
    this.remoteMaxBps = bps;
    if (this.sender) this.sender.setLimit(bps);
  }

  /** The app's decoder needs a fresh key frame. */
  restartVideo(): void {
    if (this.receiver) this.receiver.restart();
  }

  videoStats(): string {
    return [this.receiver && `video in ${JSON.stringify(this.receiver.stats)}`, this.sender && `video out ${JSON.stringify(this.sender.stats)} at ${this.sender.bitrate}`].filter(Boolean).join(', ');
  }

  private sendStatus(): void {
    this.data.senderStatus = create(SenderStatusSchema, { id: this.callId, audioEnabled: this.audioEnabled, videoEnabled: this.sendingVideo, sharingScreen: false });
    this.sendData();
  }

  private setReceivingVideo(on: boolean): void {
    if (on === !!this.receiver) return;
    this.receiver = on
      ? new VideoReceiver({
          localSsrc: videoSsrc(this.weAreCaller),
          remoteSsrc: videoSsrc(!this.weAreCaller),
          sendRtcp: (packet) => this.sendRtcp(packet),
          frame: (f) => this.events.videoFrame(f),
          now: Date.now,
        })
      : null;
    if (this.videoTimer) clearInterval(this.videoTimer);
    this.videoTimer = on ? setInterval(() => this.tickVideo(), VIDEO_TICK_MS) : null;
    this.events.remoteVideo(on);
  }

  private tickVideo(): void {
    this.videoTickedAt = Date.now();
    if (this.receiver) this.receiver.tick();
  }

  /** Sends one Opus packet covering `samples48k` of the 48 kHz RTP clock. */
  sendAudio(opus: Uint8Array, samples48k: number): void {
    if (!this.sendingAudio || this.closed || !this.ice.connected) return;
    const now = Date.now();
    const marker = now - this.lastAudioAt > 200;
    this.lastAudioAt = now;
    const packet = buildRtp({ marker, payloadType: OPUS_PT, seq: this.audioSeq, timestamp: this.audioTs, ssrc: audioSsrc(this.weAreCaller) }, opus);
    this.audioSeq = (this.audioSeq + 1) & 0xffff;
    this.audioTs = (this.audioTs + samples48k) >>> 0;
    this.sendSrtp(packet);
  }

  /** Advances the audio clock over a stretch Opus DTX left out. */
  skipAudio(samples48k: number): void {
    this.audioTs = (this.audioTs + samples48k) >>> 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.dataTimer) clearInterval(this.dataTimer);
    if (this.videoTimer) clearInterval(this.videoTimer);
    this.ice.close();
    if (this.srtp.free) this.srtp.free();
  }

  private sendData(): void {
    if (this.closed || !this.ice.connected) return;
    const d = this.data;
    if (!d.accepted && !d.hangup && !d.senderStatus) return;
    this.dataSeq++;
    d.seqnum = BigInt(this.dataSeq);
    const packet = buildRtp({ marker: false, payloadType: RTP_DATA_PT, seq: this.dataSeq, timestamp: this.dataSeq, ssrc: RTP_DATA_SSRC }, toBinary(RtpDataMessageSchema, d));
    this.sendSrtp(packet);
  }

  private sendSrtp(packet: Uint8Array): void {
    try {
      this.ice.send(this.srtp.protectRtp(packet));
      this.stats.sent++;
    } catch {
      // A packet that can't be protected is dropped; RTP tolerates loss.
    }
  }

  private sendVideoPacket(packet: Uint8Array): { packet: Uint8Array; clear: boolean } | null {
    try {
      const out = this.srtp.protectRtp(packet);
      const clear = this.ice.send(out);
      this.stats.sent++;
      return { packet: out, clear };
    } catch {
      return null;
    }
  }

  private sendRtcp(packet: Uint8Array): void {
    if (this.closed || !this.ice.connected) return;
    try {
      this.ice.send(this.srtp.protectRtcp(packet));
    } catch {
      // Feedback repeats, so a lost one doesn't matter.
    }
  }

  private onRtcp(pkt: Uint8Array): void {
    // Until video is sent, nothing in the peer's RTCP needs an answer.
    if (!this.sender || !this.sendingVideo) return;
    let plain: Uint8Array;
    try {
      plain = this.srtp.unprotectRtcp(pkt);
    } catch {
      this.stats.decryptFailures++;
      return;
    }
    this.sender.onRtcp(parseRtcp(plain));
  }

  private onPacket(pkt: Uint8Array): void {
    if (this.closed) return;
    if (isRtcp(pkt)) {
      this.onRtcp(pkt);
      return;
    }
    let plain: Uint8Array;
    try {
      plain = this.srtp.unprotectRtp(pkt);
    } catch {
      this.stats.decryptFailures++;
      return;
    }
    const rtp = parseRtp(plain);
    if (!rtp) return;
    this.stats.received++;
    if (rtp.payloadType === OPUS_PT) {
      this.events.audio(rtp.seq, rtp.timestamp, rtp.payload);
      return;
    }
    if (rtp.ssrc === videoSsrc(!this.weAreCaller) || rtp.ssrc === videoRtxSsrc(!this.weAreCaller)) {
      if (this.receiver) {
        this.receiver.onRtp(rtp, plain);
        // With a flip phone closed the app is hidden and its timers run about once a second, too late for repairs.
        if (Date.now() - this.videoTickedAt >= VIDEO_TICK_MS) this.tickVideo();
      }
      return;
    }
    if (rtp.payloadType !== RTP_DATA_PT || rtp.ssrc !== RTP_DATA_SSRC || rtp.payload.length > MAX_RTP_DATA_BYTES) return;
    // RingRTC allows equal timestamps from older clients that sent several messages per tick.
    if (rtp.timestamp < this.lastRemoteDataTs) return;
    this.lastRemoteDataTs = rtp.timestamp;
    let msg: RtpDataMessage;
    try {
      msg = fromBinary(RtpDataMessageSchema, rtp.payload);
    } catch {
      return;
    }
    if (msg.accepted && msg.accepted.id === this.callId && this.weAreCaller) this.events.accepted(this.callId);
    if (msg.hangup) this.events.hangup(msg.hangup.id, msg.hangup.type, msg.hangup.deviceId);
    if (msg.senderStatus && isFieldSet(msg.senderStatus, SenderStatusSchema.field.audioEnabled)) this.events.remoteAudio(msg.senderStatus.audioEnabled);
    if (msg.senderStatus && isFieldSet(msg.senderStatus, SenderStatusSchema.field.videoEnabled)) this.setReceivingVideo(msg.senderStatus.videoEnabled);
    if (msg.receiverStatus && msg.receiverStatus.id === this.callId) this.setRemoteMaxBitrate(Number(msg.receiverStatus.maxBitrateBps));
  }
}

export const opusSamples48k = (samples: number, rate: number) => Math.round((samples * OPUS_CLOCK) / rate);
