import { getSocket, request } from './api.js';
import { openMic, applyOutput, audioEvents } from './devices.js';

/**
 * Group voice chat: a WebRTC mesh (everyone connects to everyone), which is
 * ideal for a group of friends (up to ~8). Audio goes peer-to-peer; the
 * server only relays the handshake, and TURN relays audio when a direct
 * path is impossible.
 */
export class Voice extends EventTarget {
  constructor() {
    super();
    this.active = false;
    this.muted = false;
    this.deafened = false;
    this.speaking = false;
    this.peers = new Map(); // peerId -> { pc, audio, pending: [] }
    this.iceServers = [];
    this.stream = null;

    const socket = getSocket();
    this.handlers = {
      'rtc:signal': (msg) => this.onSignal(msg),
      'voice:peer-left': ({ peerId }) => this.closePeer(peerId),
    };
    for (const [ev, fn] of Object.entries(this.handlers)) socket.on(ev, fn);

    // Settings → Audio: switch the microphone live, move voices to the new output.
    this.onPrefs = (e) => {
      if (e.detail.some((k) => k === 'micId' || k === 'processing')) this.switchMic();
      if (e.detail.includes('voiceOutId')) for (const p of this.peers.values()) applyOutput(p.audio, 'voice');
    };
    audioEvents.addEventListener('change', this.onPrefs);
  }

  /** Swap in the chosen microphone without dropping the call. */
  async switchMic() {
    if (!this.active || this.switching) return;
    this.switching = true;
    try {
      const next = await openMic();
      const track = next.getAudioTracks()[0];
      if (!this.active) return next.getTracks().forEach((t) => t.stop());
      for (const p of this.peers.values()) {
        const sender = p.pc.getSenders().find((s) => s.track?.kind === 'audio') || p.pc.getSenders()[0];
        if (sender) await sender.replaceTrack(track).catch(() => {});
      }
      const old = this.stream;
      this.stream = next;
      this.watchTrack();
      this.applyMute();
      this.stopLevelMeter();
      this.startLevelMeter();
      old?.getTracks().forEach((t) => t.stop());
      this.emitChange();
    } catch (err) {
      console.warn('[voice] could not switch microphone', err);
    } finally {
      this.switching = false;
    }
  }

  /** An unplugged microphone ends its track: fall back to another one. */
  watchTrack() {
    const track = this.stream?.getAudioTracks()[0];
    if (track) track.onended = () => this.active && this.switchMic();
  }

  emitChange() {
    this.dispatchEvent(new Event('change'));
  }

  async join() {
    if (this.active) return;
    this.stream = await openMic();
    this.watchTrack();
    this.applyMute();
    this.startLevelMeter();
    const { peers, iceServers } = await request('voice:join');
    this.iceServers = iceServers;
    this.active = true;
    for (const p of peers) this.connect(p.peerId, true);
    this.sendState();
    this.emitChange();
  }

  leave() {
    if (!this.active && !this.stream) return;
    getSocket()?.emit('voice:leave');
    for (const id of [...this.peers.keys()]) this.closePeer(id);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.stopLevelMeter();
    this.active = false;
    this.speaking = false;
    this.emitChange();
  }

  toggleMute() {
    this.muted = !this.muted;
    if (!this.muted && this.deafened) this.deafened = false;
    this.applyMute();
    this.applyDeafen();
    this.sendState();
    this.emitChange();
  }

  toggleDeafen() {
    this.deafened = !this.deafened;
    if (this.deafened) this.muted = true;
    this.applyMute();
    this.applyDeafen();
    this.sendState();
    this.emitChange();
  }

  applyMute() {
    this.stream?.getAudioTracks().forEach((t) => (t.enabled = !this.muted));
  }

  applyDeafen() {
    for (const p of this.peers.values()) if (p.audio) p.audio.muted = this.deafened;
  }

  sendState() {
    getSocket()?.emit('voice:state', { muted: this.muted, speaking: this.speaking && !this.muted });
  }

  connect(peerId, initiator) {
    this.closePeer(peerId);
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const peer = { pc, audio: null, pending: [], makingOffer: false };
    this.peers.set(peerId, peer);

    for (const track of this.stream?.getTracks() || []) pc.addTrack(track, this.stream);

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) getSocket()?.emit('rtc:signal', { to: peerId, data: { candidate } });
    };
    pc.ontrack = ({ streams }) => {
      if (!peer.audio) {
        peer.audio = new Audio();
        peer.audio.autoplay = true;
      }
      peer.audio.srcObject = streams[0];
      peer.audio.muted = this.deafened;
      applyOutput(peer.audio, 'voice');
      peer.audio.play().catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') pc.restartIce();
      this.emitChange();
    };
    if (initiator) {
      pc.onnegotiationneeded = async () => {
        try {
          peer.makingOffer = true;
          await pc.setLocalDescription();
          getSocket()?.emit('rtc:signal', { to: peerId, data: { sdp: pc.localDescription } });
        } finally {
          peer.makingOffer = false;
        }
      };
    }
    return peer;
  }

  async onSignal({ from, data }) {
    if (!this.active) return;
    let peer = this.peers.get(from);
    try {
      if (data.sdp) {
        if (data.sdp.type === 'offer') {
          // Only the newcomer sends offers, so an offer for a peer we
          // already know means they reconnected: start fresh.
          if (!peer || peer.makingOffer || peer.pc.signalingState !== 'stable') peer = this.connect(from, false);
          await peer.pc.setRemoteDescription(data.sdp);
          await peer.pc.setLocalDescription();
          getSocket()?.emit('rtc:signal', { to: from, data: { sdp: peer.pc.localDescription } });
        } else if (peer) {
          await peer.pc.setRemoteDescription(data.sdp);
        }
        for (const c of peer?.pending.splice(0) || []) await peer.pc.addIceCandidate(c).catch(() => {});
      } else if (data.candidate) {
        if (!peer) peer = this.connect(from, false);
        if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate).catch(() => {});
        else peer.pending.push(data.candidate);
      }
    } catch (err) {
      console.warn('[voice] signal error', err);
    }
  }

  closePeer(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    peer.pc.close();
    if (peer.audio) {
      peer.audio.srcObject = null;
    }
    this.peers.delete(peerId);
    this.emitChange();
  }

  startLevelMeter() {
    const ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(this.stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    let loudFor = 0;
    let quietFor = 0;
    this.meter = { ctx, timer: null };
    this.meter.timer = setInterval(() => {
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const v of data) sum += (v - 128) ** 2;
      const rms = Math.sqrt(sum / data.length);
      const loud = rms > 6 && !this.muted;
      loudFor = loud ? loudFor + 1 : 0;
      quietFor = loud ? 0 : quietFor + 1;
      const next = this.speaking ? quietFor < 6 : loudFor >= 2;
      if (next !== this.speaking) {
        this.speaking = next;
        this.sendState();
        this.emitChange();
      }
    }, 60);
  }

  stopLevelMeter() {
    if (!this.meter) return;
    clearInterval(this.meter.timer);
    this.meter.ctx.close().catch(() => {});
    this.meter = null;
  }

  destroy() {
    this.leave();
    audioEvents.removeEventListener('change', this.onPrefs);
    const socket = getSocket();
    for (const [ev, fn] of Object.entries(this.handlers)) socket?.off(ev, fn);
  }
}
