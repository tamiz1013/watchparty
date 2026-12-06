import { h, icon, modal, toast } from './ui.js';

/*
 * Audio devices: which microphone you talk into, and where you hear your
 * friends and the movie. Choices are kept in this browser.
 *
 * Picking an output needs HTMLMediaElement.setSinkId (Chrome, Edge, Firefox).
 * Safari and iPhones always play through the system output.
 */
const KEY = 'watchparty.audio.v1';
const DEFAULTS = { micId: '', voiceOutId: '', movieOutId: '', processing: true, voiceGate: true, micGain: 1, voiceVolume: 1 };

export const audioPrefs = { ...DEFAULTS };
try {
  Object.assign(audioPrefs, JSON.parse(localStorage.getItem(KEY) || '{}'));
} catch {
  /* ignore */
}

/** Fires 'change' with detail = the keys that changed. */
export const audioEvents = new EventTarget();

export function setAudioPrefs(patch) {
  const changed = Object.keys(patch).filter((k) => audioPrefs[k] !== patch[k]);
  if (!changed.length) return;
  Object.assign(audioPrefs, patch);
  localStorage.setItem(KEY, JSON.stringify(audioPrefs));
  audioEvents.dispatchEvent(new CustomEvent('change', { detail: changed }));
}

export const canChooseOutput = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
export const canUseMic = !!navigator.mediaDevices?.getUserMedia;

export function micConstraints(deviceId = audioPrefs.micId) {
  const p = audioPrefs.processing !== false;
  return { deviceId: deviceId ? { exact: deviceId } : undefined, echoCancellation: p, noiseSuppression: p, autoGainControl: p, channelCount: 1 };
}

/** The chosen microphone, or the default one when it has been unplugged. */
export async function openMic(deviceId = audioPrefs.micId) {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: micConstraints(deviceId), video: false });
  } catch (err) {
    if (!deviceId || !['OverconstrainedError', 'NotFoundError', 'NotReadableError'].includes(err.name)) throw err;
    toast('Your chosen microphone is not available — using the default one', 'info', 5000);
    return navigator.mediaDevices.getUserMedia({ audio: micConstraints(''), video: false });
  }
}

/** Send an <audio>/<video> element to the chosen output ('voice' or 'movie'). */
export async function applyOutput(el, kind) {
  if (!el || !canChooseOutput) return;
  const id = (kind === 'movie' ? audioPrefs.movieOutId : audioPrefs.voiceOutId) || '';
  if (el.sinkId === id) return;
  try {
    await el.setSinkId(id);
  } catch (err) {
    console.warn('[audio] could not switch output', err);
    if (id) await el.setSinkId('').catch(() => {});
  }
}

export async function listDevices() {
  const all = (await navigator.mediaDevices?.enumerateDevices?.().catch(() => [])) || [];
  const pick = (kind) => all.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  const inputs = pick('audioinput');
  const outputs = pick('audiooutput');
  return { inputs, outputs, labeled: all.some((d) => d.kind === 'audioinput' && d.label) };
}

/** A short two-note chime through the given output. */
export async function playTestSound(sinkId) {
  const ctx = new AudioContext();
  const dest = ctx.createMediaStreamDestination();
  const t = ctx.currentTime + 0.05;
  for (const [i, f] of [660, 880].entries()) {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.frequency.value = f;
    g.gain.setValueAtTime(0, t + i * 0.22);
    g.gain.linearRampToValueAtTime(0.25, t + i * 0.22 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.22 + 0.4);
    osc.connect(g).connect(dest);
    osc.start(t + i * 0.22);
    osc.stop(t + i * 0.22 + 0.45);
  }
  const el = new Audio();
  el.srcObject = dest.stream;
  if (canChooseOutput) await el.setSinkId(sinkId || '').catch(() => {});
  await el.play().catch(() => {});
  setTimeout(() => {
    el.pause();
    el.srcObject = null;
    ctx.close().catch(() => {});
  }, 1000);
}

const deviceName = (d, i, kind) => d.label || `${kind} ${i + 1}`;

/** Settings → Audio: microphone, where voices play, where the movie plays. */
export function openAudioSettings() {
  let preview = null; // { stream, ctx, raf }
  let devices = { inputs: [], outputs: [], labeled: false };

  const micSelect = h('select.input', { onchange: () => setAudioPrefs({ micId: micSelect.value }) || startPreview() });
  const voiceSelect = h('select.input', { onchange: () => setAudioPrefs({ voiceOutId: voiceSelect.value }) });
  const movieSelect = h('select.input', { onchange: () => setAudioPrefs({ movieOutId: movieSelect.value }) });
  const meterFill = h('div');
  const meter = h('div.level-meter', { title: 'Microphone level' }, meterFill);
  const micNote = h('p.hint');
  const allowBtn = h('button.btn.sm.hidden', { type: 'button', onclick: () => allowAndRefresh() }, icon('mic'), 'Show device names');
  const processing = h('input', { type: 'checkbox', checked: audioPrefs.processing !== false, onchange: () => setAudioPrefs({ processing: processing.checked }) || startPreview() });
  const gateBox = h('input', { type: 'checkbox', checked: audioPrefs.voiceGate !== false, onchange: () => setAudioPrefs({ voiceGate: gateBox.checked }) });

  // Volume sliders: 0–200%, 100% = as the browser gives it.
  const level = (key, label, hint) => {
    const out = h('span.level-value');
    const input = h('input.level-slider', { type: 'range', min: '0', max: '200', step: '5', 'aria-label': label });
    const show = () => (out.textContent = `${Math.round((Number(audioPrefs[key]) || 0) * 100)}%`);
    input.value = String(Math.round((Number.isFinite(Number(audioPrefs[key])) ? Number(audioPrefs[key]) : 1) * 100));
    input.addEventListener('input', () => {
      setAudioPrefs({ [key]: Number(input.value) / 100 });
      show();
      if (key === 'micGain' && preview) preview.gain.gain.value = Number(input.value) / 100;
    });
    const reset = h('button.btn.xs.ghost', { type: 'button', title: 'Back to 100%', onclick: () => ((input.value = '100'), input.dispatchEvent(new Event('input'))) }, 'Reset');
    show();
    return h('div.field.level-field', h('label', label, out), h('div.row.level-row', icon(key === 'micGain' ? 'mic' : 'volume'), input, reset), hint ? h('span.hint', hint) : null);
  };
  const micLevel = level('micGain', 'Microphone volume', 'How loud friends hear you. Watch the bar below while you speak.');
  const voiceLevel = level('voiceVolume', 'Friends’ voices volume', 'Above 100% makes quiet friends louder. The movie’s own volume is on the player.');

  const testBtn = (select) => h('button.btn.sm', { type: 'button', title: 'Play a test sound', onclick: () => playTestSound(select.value) }, icon('volume'), 'Test');

  const outputRows = canChooseOutput
    ? [
        h('div.field', h('label', 'Friends’ voices'), h('div.row.device-row', voiceSelect, testBtn(voiceSelect))),
        h('div.field', h('label', 'Movie sound'), h('div.row.device-row', movieSelect, testBtn(movieSelect)), h('span.hint', 'For videos from the library. YouTube always plays through the system output.')),
      ]
    : [h('p.hint.notice', icon('speaker'), 'This browser always plays sound through your device’s output. Choose it in your system sound settings (on an iPhone: Control Center → AirPlay).')];

  const body = h(
    'div.audio-settings',
    h(
      'section',
      h('h4', 'Microphone'),
      canUseMic
        ? [h('div.field', h('div.row.device-row', micSelect, allowBtn)), micLevel, meter, micNote, h('label.check', processing, h('span', 'Clean up my voice (noise suppression and echo cancellation)')), h('label.check', gateBox, h('span', 'Only send my voice while I talk', h('small.hint', 'Keeps the movie from your speakers out of the call, so friends don’t hear it twice.')))]
        : h('p.hint', 'Voice chat needs a secure (https) address.')
    ),
    h('section', h('h4', 'Speakers / headphones'), voiceLevel, outputRows, h('p.hint', '🎧 Headphones stop the movie from echoing back to your friends.'))
  );

  function fill(select, list, current, kind) {
    const opts = [h('option', { value: '' }, 'System default'), ...list.map((d, i) => h('option', { value: d.deviceId }, deviceName(d, i, kind)))];
    if (current && !list.some((d) => d.deviceId === current)) opts.push(h('option', { value: current }, devices.labeled ? 'Not connected' : 'Your saved choice'));
    select.replaceChildren(...opts);
    select.value = current || '';
  }

  async function refresh() {
    devices = await listDevices();
    fill(micSelect, devices.inputs, audioPrefs.micId, 'Microphone');
    fill(voiceSelect, devices.outputs, audioPrefs.voiceOutId, 'Speaker');
    fill(movieSelect, devices.outputs, audioPrefs.movieOutId, 'Speaker');
    allowBtn.classList.toggle('hidden', devices.labeled);
  }

  async function allowAndRefresh() {
    await startPreview();
    await refresh();
  }

  function stopPreview() {
    if (!preview) return;
    cancelAnimationFrame(preview.raf);
    preview.stream.getTracks().forEach((t) => t.stop());
    preview.ctx.close().catch(() => {});
    preview = null;
    meterFill.style.width = '0%';
  }

  async function startPreview() {
    stopPreview();
    if (!canUseMic || closed) return;
    let stream;
    try {
      stream = await openMic(audioPrefs.micId);
    } catch (err) {
      micNote.textContent = err.name === 'NotAllowedError' ? 'Microphone access is blocked. Allow it in the browser’s address bar to talk and to see device names.' : err.name === 'NotFoundError' ? 'No microphone found.' : `Could not open the microphone (${err.message}).`;
      return;
    }
    if (closed) return stream.getTracks().forEach((t) => t.stop());
    micNote.textContent = 'Speak: the bar moves when your microphone hears you.';
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    const gain = ctx.createGain();
    gain.gain.value = Number.isFinite(Number(audioPrefs.micGain)) ? Number(audioPrefs.micGain) : 1;
    ctx.createMediaStreamSource(stream).connect(gain).connect(analyser);
    const data = new Float32Array(analyser.fftSize);
    preview = { stream, ctx, gain, raf: 0 };
    const draw = () => {
      analyser.getFloatTimeDomainData(data); // float: shows levels above 100% too
      let sum = 0;
      for (const v of data) sum += v * v;
      const rms = Math.sqrt(sum / data.length) * 128;
      meterFill.style.width = `${Math.min(100, rms * 3.2)}%`;
      if (preview) preview.raf = requestAnimationFrame(draw);
    };
    draw();
    if (!devices.labeled) refresh();
  }

  let closed = false;
  const onDeviceChange = () => refresh();
  navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);

  modal({
    title: 'Audio',
    description: 'Your microphone, how loud you and your friends are, and where you hear them and the movie. Saved on this device.',
    wide: true,
    body,
    actions: [{ label: 'Done', kind: 'primary', submit: true }],
    onClose: () => {
      closed = true;
      stopPreview();
      navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
    },
  });
  refresh().then(() => {
    // Only listen to the microphone when the browser already allows it, so
    // opening this window does not pop a permission prompt by itself.
    navigator.permissions
      ?.query({ name: 'microphone' })
      .then((p) => (p.state === 'granted' ? startPreview() : (micNote.textContent = 'Press “Show device names” to allow the microphone and test it.')))
      .catch(() => (devices.labeled ? startPreview() : (micNote.textContent = 'Press “Show device names” to allow the microphone and test it.')));
  });
}
