/* Video in 1:1 calls: SRTCP in the wasm module checked against an independent Node implementation, RTCP feedback, putting VP8 frames back together around loss, answering the other side's repair requests, and the call manager's video state. */

import { strict as assert } from 'node:assert';
import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from 'node:crypto';
import { test } from 'node:test';

import { CallConnection } from '../src/engine/calling/connection';
import { CallManager, type CallDeps, type CallRecord } from '../src/engine/calling/manager';
import { CallAudio } from '../src/engine/calling/media';
import { buildNack, buildPli, buildReceiverReport, buildRemb, compound, parseRtcp } from '../src/engine/calling/rtcp';
import { buildRtp, ORIENTATION_EXT, parseRtp, RED_PT, rtpExtension, type RtpPacket, ULPFEC_PT, videoRtxSsrc, videoSsrc, VP8_PT, VP8_RTX_PT } from '../src/engine/calling/rtp';
import { MAX_SEND_BPS, parseVp8, type VideoFrame, VideoReceiver, VideoSender } from '../src/engine/calling/video';
import { CallMessage_Offer_Type, CallMessage_OfferSchema, CallMessageSchema, type CallMessage } from '../src/engine/gen/SignalService_pb';
import { ConnectionParametersV4Schema, OfferSchema } from '../src/engine/gen/signaling_pb';
import { create, fromBinary, toBinary } from '../src/engine/net/proto';
import { libsignal } from '../src/engine/protocol/libsignal';
import { BOB as PEER } from './helpers';
import { loadWasmForTests } from './support';

loadWasmForTests();

const OURS = videoSsrc(true);
const THEIRS = videoSsrc(false);

function kdf(master: Uint8Array, label: number, length: number): Uint8Array {
  const iv = new Uint8Array(16);
  iv.set(master.subarray(32, 44));
  iv[7] ^= label;
  const blocks = Math.ceil(length / 16);
  const c = createCipheriv('aes-256-ctr', master.subarray(0, 32), iv);
  return new Uint8Array(c.update(new Uint8Array(blocks * 16))).subarray(0, length);
}

function rtcpIv(salt: Uint8Array, ssrc: number, index: number): Uint8Array {
  const iv = new Uint8Array(12);
  const v = new DataView(iv.buffer);
  v.setUint32(2, ssrc);
  v.setUint32(8, index);
  return iv.map((b, i) => b ^ salt[i]);
}

test('video: SRTCP follows RFC 7714 in both directions, and rejects replays and tampering', () => {
  const caller = crypto.getRandomValues(new Uint8Array(32));
  const callee = crypto.getRandomValues(new Uint8Array(32));
  const peer = generateKeyPairSync('x25519');
  const ours = new libsignal.CallKeyPair();
  const peerPublic = new Uint8Array(Buffer.from(peer.publicKey.export({ format: 'jwk' }).x as string, 'base64url'));
  const pair = ours.srtp(peerPublic, caller, callee, true);
  const ourKey = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(ours.publicKey()).toString('base64url') }, format: 'jwk' });
  const info = Buffer.concat([Buffer.from('Signal_Calling_20200807_SignallingDH_SRTPKey_KDF'), caller, callee]);
  const okm = new Uint8Array(hkdfSync('sha256', diffieHellman({ privateKey: peer.privateKey, publicKey: ourKey }), new Uint8Array(32), info, 88));

  const plain = buildPli(OURS, THEIRS);
  for (let index = 0; index < 2; index++) {
    const sent = pair.protectRtcp(plain);
    const master = okm.subarray(0, 44);
    const trailer = sent.subarray(sent.length - 4);
    assert.equal(new DataView(trailer.buffer, trailer.byteOffset).getUint32(0), 0x80000000 + index);
    const d = createDecipheriv('aes-256-gcm', kdf(master, 3, 32), rtcpIv(kdf(master, 5, 12), OURS, index));
    d.setAAD(Buffer.concat([sent.subarray(0, 8), trailer]));
    d.setAuthTag(sent.subarray(sent.length - 20, sent.length - 4));
    assert.deepEqual(Buffer.concat([sent.subarray(0, 8), d.update(sent.subarray(8, sent.length - 20)), d.final()]), Buffer.from(plain));
  }

  const back = buildPli(THEIRS, OURS);
  const fromPeer = (index: number) => {
    const master = okm.subarray(44, 88);
    const trailer = new Uint8Array(4);
    new DataView(trailer.buffer).setUint32(0, 0x80000000 + index);
    const c = createCipheriv('aes-256-gcm', kdf(master, 3, 32), rtcpIv(kdf(master, 5, 12), THEIRS, index));
    c.setAAD(Buffer.concat([back.subarray(0, 8), trailer]));
    return new Uint8Array(Buffer.concat([back.subarray(0, 8), c.update(back.subarray(8)), c.final(), c.getAuthTag(), trailer]));
  };
  assert.deepEqual(new Uint8Array(pair.unprotectRtcp(fromPeer(5))), back);
  assert.deepEqual(new Uint8Array(pair.unprotectRtcp(fromPeer(3))), back, 'late but new');
  assert.throws(() => pair.unprotectRtcp(fromPeer(5)), /replayed/);
  assert.throws(() => pair.unprotectRtcp(fromPeer(3)), /replayed/);
  const bad = fromPeer(6);
  bad[9] ^= 1;
  assert.throws(() => pair.unprotectRtcp(bad), /authentication/);
  const clear = fromPeer(7);
  clear[clear.length - 4] = 0;
  assert.throws(() => pair.unprotectRtcp(clear), /encrypted/);
});

test('video: RTCP feedback survives a round trip, alone and in compound packets', () => {
  const seqs = [65534, 65535, 0, 3, 40];
  const fb = parseRtcp(compound(buildReceiverReport(OURS, THEIRS, { fractionLost: 0.25, lost: 3, highestSeq: 70000, jitter: 0 }), buildRemb(OURS, THEIRS, 500_000), buildNack(OURS, THEIRS, seqs), buildPli(OURS, THEIRS)));
  assert.deepEqual(fb.reports, [{ ssrc: THEIRS, fractionLost: 0.25 }]);
  assert.ok(Math.abs(fb.remb! - 500_000) < 4);
  assert.deepEqual(fb.nacks, [{ ssrc: THEIRS, seqs }]);
  assert.deepEqual(fb.keyFrames, [THEIRS]);
  const cut = buildPli(OURS, THEIRS).subarray(0, 9);
  assert.deepEqual(parseRtcp(cut).keyFrames, []);
});

test('video: the VP8 descriptor and the orientation extension are read, and cut-off ones refused', () => {
  assert.deepEqual(parseVp8(new Uint8Array([0x10, 9])), { start: true, data: new Uint8Array([9]) });
  // Extended: 15-bit picture ID, TL0PICIDX, and TID/KEYIDX, as WebRTC sends.
  assert.deepEqual(parseVp8(new Uint8Array([0x90, 0xe0, 0x81, 0x02, 7, 0x20, 9, 8])), { start: true, data: new Uint8Array([9, 8]) });
  assert.equal(parseVp8(new Uint8Array([0x90, 0xe0, 0x81])), null);
  const packet = new Uint8Array([0x90, VP8_PT, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0xbe, 0xde, 0, 2, 0x11, 1, 2, 0x40, 0x03, 0, 0, 0, 0x10, 9]);
  assert.deepEqual(rtpExtension(packet, ORIENTATION_EXT), new Uint8Array([3]));
  assert.equal(rtpExtension(packet, 12), null);
  assert.deepEqual(parseRtp(packet)!.payload, new Uint8Array([0x10, 9]));
});

interface Sent {
  raw: Uint8Array;
  rtp: RtpPacket;
}

const frame = (n: number, size: number, key = false) => {
  const d = new Uint8Array(size).fill(n);
  d[0] = key ? n & 0xfe : n | 1;
  return d;
};

/** A sender whose packets go through `deliver`, which can lose them, to a receiver whose feedback goes back. */
function line() {
  let now = 1000;
  const frames: VideoFrame[] = [];
  const queue: Sent[] = [];
  const wants: string[] = [];
  let clear = true;
  const send = (raw: Uint8Array) => queue.push({ raw, rtp: parseRtp(raw)! });
  const tx: VideoSender = new VideoSender({
    ssrc: THEIRS,
    send: (h, payload) => {
      const packet = buildRtp(h, payload);
      send(packet);
      return { packet, clear };
    },
    resend: send,
    wantKey: () => wants.push('key'),
    bitrate: (bps) => wants.push(String(bps)),
    now: () => now,
  });
  const rtcp: Uint8Array[] = [];
  const rx = new VideoReceiver({ localSsrc: OURS, remoteSsrc: THEIRS, sendRtcp: (p) => rtcp.push(p), frame: (f) => frames.push(f), now: () => now });
  return {
    tx,
    rx,
    frames,
    queue,
    wants,
    backUp: (on: boolean) => (clear = !on),
    wait: (ms: number) => (now += ms),
    deliver(lose: (i: number) => boolean = () => false) {
      queue.splice(0).forEach((p, i) => lose(i) || rx.onRtp(p.rtp, p.raw));
    },
    /** Runs the receiver's timer and carries its feedback back. */
    feedback() {
      rx.tick();
      for (const p of rtcp.splice(0)) tx.onRtcp(parseRtcp(p));
    },
  };
}

test('video: frames of many packets arrive whole, in order, across reordering and a sequence wrap', () => {
  const l = line();
  (l.tx as unknown as { seq: number }).seq = 65533;
  l.tx.send(frame(2, 5000, true), 0);
  l.tx.send(frame(3, 900), 66);
  l.tx.send(frame(5, 2500), 133);
  const order = l.queue.splice(0);
  [order[0], order[2], order[1], order[4], order[3], ...order.slice(5).reverse()].forEach((p) => l.rx.onRtp(p.rtp, p.raw));
  assert.deepEqual(
    l.frames.map((f) => [f.data.length, f.key]),
    [
      [5000, true],
      [900, false],
      [2500, false],
    ]
  );
  assert.deepEqual(l.frames[0].data, frame(2, 5000, true));
});

test('video: a lost packet is asked for and resent', () => {
  const l = line();
  l.tx.send(frame(2, 3000, true), 0);
  l.deliver((i) => i === 1);
  l.tx.send(frame(3, 500), 66);
  l.deliver();
  assert.equal(l.frames.length, 0);
  l.feedback();
  assert.equal(l.queue.length, 1);
  l.deliver();
  assert.deepEqual(
    l.frames.map((f) => f.data.length),
    [3000, 500]
  );
  assert.equal(l.rx.stats.recovered, 1);
});

test('video: when a packet never comes, it gives up, asks for a key frame, and shows nothing broken meanwhile', () => {
  const l = line();
  l.tx.send(frame(2, 500, true), 0);
  l.deliver();
  l.tx.send(frame(3, 500), 66);
  l.deliver(() => true);
  l.tx.send(frame(5, 500), 133);
  l.deliver();
  l.wants.length = 0;
  for (let i = 0; i < 20; i++) {
    l.wait(50);
    l.feedback();
    l.deliver(() => true);
  }
  assert.equal(l.frames.length, 1);
  assert.ok(l.wants.includes('key'));
  l.tx.send(frame(7, 500), 1200);
  l.deliver();
  assert.equal(l.frames.length, 1, 'a frame built on a lost one is no use');
  l.tx.send(frame(8, 500, true), 1266);
  l.tx.send(frame(9, 400), 1333);
  l.deliver();
  assert.deepEqual(
    l.frames.slice(1).map((f) => [f.data.length, f.key]),
    [
      [500, true],
      [400, false],
    ]
  );
});

