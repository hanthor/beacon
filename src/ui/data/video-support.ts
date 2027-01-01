/* Whether this phone can do video calls: it borrows WebRTC's codecs through encoded transforms, which KaiOS 4.0's Gecko 123 has and KaiOS 3.x's Gecko 84 doesn't. */

export function videoSupported(): boolean {
  const g = globalThis as { RTCRtpScriptTransform?: unknown; RTCPeerConnection?: unknown };
  return typeof g.RTCRtpScriptTransform === 'function' && typeof g.RTCPeerConnection === 'function';
}
