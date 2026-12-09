/*
 * Ambient noise mixer for the Pomodoro page (Noisli / soft-murmur style).
 * Synthesizes 9 mixable soundscapes purely with the Web Audio API (zero external audio files,
 * works offline) and remembers the mix per device in localStorage.
 */

const AMBIENT_STORAGE_KEY = 'minuet_ambient_noise';

const AMBIENT_SOUNDS = [
	{ id: 'rain', label: 'Rain', defaultVolume: 0.55, baseGain: 0.42 },
	{ id: 'thunder', label: 'Thunder', defaultVolume: 0.45, baseGain: 0.65 },
	{ id: 'wind', label: 'Wind', defaultVolume: 0.50, baseGain: 0.48 },
	{ id: 'waves', label: 'Waves', defaultVolume: 0.55, baseGain: 0.48 },
	{ id: 'fire', label: 'Fire', defaultVolume: 0.55, baseGain: 0.55 },
	{ id: 'murmur', label: 'Murmur', defaultVolume: 0.50, baseGain: 0.50 },
	{ id: 'white', label: 'White', defaultVolume: 0.40, baseGain: 0.16 },
	{ id: 'pink', label: 'Pink', defaultVolume: 0.45, baseGain: 0.28 },
	{ id: 'brown', label: 'Brown', defaultVolume: 0.50, baseGain: 0.48 },
];

const AMBIENT_SOUND_MAP = Object.fromEntries(AMBIENT_SOUNDS.map(s => [s.id, s]));

const AMBIENT_PRESETS = [
	{ id: 'focus', label: 'Focus', mix: { brown: 0.55, rain: 0.25 } },
	{ id: 'rainy', label: 'Rainy day', mix: { rain: 0.65, thunder: 0.35, wind: 0.25 } },
	{ id: 'cafe', label: 'Coffee shop', mix: { murmur: 0.60, rain: 0.30 } },
	{ id: 'seaside', label: 'Seaside', mix: { waves: 0.65, wind: 0.30 } },
	{ id: 'hearth', label: 'Cozy fire', mix: { fire: 0.65, rain: 0.35 } },
];

/* Minimal stroke icons (24x24 viewBox) so every sound is recognisable at a glance in both themes. */
const AMBIENT_ICONS = {
	rain: '<path d="M7 14a4 4 0 0 1 .6-7.95A5 5 0 0 1 17.5 8a3.5 3.5 0 0 1 .5 6.96"/><path d="M8 17l-1 3M12 17l-1 3M16 17l-1 3"/>',
	thunder: '<path d="M6.5 14a4 4 0 0 1 .6-7.95A5 5 0 0 1 17 8a3.5 3.5 0 0 1 .5 6.96"/><path d="M13 13l-2.5 4h3L11.5 21"/>',
	wind: '<path d="M3 8h11a2.5 2.5 0 1 0-2.5-2.5"/><path d="M3 12h15a2.5 2.5 0 1 1-2.5 2.5"/><path d="M3 16h8a2 2 0 1 1-2 2"/>',
	waves: '<path d="M2 9c2-2 4-2 6 0s4 2 6 0 4-2 6 0"/><path d="M2 14c2-2 4-2 6 0s4 2 6 0 4-2 6 0"/><path d="M2 19c2-2 4-2 6 0s4 2 6 0 4-2 6 0"/>',
	fire: '<path d="M12 3c.5 3-2 4.5-2 7a2 2 0 0 0 4 0c0-1.2-.5-2-1-3 2.5 1.5 4 4 4 7a5 5 0 0 1-10 0c0-3.5 2.5-6.5 5-11z"/>',
	murmur: '<path d="M4 11a6 6 0 0 1 11.2-3"/><path d="M7 11a3 3 0 0 1 5.6-1.5"/><path d="M5 17c1.5-2 4-3 6-3s4.5 1 6 3"/><path d="M17.5 9.5c1.2 1.2 1.2 3.8 0 5"/><path d="M20 7.5c2 2.2 2 6.8 0 9"/>',
	white: '<path d="M3 12h2l1.5-5 2 10 2-8 2 6 1.5-4 1.5 3 1.5-2H21"/>',
	pink: '<path d="M3 13c1.5-4 3-4 4.5 0s3 4 4.5 0 3-5 4.5-1 2.5 3 4.5 1"/>',
	brown: '<path d="M3 15c2.5-5 5-5 7.5 0s5 5 7.5 0c1-2 2-2.5 3-2"/>',
	play: '<polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/>',
	pause: '<rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/>',
	volume: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/>',
	muted: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M22 9l-6 6M16 9l6 6"/>',
};

function clampUnit(value, fallback = 0) {
	const num = Number(value);
	if (!Number.isFinite(num)) return fallback;
	return Math.max(0, Math.min(1, num));
}

/* Human hearing is logarithmic; a curved taper makes low slider positions feel smooth and natural. */
function perceptualGain(level) {
	const clamped = clampUnit(level, 0);
	return clamped === 0 ? 0 : Math.pow(clamped, 1.8);
}

/*
 * Creates a seamless looping noise AudioBuffer of the requested colour.
 * A short crossfade over the loop boundary prevents any audible seam when looping.
 */
function createNoiseBuffer(ctx, type, seconds = 6) {
	const sampleRate = ctx.sampleRate || 44100;
	const length = Math.max(sampleRate, Math.floor(sampleRate * seconds));
	const buffer = ctx.createBuffer(1, length, sampleRate);
	const data = buffer.getChannelData(0);

	if (type === 'white') {
		for (let i = 0; i < length; i++) {
			data[i] = Math.random() * 2 - 1;
		}
	} else if (type === 'pink') {
		// Paul Kellet's 7-stage IIR pink noise approximation (-3 dB/octave).
		let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
		for (let i = 0; i < length; i++) {
			const w = Math.random() * 2 - 1;
			b0 = 0.99886 * b0 + w * 0.0555179;
			b1 = 0.99332 * b1 + w * 0.0750759;
			b2 = 0.96900 * b2 + w * 0.1538520;
			b3 = 0.86650 * b3 + w * 0.3104856;
			b4 = 0.55000 * b4 + w * 0.5329522;
			b5 = -0.7616 * b5 - w * 0.0168980;
			data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
			b6 = w * 0.115926;
		}
	} else if (type === 'brown') {
		let last = 0;
		for (let i = 0; i < length; i++) {
			const w = Math.random() * 2 - 1;
			last = (last + 0.02 * w) / 1.02;
			data[i] = last * 3.2;
		}
	} else if (type === 'crackle') {
		// Sparse organic fire embers: mostly silence with soft random short crackles & pops.
		let decay = 0;
		for (let i = 0; i < length; i++) {
			if (Math.random() < 0.00055) {
				const amp = 0.25 + Math.random() * 0.75;
				decay = (Math.random() < 0.5 ? 1 : -1) * amp;
			}
			data[i] = decay;
			decay *= 0.92;
		}
	}

	// Crossfade the last 50ms into the first 50ms so looping is click-free.
	const fade = Math.min(Math.floor(sampleRate * 0.05), Math.floor(length / 4));
	for (let i = 0; i < fade; i++) {
		const t = i / fade;
		const tail = length - fade + i;
		data[i] = data[i] * t + data[tail] * (1 - t);
	}
	return buffer;
}

/*
 * Pure Web Audio sound synthesis engine.
 * Each sound channel connects to a shared masterGain -> compressor -> destination bus.
 */
class AmbientAudioEngine {
	constructor(AudioContextCtor = (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) || null) {
		this.AudioContextCtor = AudioContextCtor;
		this.ctx = null;
		this.masterGain = null;
		this.compressor = null;
		this.buffers = {};
		this.channels = new Map();
		this.suspendTimer = null;
	}

	ensureContext() {
		if (this.ctx) return this.ctx;
		if (!this.AudioContextCtor) return null;
		const ctx = new this.AudioContextCtor();
		const master = ctx.createGain();
		master.gain.value = 0;

		if (typeof ctx.createDynamicsCompressor === 'function') {
			const comp = ctx.createDynamicsCompressor();
			comp.threshold.value = -10;
			comp.knee.value = 18;
			comp.ratio.value = 4;
			comp.attack.value = 0.01;
			comp.release.value = 0.2;
			master.connect(comp);
			comp.connect(ctx.destination);
			this.compressor = comp;
		} else {
			master.connect(ctx.destination);
		}

		this.ctx = ctx;
		this.masterGain = master;
		return ctx;
	}

	getBuffer(type, seconds = 6) {
		const key = `${type}:${seconds}`;
		if (!this.buffers[key]) {
			this.buffers[key] = createNoiseBuffer(this.ctx, type, seconds);
		}
		return this.buffers[key];
	}

	makeLoopSource(type, seconds = 6, offset = 0) {
		const src = this.ctx.createBufferSource();
		src.buffer = this.getBuffer(type, seconds);
		src.loop = true;
		src.start(0, offset % seconds);
		return src;
	}

	makeLfo(freq, depth, targetParam) {
		const osc = this.ctx.createOscillator();
		const gain = this.ctx.createGain();
		osc.type = 'sine';
		osc.frequency.value = freq;
		gain.gain.value = depth;
		osc.connect(gain);
		gain.connect(targetParam);
		osc.start();
		return { osc, gain };
	}

	createChannel(id) {
		const ctx = this.ctx;
		const out = ctx.createGain();
		out.gain.value = 0;
		out.connect(this.masterGain);

		const sources = [];
		const timers = [];

		if (id === 'rain') {
			// Warm steady rain wash.
			const wash = this.makeLoopSource('pink', 7, 0);
			const bp = ctx.createBiquadFilter();
			bp.type = 'bandpass';
			bp.frequency.value = 1350;
			bp.Q.value = 0.45;
			const lp = ctx.createBiquadFilter();
			lp.type = 'lowpass';
			lp.frequency.value = 4600;
			wash.connect(bp);
			bp.connect(lp);
			lp.connect(out);
			sources.push(wash);

			// Subtle droplet pattering layer with gentle intensity swell.
			const drops = this.makeLoopSource('white', 5, 1.3);
			const dp = ctx.createBiquadFilter();
			dp.type = 'bandpass';
			dp.frequency.value = 2900;
			dp.Q.value = 1.1;
			const dGain = ctx.createGain();
			dGain.gain.value = 0.14;
			const lfo = this.makeLfo(0.16, 0.04, dGain.gain);
			drops.connect(dp);
			dp.connect(dGain);
			dGain.connect(out);
			sources.push(drops, lfo.osc);
		} else if (id === 'thunder') {
			// Subtle distant storm rumble floor.
			const bed = this.makeLoopSource('brown', 8, 0);
			const bedLp = ctx.createBiquadFilter();
			bedLp.type = 'lowpass';
			bedLp.frequency.value = 105;
			bedLp.Q.value = 0.7;
			const bedGain = ctx.createGain();
			bedGain.gain.value = 0.25;
			bed.connect(bedLp);
			bedLp.connect(bedGain);
			bedGain.connect(out);
			sources.push(bed);

			// Organic rolling distant thunder swells.
			const roll = this.makeLoopSource('brown', 7, 2.5);
			const rollLp = ctx.createBiquadFilter();
			rollLp.type = 'lowpass';
			rollLp.frequency.value = 160;
			rollLp.Q.value = 0.9;
			const rollGain = ctx.createGain();
			rollGain.gain.value = 0.001;
			roll.connect(rollLp);
			rollLp.connect(rollGain);
			rollGain.connect(out);
			sources.push(roll);

			let alive = true;
			const triggerRumble = () => {
				if (!alive || !this.ctx) return;
				const now = this.ctx.currentTime;
				const peak = 0.55 + Math.random() * 0.45;
				const attack = 0.4 + Math.random() * 0.7;
				const tail = 3.0 + Math.random() * 3.0;
				rollGain.gain.cancelScheduledValues(now);
				rollGain.gain.setValueAtTime(Math.max(0.001, rollGain.gain.value), now);
				rollGain.gain.linearRampToValueAtTime(peak, now + attack);
				rollGain.gain.linearRampToValueAtTime(peak * 0.55, now + attack + 0.9);
				rollGain.gain.linearRampToValueAtTime(peak * 0.78, now + attack + 1.5);
				rollGain.gain.exponentialRampToValueAtTime(0.001, now + attack + tail);
				const nextDelay = (6.5 + Math.random() * 9.5) * 1000;
				const tid = setTimeout(triggerRumble, nextDelay);
				timers.push(tid);
			};
			// Gentle opening rumble shortly after enabling Thunder so the user immediately hears it.
			timers.push(setTimeout(triggerRumble, 600));
			timers.push(() => { alive = false; });
		} else if (id === 'wind') {
			const trim = ctx.createBiquadFilter();
			trim.type = 'lowpass';
			trim.frequency.value = 1750;
			trim.connect(out);

			const voices = [
				{ offset: 0, freq: 380, q: 3.0, fRate: 0.065, fDepth: 180, gBase: 0.55, gRate: 0.047, gDepth: 0.25 },
				{ offset: 2.7, freq: 660, q: 2.5, fRate: 0.105, fDepth: 240, gBase: 0.40, gRate: 0.083, gDepth: 0.20 },
			];
			for (const v of voices) {
				const src = this.makeLoopSource('pink', 7, v.offset);
				const bp = ctx.createBiquadFilter();
				bp.type = 'bandpass';
				bp.frequency.value = v.freq;
				bp.Q.value = v.q;
				const g = ctx.createGain();
				g.gain.value = v.gBase;
				const lfoF = this.makeLfo(v.fRate, v.fDepth, bp.frequency);
				const lfoG = this.makeLfo(v.gRate, v.gDepth, g.gain);
				src.connect(bp);
				bp.connect(g);
				g.connect(trim);
				sources.push(src, lfoF.osc, lfoG.osc);
			}
		} else if (id === 'waves') {
			// Slow rhythmic surf: filter brightness and volume swell together on a ~9 second cycle.
			const surf = this.makeLoopSource('pink', 7, 0);
			const deep = this.makeLoopSource('brown', 8, 1.5);
			const deepGain = ctx.createGain();
			deepGain.gain.value = 0.55;
			const lp = ctx.createBiquadFilter();
			lp.type = 'lowpass';
			lp.frequency.value = 720;
			lp.Q.value = 0.6;
			const waveGain = ctx.createGain();
			waveGain.gain.value = 0.58;

			const waveFreqLfo = this.makeLfo(0.11, 520, lp.frequency);
			const waveGainLfo = this.makeLfo(0.11, 0.34, waveGain.gain);

			surf.connect(lp);
			deep.connect(deepGain);
			deepGain.connect(lp);
			lp.connect(waveGain);
			waveGain.connect(out);
			sources.push(surf, deep, waveFreqLfo.osc, waveGainLfo.osc);
		} else if (id === 'fire') {
			// Warm low hearth roar with subtle flicker.
			const roar = this.makeLoopSource('brown', 8, 0);
			const roarLp = ctx.createBiquadFilter();
			roarLp.type = 'lowpass';
			roarLp.frequency.value = 240;
			roarLp.Q.value = 0.7;
			const roarGain = ctx.createGain();
			roarGain.gain.value = 0.75;
			const flicker = this.makeLfo(0.45, 0.15, roarGain.gain);
			roar.connect(roarLp);
			roarLp.connect(roarGain);
			roarGain.connect(out);
			sources.push(roar, flicker.osc);

			// Delicate crackles and ember pops.
			const crackle = this.makeLoopSource('crackle', 8, 0);
			const cHp = ctx.createBiquadFilter();
			cHp.type = 'highpass';
			cHp.frequency.value = 650;
			const cBp = ctx.createBiquadFilter();
			cBp.type = 'bandpass';
			cBp.frequency.value = 2200;
			cBp.Q.value = 0.85;
			const cGain = ctx.createGain();
			cGain.gain.value = 0.85;
			crackle.connect(cHp);
			cHp.connect(cBp);
			cBp.connect(cGain);
			cGain.connect(out);
			sources.push(crackle);
		} else if (id === 'murmur') {
			// Soft cafe / silent-whisper presence: warm room tone + 3 speech-formant modulated bands.
			const room = this.makeLoopSource('brown', 8, 0);
			const roomLp = ctx.createBiquadFilter();
			roomLp.type = 'lowpass';
			roomLp.frequency.value = 300;
			const roomGain = ctx.createGain();
			roomGain.gain.value = 0.32;
			room.connect(roomLp);
			roomLp.connect(roomGain);
			roomGain.connect(out);
			sources.push(room);

			const formants = [
				{ offset: 0.4, freq: 360, q: 2.4, base: 0.34, rate: 0.23, depth: 0.16 },
				{ offset: 2.1, freq: 780, q: 2.6, base: 0.28, rate: 0.37, depth: 0.14 },
				{ offset: 4.3, freq: 1380, q: 2.8, base: 0.18, rate: 0.59, depth: 0.10 },
			];
			for (const f of formants) {
				const src = this.makeLoopSource('pink', 7, f.offset);
				const bp = ctx.createBiquadFilter();
				bp.type = 'bandpass';
				bp.frequency.value = f.freq;
				bp.Q.value = f.q;
				const g = ctx.createGain();
				g.gain.value = f.base;
				const lfo = this.makeLfo(f.rate, f.depth, g.gain);
				src.connect(bp);
				bp.connect(g);
				g.connect(out);
				sources.push(src, lfo.osc);
			}
		} else if (id === 'white') {
			const src = this.makeLoopSource('white', 6, 0);
			const hp = ctx.createBiquadFilter();
			hp.type = 'highpass';
			hp.frequency.value = 80;
			const lp = ctx.createBiquadFilter();
			lp.type = 'lowpass';
			lp.frequency.value = 8500;
			src.connect(hp);
			hp.connect(lp);
			lp.connect(out);
			sources.push(src);
		} else if (id === 'pink') {
			const src = this.makeLoopSource('pink', 7, 0);
			const hp = ctx.createBiquadFilter();
			hp.type = 'highpass';
			hp.frequency.value = 40;
			const lp = ctx.createBiquadFilter();
			lp.type = 'lowpass';
			lp.frequency.value = 9000;
			src.connect(hp);
			hp.connect(lp);
			lp.connect(out);
			sources.push(src);
		} else if (id === 'brown') {
			const src = this.makeLoopSource('brown', 8, 0);
			const lp = ctx.createBiquadFilter();
			lp.type = 'lowpass';
			lp.frequency.value = 600;
			src.connect(lp);
			lp.connect(out);
			sources.push(src);
		}

		return {
			id,
			gain: out,
			stop() {
				for (const item of timers) {
					if (typeof item === 'function') item();
					else clearTimeout(item);
				}
				for (const src of sources) {
					try { src.stop(); } catch { /* already stopped */ }
					try { src.disconnect(); } catch { /* ignore */ }
				}
				try { out.disconnect(); } catch { /* ignore */ }
			},
		};
	}

	rampParam(param, target, timeConstant = 0.06) {
		const now = this.ctx.currentTime;
		if (typeof param.setTargetAtTime === 'function') {
			param.setTargetAtTime(target, now, timeConstant);
		} else {
			param.value = target;
		}
	}

	sync({ playing, masterVolume, muted, active, volumes }) {
		if (this.suspendTimer) {
			clearTimeout(this.suspendTimer);
			this.suspendTimer = null;
		}

		if (!playing) {
			if (!this.ctx) return;
			this.rampParam(this.masterGain.gain, 0, 0.05);
			this.suspendTimer = setTimeout(() => {
				this.suspendTimer = null;
				for (const ch of this.channels.values()) ch.stop();
				this.channels.clear();
				if (this.ctx && this.ctx.state === 'running' && typeof this.ctx.suspend === 'function') {
					this.ctx.suspend().catch(() => {});
				}
			}, 220);
			return;
		}

		const ctx = this.ensureContext();
		if (!ctx) return;
		if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
			ctx.resume().catch(() => {});
		}

		// Start newly active channels and update gains; tear down deactivated ones.
		for (const sound of AMBIENT_SOUNDS) {
			const isOn = Boolean(active[sound.id]) && clampUnit(volumes[sound.id], 0) > 0;
			const existing = this.channels.get(sound.id);
			if (isOn) {
				const ch = existing || this.createChannel(sound.id);
				if (!existing) this.channels.set(sound.id, ch);
				const target = perceptualGain(volumes[sound.id]) * sound.baseGain;
				this.rampParam(ch.gain.gain, target, 0.06);
			} else if (existing) {
				this.channels.delete(sound.id);
				this.rampParam(existing.gain.gain, 0, 0.04);
				setTimeout(() => existing.stop(), 180);
			}
		}

		const masterTarget = muted ? 0 : perceptualGain(masterVolume);
		this.rampParam(this.masterGain.gain, masterTarget, 0.06);
	}
}

function defaultAmbientState() {
	const volumes = {};
	const active = {};
	for (const s of AMBIENT_SOUNDS) {
		volumes[s.id] = s.defaultVolume;
		active[s.id] = false;
	}
	return {
		active,
		volumes,
		masterVolume: 0.75,
		muted: false,
		followTimer: false,
	};
}

function loadAmbientState() {
	const state = defaultAmbientState();
	try {
		const raw = localStorage.getItem(AMBIENT_STORAGE_KEY);
		if (!raw) return state;
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object') return state;
		if (parsed.active && typeof parsed.active === 'object') {
			for (const s of AMBIENT_SOUNDS) {
				if (typeof parsed.active[s.id] === 'boolean') state.active[s.id] = parsed.active[s.id];
			}
		}
		if (parsed.volumes && typeof parsed.volumes === 'object') {
			for (const s of AMBIENT_SOUNDS) {
				if (parsed.volumes[s.id] !== undefined) {
					state.volumes[s.id] = clampUnit(parsed.volumes[s.id], s.defaultVolume);
				}
			}
		}
		if (parsed.masterVolume !== undefined) {
			state.masterVolume = clampUnit(parsed.masterVolume, 0.75);
		}
		if (typeof parsed.muted === 'boolean') state.muted = parsed.muted;
		if (typeof parsed.followTimer === 'boolean') state.followTimer = parsed.followTimer;
	} catch { /* ignore invalid or blocked storage */ }
	return state;
}

class AmbientMixer {
	constructor({ engine = new AmbientAudioEngine(), rootId = 'ambient-card' } = {}) {
		this.engine = engine;
		this.rootId = rootId;
		this.state = loadAmbientState();
		// Never auto-start audio before a user gesture; restore the saved mix paused.
		this.playing = false;
		this.elements = {};
	}

	init() {
		const root = document.getElementById(this.rootId);
		if (!root) return this;
		this.buildUI(root);
		this.render();
		document.addEventListener('minuet:pomodoro', e => this.handlePomodoroEvent(e?.detail?.status));
		return this;
	}

	saveState() {
		try {
			localStorage.setItem(AMBIENT_STORAGE_KEY, JSON.stringify(this.state));
		} catch { /* storage blocked: choices still apply for this visit */ }
	}

	activeSoundIds() {
		return AMBIENT_SOUNDS.filter(s => this.state.active[s.id] && this.state.volumes[s.id] > 0).map(s => s.id);
	}

	matchingPresetId() {
		const activeIds = this.activeSoundIds();
		if (!activeIds.length) return null;
		for (const preset of AMBIENT_PRESETS) {
			const presetIds = Object.keys(preset.mix);
			if (presetIds.length !== activeIds.length) continue;
			const allMatch = presetIds.every(id =>
				this.state.active[id] && Math.abs((this.state.volumes[id] || 0) - preset.mix[id]) < 0.015);
			if (allMatch) return preset.id;
		}
		return null;
	}

	syncAudio() {
		this.engine.sync({
			playing: this.playing && this.activeSoundIds().length > 0,
			masterVolume: this.state.masterVolume,
			muted: this.state.muted,
			active: this.state.active,
			volumes: this.state.volumes,
		});
	}

	play() {
		if (!this.activeSoundIds().length) {
			// Pressing Play with nothing picked yet loads the Focus preset so audio begins right away.
			this.applyPreset(AMBIENT_PRESETS[0].id);
			return;
		}
		this.playing = true;
		this.syncAudio();
		this.render();
	}

	pause() {
		this.playing = false;
		this.syncAudio();
		this.render();
	}

	togglePlay() {
		if (this.playing) this.pause();
		else this.play();
	}

	toggleSound(id) {
		const sound = AMBIENT_SOUND_MAP[id];
		if (!sound) return;
		const turningOn = !this.state.active[id];
		this.state.active[id] = turningOn;
		if (turningOn) {
			if (!this.state.volumes[id] || this.state.volumes[id] <= 0) {
				this.state.volumes[id] = sound.defaultVolume;
			}
			this.playing = true;
		} else if (!this.activeSoundIds().length) {
			this.playing = false;
		}
		this.saveState();
		this.syncAudio();
		this.render();
	}

	setSoundVolume(id, level) {
		if (!AMBIENT_SOUND_MAP[id]) return;
		const v = clampUnit(level, 0);
		if (v > 0) {
			this.state.volumes[id] = v;
			this.state.active[id] = true;
			this.playing = true;
		} else {
			this.state.active[id] = false;
			if (!this.activeSoundIds().length) this.playing = false;
		}
		this.saveState();
		this.syncAudio();
		this.render();
	}

	setMasterVolume(level) {
		const v = clampUnit(level, 0.75);
		this.state.masterVolume = v;
		if (v > 0 && this.state.muted) this.state.muted = false;
		this.saveState();
		this.syncAudio();
		this.render();
	}

	toggleMute() {
		this.state.muted = !this.state.muted;
		this.saveState();
		this.syncAudio();
		this.render();
	}

	setFollowTimer(enabled) {
		this.state.followTimer = Boolean(enabled);
		this.saveState();
		this.render();
	}

	applyPreset(presetId) {
		const preset = AMBIENT_PRESETS.find(p => p.id === presetId);
		if (!preset) return;
		for (const s of AMBIENT_SOUNDS) {
			if (preset.mix[s.id] !== undefined) {
				this.state.active[s.id] = true;
				this.state.volumes[s.id] = preset.mix[s.id];
			} else {
				this.state.active[s.id] = false;
			}
		}
		this.playing = true;
		this.saveState();
		this.syncAudio();
		this.render();
	}

	clearMix() {
		for (const s of AMBIENT_SOUNDS) {
			this.state.active[s.id] = false;
		}
		this.playing = false;
		this.saveState();
		this.syncAudio();
		this.render();
	}

	handlePomodoroEvent(status) {
		if (!this.state.followTimer) return;
		if (status === 'running') {
			if (this.activeSoundIds().length > 0 && !this.playing) {
				this.play();
			}
		} else if (status === 'paused' || status === 'new') {
			if (this.playing) this.pause();
		}
	}

	svgIcon(name, size = 20) {
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('width', String(size));
		svg.setAttribute('height', String(size));
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('fill', 'none');
		svg.setAttribute('stroke', 'currentColor');
		svg.setAttribute('stroke-width', '1.8');
		svg.setAttribute('stroke-linecap', 'round');
		svg.setAttribute('stroke-linejoin', 'round');
		svg.setAttribute('aria-hidden', 'true');
		svg.innerHTML = AMBIENT_ICONS[name] || '';
		return svg;
	}