test('video: WebRTC’s RED wrapping, FEC packets, retransmissions, and padding are all understood', () => {
  const l = line();
  const wrap = (pt: number, seq: number, marker: boolean, payload: number[], ssrc = THEIRS) => {
    const raw = buildRtp({ marker, payloadType: pt, seq, timestamp: 9000, ssrc }, new Uint8Array(payload));
    l.rx.onRtp(parseRtp(raw)!, raw);
  };
  wrap(RED_PT, 10, false, [VP8_PT, 0x10, 2, 2]);
  wrap(RED_PT, 12, true, [VP8_PT, 0x00, 4]);
  wrap(RED_PT, 13, false, [ULPFEC_PT, 1, 2, 3]);
  wrap(VP8_PT, 14, false, []);
  wrap(RED_PT, 15, true, [VP8_PT, 0x10, 5]);
  assert.equal(l.frames.length, 0);
  wrap(VP8_RTX_PT, 700, false, [], videoRtxSsrc(false));
  wrap(VP8_RTX_PT, 701, false, [0, 11, 0x00, 3], videoRtxSsrc(false));
  assert.deepEqual(
    l.frames.map((f) => [...f.data]),
    [[2, 2, 3, 4], [5]]
  );
});

test('video: the sender starts with a key frame, stops while the connection is backed up, and follows the other side’s limits', () => {
  const l = line();
  l.tx.send(frame(3, 100), 0);
  assert.equal(l.queue.length, 0);
  assert.deepEqual(l.wants, ['key']);
  l.tx.send(frame(2, 100, true), 66);
  assert.equal(l.queue.length, 1);
  const before = l.tx.bitrate;
  l.backUp(true);
  l.tx.send(frame(3, 100), 133);
  assert.ok(l.tx.bitrate < before);
  l.backUp(false);
  l.tx.send(frame(5, 100), 200);
  l.wait(600);
  l.wants.length = 0;
  l.tx.send(frame(7, 100), 800);
  assert.equal(l.queue.length, 2, 'nothing between the backlog and the next key frame');
  assert.deepEqual(l.wants, ['key']);
  l.tx.onRtcp(parseRtcp(buildRemb(OURS, THEIRS, 60_000)));
  assert.ok(l.tx.bitrate <= 60_000);
  l.tx.onRtcp(parseRtcp(buildRemb(OURS, THEIRS, 5_000_000)));
  for (let i = 0; i < 60; i++) {
    l.wait(1000);
    l.tx.onRtcp(parseRtcp(buildReceiverReport(OURS, THEIRS, { fractionLost: 0, lost: 0, highestSeq: 1, jitter: 0 })));
  }
  assert.equal(l.tx.bitrate, MAX_SEND_BPS);
  l.wait(1000);
  l.tx.onRtcp(parseRtcp(buildReceiverReport(OURS, THEIRS, { fractionLost: 0.5, lost: 9, highestSeq: 1, jitter: 0 })));
  assert.ok(l.tx.bitrate < MAX_SEND_BPS);
});

test('video: packets that arrive later and later make the receiver ask for less', () => {
  const l = line();
  const rembs: number[] = [];
  const rx = new VideoReceiver({ localSsrc: OURS, remoteSsrc: THEIRS, sendRtcp: (p) => rembs.push(parseRtcp(p).remb || 0), frame: () => {}, now: () => t });
  let t = 0;
  for (let i = 0; i < 100; i++) {
    t += i < 50 ? 66 : 120;
    l.tx.send(frame(2, 500, true), i * 66);
    for (const p of l.queue.splice(0)) rx.onRtp(p.rtp, p.raw);
    rx.tick();
  }
  const seen = rembs.filter(Boolean);
  const top = Math.max(...seen);
  assert.ok(seen.indexOf(top) > 0, 'rises while packets keep up');
  assert.ok(seen[seen.length - 1] < top * 0.6, 'falls once they queue');
});

const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

function manager(video: boolean) {
  const sent: CallMessage[] = [];
  const records: CallRecord[] = [];
  const same = (p: Uint8Array) => p;
  const deps: CallDeps = {
    self: async () => ({ aci: 'self', deviceId: 2 }),
    send: async (_peer, msg) => void sent.push(msg),
    identityKeys: async () => ({ ours: new Uint8Array(32), theirs: new Uint8Array(32) }),
    openRelay: async () => ({ relayed: { ip: '203.0.113.1', port: 4000 }, onPeerData: null, onClosed: null, permit: () => Promise.resolve(), send: () => true, close() {} }) as never,
    newKeys: () => ({ publicKey: () => new Uint8Array(32).fill(3), srtp: () => ({ protectRtp: same, unprotectRtp: same, protectRtcp: same, unprotectRtcp: same }) }),
    newAudio: () => new CallAudio({ encode: () => new Uint8Array(40) }, { decode: (_p, n) => new Float32Array(n) }),
    record: (r) => records.push(r),
    syncEvent: () => {},
    log: () => {},
    video: () => video,
  };
  return { m: new CallManager(deps), sent, records };
}

