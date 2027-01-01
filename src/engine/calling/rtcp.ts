/* The RTCP that 1:1 video needs (RFC 3550, RFC 4585, RFC 5104, and REMB): asking for key frames and lost packets, and telling the other side what arrives and how much to send. Signal turns on reduced-size RTCP, so these may travel alone. */

const PT_SENDER_REPORT = 200;
const PT_RECEIVER_REPORT = 201;
const PT_RTPFB = 205;
const PT_PSFB = 206;
const FMT_NACK = 1;
const FMT_PLI = 1;
const FMT_FIR = 4;
const FMT_REMB = 15;
const REMB_ID = 0x52454d42;
/** More lost packets than this in one request means a key frame is the better repair. */
const MAX_NACKS = 300;

export interface ReportBlock {
  ssrc: number;
  /** 0 to 1, since the last report. */
  fractionLost: number;
}

export interface RtcpFeedback {
  /** SSRCs a key frame is wanted for (PLI or FIR). */
  keyFrames: number[];
  nacks: Array<{ ssrc: number; seqs: number[] }>;
  /** The most the other side wants to receive, in bits per second. */
  remb: number | null;
  reports: ReportBlock[];
}

function packet(count: number, type: number, words: number): { bytes: Uint8Array; v: DataView } {
  const bytes = new Uint8Array(4 * (words + 1));
  const v = new DataView(bytes.buffer);
  bytes[0] = 0x80 | count;
  bytes[1] = type;
  v.setUint16(2, words);
  return { bytes, v };
}

export function buildPli(sender: number, media: number): Uint8Array {
  const { bytes, v } = packet(FMT_PLI, PT_PSFB, 2);
  v.setUint32(4, sender);
  v.setUint32(8, media);
  return bytes;
}

/** A generic NACK; `seqs` must be in sequence order. */
export function buildNack(sender: number, media: number, seqs: number[]): Uint8Array {
  const items: Array<[number, number]> = [];
  for (const seq of seqs) {
    const last = items[items.length - 1];
    const ahead = last ? (seq - last[0]) & 0xffff : 0;
    if (last && ahead >= 1 && ahead <= 16) last[1] |= 1 << (ahead - 1);
    else items.push([seq, 0]);
  }
  const { bytes, v } = packet(FMT_NACK, PT_RTPFB, 2 + items.length);
  v.setUint32(4, sender);
  v.setUint32(8, media);
  items.forEach(([pid, mask], i) => {
    v.setUint16(12 + 4 * i, pid);
    v.setUint16(14 + 4 * i, mask);
  });
  return bytes;
}

export function buildRemb(sender: number, media: number, bps: number): Uint8Array {
  const { bytes, v } = packet(FMT_REMB, PT_PSFB, 5);
  let exp = 0;
  let mantissa = Math.max(0, Math.floor(bps));
  while (mantissa > 0x3ffff) {
    mantissa = Math.floor(mantissa / 2);
    exp++;
  }
  v.setUint32(4, sender);
  v.setUint32(12, REMB_ID);
  v.setUint32(16, ((1 << 24) | (exp << 18) | mantissa) >>> 0);
  v.setUint32(20, media);
  return bytes;
}

export interface ReceptionReport {
  fractionLost: number;
  lost: number;
  highestSeq: number;
  jitter: number;
}

export function buildReceiverReport(sender: number, media: number, r: ReceptionReport): Uint8Array {
  const { bytes, v } = packet(1, PT_RECEIVER_REPORT, 7);
  v.setUint32(4, sender);
  v.setUint32(8, media);
  const fraction = Math.max(0, Math.min(255, Math.floor(r.fractionLost * 256)));
  v.setUint32(12, ((fraction << 24) | (Math.max(0, Math.min(0x7fffff, r.lost)) & 0xffffff)) >>> 0);
  v.setUint32(16, r.highestSeq >>> 0);
  v.setUint32(20, Math.max(0, Math.floor(r.jitter)) >>> 0);
  return bytes;
}

/** Joins packets into one compound packet. */
export function compound(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Reads the feedback out of a decrypted RTCP packet; anything malformed ends the parse with what came before it. */
export function parseRtcp(b: Uint8Array): RtcpFeedback {
  const out: RtcpFeedback = { keyFrames: [], nacks: [], remb: null, reports: [] };
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let off = 0;
  while (off + 8 <= b.length) {
    const end = off + 4 * (v.getUint16(off + 2) + 1);
    if (b[off] >> 6 !== 2 || end > b.length) break;
    const count = b[off] & 0x1f;
    const type = b[off + 1];
    if (type === PT_SENDER_REPORT || type === PT_RECEIVER_REPORT) {
      let at = off + (type === PT_SENDER_REPORT ? 28 : 8);
      for (let i = 0; i < count && at + 24 <= end; i++, at += 24) out.reports.push({ ssrc: v.getUint32(at), fractionLost: b[at + 4] / 256 });
    } else if (type === PT_PSFB && count === FMT_PLI && off + 12 <= end) {
      out.keyFrames.push(v.getUint32(off + 8));
    } else if (type === PT_PSFB && count === FMT_FIR) {
      for (let at = off + 12; at + 8 <= end; at += 8) out.keyFrames.push(v.getUint32(at));
    } else if (type === PT_PSFB && count === FMT_REMB && off + 20 <= end && v.getUint32(off + 12) === REMB_ID) {
      const word = v.getUint32(off + 16);
      out.remb = (word & 0x3ffff) * Math.pow(2, (word >> 18) & 0x3f);
    } else if (type === PT_RTPFB && count === FMT_NACK && off + 12 <= end) {
      const seqs: number[] = [];
      for (let at = off + 12; at + 4 <= end && seqs.length < MAX_NACKS; at += 4) {
        const pid = v.getUint16(at);
        const mask = v.getUint16(at + 2);
        seqs.push(pid);
        for (let i = 0; i < 16; i++) if (mask & (1 << i)) seqs.push((pid + i + 1) & 0xffff);
      }
      out.nacks.push({ ssrc: v.getUint32(off + 8), seqs });
    }
    off = end;
  }
  return out;
}
