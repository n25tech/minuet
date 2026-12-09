import test from 'node:test';
import assert from 'node:assert';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

function makeNode(tag, props = {}, children = []) {
	const attrs = {};
	const classes = new Set((props.class || '').split(/\s+/).filter(Boolean));
	const listeners = {};
	const node = {
		tag,
		attrs,
		dataset: { ...(props.dataset || {}) },
		children: children.flat().filter(c => c !== null && c !== undefined && c !== false),
		hidden: false,
		value: props.value ?? '',
		checked: Boolean(props.checked),
		innerHTML: '',
		listeners,
		classList: {
			add: c => classes.add(c),
			remove: c => classes.delete(c),
			toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
			contains: c => classes.has(c),
		},
		setAttribute(name, val) { attrs[name] = String(val); },
		getAttribute(name) { return attrs[name] ?? null; },
		addEventListener(type, fn) { listeners[type] = fn; },
		replaceChildren(...next) { this.children = next.flat(); },
	};
	for (const [k, v] of Object.entries(props)) {
		if (k === 'class' || k === 'dataset' || v === undefined || v === null || v === false) continue;
		if (k.startsWith('on')) listeners[k.slice(2)] = v;
		else if (k === 'id' || k === 'type' || k === 'value' || k === 'checked' || k === 'title') node[k] = v;
		else attrs[k] = String(v);
	}
	return node;
}

function makeFakeAudioContextClass() {
	const created = [];
	class FakeAudioContext {
		constructor() {
			this.sampleRate = 4000;
			this.currentTime = 1;
			this.state = 'running';
			this.destination = { kind: 'destination' };
			this.sources = [];
			this.oscillators = [];
			this.gains = [];
			this.filters = [];
			this.suspendCalls = 0;
			this.resumeCalls = 0;
			created.push(this);
		}
		createBuffer(channels, length, sampleRate) {
			const arrays = Array.from({ length: channels }, () => new Float32Array(length));
			return { numberOfChannels: channels, length, sampleRate, getChannelData: i => arrays[i] };
		}
		_param(initial = 0) {
			return {
				value: initial,
				target: initial,
				setTargetAtTime(v) { this.target = v; this.value = v; },
				setValueAtTime(v) { this.value = v; },
				linearRampToValueAtTime(v) { this.value = v; },
				exponentialRampToValueAtTime(v) { this.value = v; },
				cancelScheduledValues() {},
			};
		}
		createGain() {
			const g = { kind: 'gain', gain: this._param(1), connected: [], disconnected: false, connect(t) { this.connected.push(t); }, disconnect() { this.disconnected = true; } };
			this.gains.push(g);
			return g;
		}
		createBiquadFilter() {
			const f = { kind: 'filter', type: 'lowpass', frequency: this._param(350), Q: this._param(1), connected: [], connect(t) { this.connected.push(t); } };
			this.filters.push(f);
			return f;
		}
		createDynamicsCompressor() {
			return {
				kind: 'compressor',
				threshold: this._param(-10), knee: this._param(18), ratio: this._param(4),
				attack: this._param(0.01), release: this._param(0.2),
				connected: [],
				connect(t) { this.connected.push(t); },
			};
		}
		createBufferSource() {
			const s = {
				kind: 'bufferSource', buffer: null, loop: false, started: false, stopped: false, connected: [],
				connect(t) { this.connected.push(t); },
				disconnect() {},
				start() { this.started = true; },
				stop() { this.stopped = true; },
			};
			this.sources.push(s);
			return s;
		}
		createOscillator() {
			const o = {
				kind: 'oscillator', type: 'sine', frequency: this._param(1), started: false, stopped: false, connected: [],
				connect(t) { this.connected.push(t); },
				disconnect() {},
				start() { this.started = true; },
				stop() { this.stopped = true; },
			};
			this.oscillators.push(o);
			return o;
		}
		suspend() { this.state = 'suspended'; this.suspendCalls++; return Promise.resolve(); }
		resume() { this.state = 'running'; this.resumeCalls++; return Promise.resolve(); }
	}
	return { FakeAudioContext, created };
}

function loadAmbient({ saved = {}, storageThrows = false, withAudio = true } = {}) {
	const store = new Map(Object.entries(saved));
	const root = makeNode('div', { id: 'ambient-card' });
	const docListeners = {};
	const pendingTimers = [];
	const { FakeAudioContext, created } = makeFakeAudioContextClass();

	const sandbox = {
		console, JSON, Math, Number, String, Boolean, Object, Map, Float32Array,
		window: withAudio ? { AudioContext: FakeAudioContext } : {},
		setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; pendingTimers.push(entry); return entry; },
		clearTimeout: entry => { if (entry) entry.cleared = true; },
		localStorage: {
			getItem: k => { if (storageThrows) throw new Error('blocked'); return store.get(k) ?? null; },
			setItem: (k, v) => { if (storageThrows) throw new Error('blocked'); store.set(k, v); },
			removeItem: k => { if (storageThrows) throw new Error('blocked'); store.delete(k); },
		},
		document: {
			getElementById: id => (id === 'ambient-card' ? root : null),
			createElementNS: (_ns, tag) => makeNode(tag),
			addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn); },
		},
		el: (tag, props = {}, ...children) => makeNode(tag, props, children),
	};
	const ctx = vm.createContext(sandbox);
	vm.runInContext(readFileSync('js/ambient.js', 'utf8'), ctx);
	const mixer = vm.runInContext('new AmbientMixer().init()', ctx);
	const dispatch = (type, detail) => {
		for (const fn of (docListeners[type] || [])) fn({ detail });
	};
	const flushTimers = () => {
		for (const t of pendingTimers.splice(0)) {
			if (!t.cleared) t.fn();
		}
	};
	return { mixer, root, store, created, dispatch, flushTimers, ctx };
}

test('noise buffers generate finite non-zero audio for every colour', () => {
	const { ctx, created } = loadAmbient();
	const FakeCtx = ctx.window.AudioContext;
	const fake = new FakeCtx();
	for (const type of ['white', 'pink', 'brown', 'crackle']) {
		const buf = ctx.createNoiseBuffer(fake, type, 2);
		const data = buf.getChannelData(0);
		assert.equal(data.length, 8000);
		let maxAbs = 0;
		for (let i = 0; i < data.length; i++) {
			assert.ok(Number.isFinite(data[i]), `${type} sample ${i} is finite`);
			maxAbs = Math.max(maxAbs, Math.abs(data[i]));
		}
		assert.ok(maxAbs > 0, `${type} buffer has non-zero energy`);
	}
	assert.equal(created.length, 1);
});

test('toggling sounds layers multiple channels, remembers volume, and persists to localStorage', () => {
	const { mixer, store, created } = loadAmbient();
	assert.equal(mixer.playing, false);
	assert.equal(created.length, 0, 'AudioContext is created lazily on first play');

	mixer.toggleSound('rain');
	assert.equal(mixer.playing, true);
	assert.deepEqual(mixer.activeSoundIds(), ['rain']);
	assert.equal(created.length, 1);
	assert.ok(mixer.engine.channels.has('rain'));

	mixer.setSoundVolume('rain', 0.8);
	mixer.toggleSound('murmur');
	assert.deepEqual(mixer.activeSoundIds(), ['rain', 'murmur']);
	assert.equal(mixer.elements.tiles.get('rain').slider.value, '80');

	// Turning rain off preserves its saved volume when toggled back on.
	mixer.toggleSound('rain');
	assert.deepEqual(mixer.activeSoundIds(), ['murmur']);
	assert.equal(mixer.elements.tiles.get('rain').slider.value, '0');
	mixer.toggleSound('rain');
	assert.equal(mixer.state.volumes.rain, 0.8);
	assert.equal(mixer.elements.tiles.get('rain').slider.value, '80');

	// Saved mix is restored on reload, but starts paused to respect browser autoplay rules.
	const saved = store.get('minuet_ambient_noise');
	assert.ok(saved);
	const reloaded = loadAmbient({ saved: { minuet_ambient_noise: saved } });
	assert.equal(reloaded.mixer.playing, false);
	assert.deepEqual(reloaded.mixer.activeSoundIds(), ['rain', 'murmur']);
	assert.equal(reloaded.mixer.state.volumes.rain, 0.8);
});

test('all 9 sounds synthesize cleanly and stop when paused', () => {
	const { mixer, created, flushTimers } = loadAmbient();
	for (const id of ['rain', 'thunder', 'wind', 'waves', 'fire', 'murmur', 'white', 'pink', 'brown']) {
		mixer.toggleSound(id);
	}
	assert.equal(mixer.engine.channels.size, 9);
	const audioCtx = created[0];
	assert.ok(audioCtx.sources.length >= 9);
	assert.ok(audioCtx.sources.every(s => s.started));

	mixer.pause();
	flushTimers();
	assert.equal(mixer.engine.channels.size, 0);
	assert.equal(audioCtx.suspendCalls, 1);
	assert.ok(audioCtx.sources.every(s => s.stopped));
});