const offer = (type: CallMessage_Offer_Type) =>
  create(CallMessageSchema, {
    offer: create(CallMessage_OfferSchema, { id: 9n, type, opaque: toBinary(OfferSchema, create(OfferSchema, { v4: create(ConnectionParametersV4Schema, { publicKey: new Uint8Array(32).fill(5), iceUfrag: 'peer', icePwd: 'p'.repeat(22) }) })) }),
  });

test('video: a video call rings as one with our camera off until it’s turned on, and is left alone where video can’t work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const env = { source: PEER, sourceDevice: 1, serverTimestamp: Date.now() };
  const h = manager(true);
  assert.equal(await h.m.handle(env, offer(CallMessage_Offer_Type.OFFER_VIDEO_CALL)), true);
  await flush();
  assert.equal(h.m.state!.video, true);
  h.m.accept();
  assert.equal(h.m.state!.localVideo, false);
  h.m.setVideo(true);
  assert.equal(h.m.state!.localVideo, true);
  h.m.hangup();
  assert.equal(h.records[0].video, true);

  const old = manager(false);
  assert.equal(await old.m.handle(env, offer(CallMessage_Offer_Type.OFFER_VIDEO_CALL)), false);
  assert.equal(old.m.state, null);
});

test('video: a placed video call offers video and asks for a bitrate the phone can take', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  for (const [can, type, bps] of [
    [true, CallMessage_Offer_Type.OFFER_VIDEO_CALL, 500_000n],
    [false, CallMessage_Offer_Type.OFFER_AUDIO_CALL, 2_000_000n],
  ] as const) {
    const h = manager(can);
    await h.m.startCall(PEER, true);
    const o = h.sent[0].offer!;
    assert.equal(o.type, type);
    assert.equal(fromBinary(OfferSchema, o.opaque).v4!.maxBitrateBps, bps);
    assert.equal(h.m.state!.localVideo, false);
    h.m.hangup();
  }
});

test('video: turning the camera off and on again carries on the packet numbers and the clock, and never reuses a number', () => {
  const sent: RtpPacket[] = [];
  const ice = { connected: true, send: () => true, close: () => {} };
  const srtp = {
    protectRtp: (packet: Uint8Array) => {
      const p = parseRtp(packet);
      if (p && p.ssrc === 1003) sent.push(p);
      return packet;
    },
    protectRtcp: (p: Uint8Array) => p,
  };
  const wants: string[] = [];
  const events = { wantVideoKey: () => wants.push('key'), videoBitrate: () => wants.push('bitrate') };
  const conn = new CallConnection(7n, 1, true, ice as any, srtp as any, events as any);
  try {
    conn.setSendingAudio(true);
    conn.setSendingVideo(true);
    conn.sendVideo(frame(2, 3000, true), 50_000);
    conn.sendVideo(frame(3, 500), 50_066);
    conn.setSendingVideo(false);
    conn.sendVideo(frame(5, 500), 50_133);
    assert.equal(sent.length, 4, 'nothing goes while it is off');
    conn.setSendingVideo(true);
    conn.sendVideo(frame(7, 500), 9);
    assert.equal(sent.length, 4, 'a new encoder starts from a key frame');
    conn.sendVideo(frame(8, 500, true), 10);
    conn.sendVideo(frame(9, 500), 76);
  } finally {
    conn.close();
  }
  assert.equal(sent.length, 6);
  for (let i = 1; i < sent.length; i++) assert.equal(sent[i].seq, (sent[i - 1].seq + 1) & 0xffff);
  const ahead = (a: number, b: number) => (a - b) | 0;
  assert.ok(ahead(sent[4].timestamp, sent[3].timestamp) > 0);
  assert.equal(ahead(sent[3].timestamp, sent[0].timestamp), 66 * 90);
  assert.equal(ahead(sent[5].timestamp, sent[4].timestamp), 66 * 90);
});