	buildUI(root) {
		const playIcon = this.svgIcon('play', 14);
		const playLabel = el('span', {}, 'Play');
		const playBtn = el('button', {
			type: 'button',
			id: 'ambient-play-button',
			class: 'ambient-play-btn',
			'aria-pressed': 'false',
			onclick: () => this.togglePlay(),
		}, playIcon, playLabel);

		const clearBtn = el('button', {
			type: 'button',
			id: 'ambient-clear-button',
			class: 'quiet ambient-clear-btn',
			onclick: () => this.clearMix(),
		}, 'Clear');

		const header = el('div', { class: 'ambient-header' },
			el('h3', {}, 'Ambient sounds'),
			el('div', { class: 'ambient-header-actions' }, clearBtn, playBtn));

		const muteBtn = el('button', {
			type: 'button',
			id: 'ambient-mute-button',
			class: 'icon-button ambient-mute-btn',
			'aria-label': 'Mute ambient sounds',
			'aria-pressed': 'false',
			onclick: () => this.toggleMute(),
		}, this.svgIcon('volume', 18));

		const masterSlider = el('input', {
			type: 'range',
			id: 'ambient-master-volume',
			class: 'ambient-range ambient-master-range',
			min: '0',
			max: '100',
			value: String(Math.round(this.state.masterVolume * 100)),
			'aria-label': 'Master volume',
			oninput: e => this.setMasterVolume(Number(e.target.value) / 100),
		});

		const followCheckbox = el('input', {
			type: 'checkbox',
			id: 'ambient-follow-timer',
			checked: this.state.followTimer,
			onchange: e => this.setFollowTimer(e.target.checked),
		});
		const followLabel = el('label', {
			class: 'check ambient-follow',
			title: 'Automatically start and pause ambient sounds with the Pomodoro timer',
		}, followCheckbox, 'Play with timer');

		const controls = el('div', { class: 'ambient-controls' },
			el('div', { class: 'ambient-master' }, muteBtn, masterSlider),
			followLabel);

		const presetButtons = new Map();
		const presetRow = el('div', {
			class: 'chip-row ambient-presets',
			role: 'group',
			'aria-label': 'Sound presets',
		}, AMBIENT_PRESETS.map(preset => {
			const btn = el('button', {
				type: 'button',
				class: 'chip ambient-preset',
				dataset: { preset: preset.id },
				'aria-pressed': 'false',
				onclick: () => this.applyPreset(preset.id),
			}, preset.label);
			presetButtons.set(preset.id, btn);
			return btn;
		}));

		const tiles = new Map();
		const grid = el('div', { class: 'ambient-grid', role: 'group', 'aria-label': 'Ambient sound mixer' },
			AMBIENT_SOUNDS.map(sound => {
				const toggleBtn = el('button', {
					type: 'button',
					class: 'ambient-tile-btn',
					dataset: { sound: sound.id },
					'aria-pressed': 'false',
					onclick: () => this.toggleSound(sound.id),
				}, this.svgIcon(sound.id, 22), el('span', { class: 'ambient-tile-label' }, sound.label));

				const slider = el('input', {
					type: 'range',
					class: 'ambient-range ambient-tile-range',
					min: '0',
					max: '100',
					value: String(Math.round(this.state.volumes[sound.id] * 100)),
					'aria-label': `${sound.label} volume`,
					oninput: e => this.setSoundVolume(sound.id, Number(e.target.value) / 100),
				});

				const tile = el('div', { class: 'ambient-tile', dataset: { sound: sound.id } }, toggleBtn, slider);
				tiles.set(sound.id, { tile, toggleBtn, slider });
				return tile;
			}));

		root.replaceChildren(header, controls, presetRow, grid);
		this.elements = {
			root,
			playBtn,
			playLabel,
			clearBtn,
			muteBtn,
			masterSlider,
			followCheckbox,
			presetButtons,
			tiles,
		};
	}

	render() {
		const ui = this.elements;
		if (!ui.root) return;

		const activeCount = this.activeSoundIds().length;
		const isPlaying = this.playing && activeCount > 0;

		ui.playBtn.setAttribute('aria-pressed', String(isPlaying));
		ui.playBtn.classList.toggle('primary', isPlaying);
		ui.playBtn.replaceChildren(
			this.svgIcon(isPlaying ? 'pause' : 'play', 14),
			el('span', {}, isPlaying ? 'Pause' : 'Play'),
		);

		ui.clearBtn.hidden = activeCount === 0;

		const isMuted = this.state.muted || this.state.masterVolume === 0;
		ui.muteBtn.setAttribute('aria-pressed', String(isMuted));
		ui.muteBtn.setAttribute('aria-label', isMuted ? 'Unmute ambient sounds' : 'Mute ambient sounds');
		ui.muteBtn.replaceChildren(this.svgIcon(isMuted ? 'muted' : 'volume', 18));

		ui.masterSlider.value = String(Math.round(this.state.masterVolume * 100));
		ui.followCheckbox.checked = this.state.followTimer;

		const currentPreset = this.matchingPresetId();
		for (const [id, btn] of ui.presetButtons) {
			btn.setAttribute('aria-pressed', String(id === currentPreset));
		}

		for (const sound of AMBIENT_SOUNDS) {
			const entry = ui.tiles.get(sound.id);
			if (!entry) continue;
			const isOn = Boolean(this.state.active[sound.id]);
			entry.tile.dataset.active = String(isOn);
			entry.tile.dataset.playing = String(isOn && isPlaying);
			entry.toggleBtn.setAttribute('aria-pressed', String(isOn));
			const pct = isOn ? Math.round(this.state.volumes[sound.id] * 100) : 0;
			if (Number(entry.slider.value) !== pct) {
				entry.slider.value = String(pct);
			}
		}
	}
}

let ambientMixer;

document.addEventListener('DOMContentLoaded', () => {
	ambientMixer = new AmbientMixer().init();
});