test('presets apply mixes, highlight the active preset chip, and Clear resets active sounds', () => {
	const { mixer } = loadAmbient();
	mixer.applyPreset('cafe');
	assert.equal(mixer.playing, true);
	assert.deepEqual(mixer.activeSoundIds(), ['rain', 'murmur']);
	assert.equal(mixer.matchingPresetId(), 'cafe');
	assert.equal(mixer.elements.presetButtons.get('cafe').getAttribute('aria-pressed'), 'true');
	assert.equal(mixer.elements.clearBtn.hidden, false);

	// Adjusting volume breaks the exact preset match.
	mixer.setSoundVolume('rain', 0.9);
	assert.equal(mixer.matchingPresetId(), null);
	assert.equal(mixer.elements.presetButtons.get('cafe').getAttribute('aria-pressed'), 'false');

	mixer.clearMix();
	assert.equal(mixer.playing, false);
	assert.deepEqual(mixer.activeSoundIds(), []);
	assert.equal(mixer.elements.clearBtn.hidden, true);
});

test('pressing Play with no active sounds starts the Focus preset', () => {
	const { mixer } = loadAmbient();
	mixer.play();
	assert.equal(mixer.playing, true);
	assert.equal(mixer.matchingPresetId(), 'focus');
	assert.deepEqual(mixer.activeSoundIds(), ['rain', 'brown']);
});

test('dragging a sound slider to zero turns it off and stops playback if last active', () => {
	const { mixer } = loadAmbient();
	mixer.setSoundVolume('brown', 0.6);
	assert.equal(mixer.playing, true);
	assert.deepEqual(mixer.activeSoundIds(), ['brown']);

	mixer.setSoundVolume('brown', 0);
	assert.equal(mixer.playing, false);
	assert.deepEqual(mixer.activeSoundIds(), []);
});

test('master volume and mute control master gain cleanly', () => {
	const { mixer, created } = loadAmbient();
	mixer.toggleSound('pink');
	const master = mixer.engine.masterGain;
	assert.ok(master.gain.target > 0);

	mixer.toggleMute();
	assert.equal(master.gain.target, 0);
	assert.equal(mixer.elements.muteBtn.getAttribute('aria-pressed'), 'true');

	// Raising master volume unmutes automatically.
	mixer.setMasterVolume(0.5);
	assert.equal(mixer.state.muted, false);
	assert.ok(master.gain.target > 0);
	assert.equal(created.length, 1);
});

test('Play with timer syncs playback with Pomodoro start, pause, and reset events', () => {
	const { mixer, dispatch } = loadAmbient();
	mixer.toggleSound('rain');
	mixer.pause();
	assert.equal(mixer.playing, false);

	// Off by default: Pomodoro events do nothing.
	dispatch('minuet:pomodoro', { status: 'running' });
	assert.equal(mixer.playing, false);

	mixer.setFollowTimer(true);
	dispatch('minuet:pomodoro', { status: 'running' });
	assert.equal(mixer.playing, true);

	dispatch('minuet:pomodoro', { status: 'paused' });
	assert.equal(mixer.playing, false);

	dispatch('minuet:pomodoro', { status: 'running' });
	assert.equal(mixer.playing, true);

	dispatch('minuet:pomodoro', { status: 'new' });
	assert.equal(mixer.playing, false);
});

test('handles corrupted or blocked storage and missing AudioContext gracefully', () => {
	const bad = loadAmbient({ saved: { minuet_ambient_noise: '{not-json' }, withAudio: false });
	assert.equal(bad.mixer.playing, false);
	bad.mixer.toggleSound('rain');
	assert.equal(bad.mixer.playing, true);

	const blocked = loadAmbient({ storageThrows: true, withAudio: false });
	blocked.mixer.applyPreset('seaside');
	assert.deepEqual(blocked.mixer.activeSoundIds(), ['wind', 'waves']);
});

test('index.html loads ambient.js after app.js and pomodoro.js', () => {
	const html = readFileSync('index.html', 'utf8');
	const app = html.indexOf('src="js/app.js');
	const pom = html.indexOf('src="js/pomodoro.js');
	const amb = html.indexOf('src="js/ambient.js');
	assert.ok(app !== -1 && pom > app && amb > pom);
});
