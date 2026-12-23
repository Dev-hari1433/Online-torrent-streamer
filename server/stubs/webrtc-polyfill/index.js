// WebTorrent imports these names at load time even when WebRTC is disabled. The
// real package needs a native binary fetched by an install script, so any
// `npm ci --ignore-scripts` install (Docker, README) could not start a torrent.
class WebRtcUnavailable {
  constructor () {
    throw new Error('WebRTC is disabled in this server')
  }
}
export const RTCPeerConnection = WebRtcUnavailable
export const RTCSessionDescription = WebRtcUnavailable
export const RTCIceCandidate = WebRtcUnavailable
export default { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate }
