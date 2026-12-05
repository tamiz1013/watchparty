import { getSocket, request } from './api.js';
import { openMic, applyOutput, audioEvents, audioPrefs } from './devices.js';
import { VoiceGate } from './voicegate.js';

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
      if (e.detail.includes('voiceGate')) this.gate?.setEnabled(audioPrefs.voiceGate !== false);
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
      if (!this.active) return next.getTracks().forEach((t) => t.stop());
      const oldGate = this.gate;
      this.gate = this.makeGate(next);
      const track = this.gate.track;
      for (const p of this.peers.values()) {
        const sender = p.pc.getSenders().find((s) => s.track?.kind === 'audio') || p.pc.getSenders()[0];
        if (sender) await sender.replaceTrack(track).catch(() => {});
      }
      const old = this.stream;
      this.stream = next;
      this.watchTrack();
      this.applyMute();
      oldGate?.destroy();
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
    this.gate = this.makeGate(this.stream);
    this.watchTrack();
    this.applyMute();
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
    this.gate?.destroy();
    this.gate = null;
    this.active = false;
    this.speaking = false;
    this.emitChange();
  }

  /**
   * Browsers keep a page's sound off until it is touched once, and after a
   * reload voice rejoins before that. Call on the first tap or key press.
   */
  unlockAudio() {
    if (this.gate?.ctx.state === 'suspended') this.gate.ctx.resume().catch(() => {});
    for (const p of this.peers.values()) if (p.audio?.srcObject && p.audio.paused) p.audio.play().catch(() => {});
  }

  get audioLocked() {
    return this.gate?.ctx.state === 'suspended' || [...this.peers.values()].some((p) => p.audio?.srcObject && p.audio.paused);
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

    // What friends hear: the microphone after the voice gate.
    if (this.gate) pc.addTrack(this.gate.track, this.gate.stream);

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

  /** Microphone → voice gate (keeps the movie out) → friends; also drives the speaking dot. */
  makeGate(stream) {
    return new VoiceGate(stream, {
      enabled: audioPrefs.voiceGate !== false,
      onSpeaking: (on) => {
        const next = on && !this.muted;
        if (next === this.speaking) return;
        this.speaking = next;
        this.sendState();
        this.emitChange();
      },
    });
  }

  destroy() {
    this.leave();
    audioEvents.removeEventListener('change', this.onPrefs);
    const socket = getSocket();
    for (const [ev, fn] of Object.entries(this.handlers)) socket?.off(ev, fn);
  }
}
