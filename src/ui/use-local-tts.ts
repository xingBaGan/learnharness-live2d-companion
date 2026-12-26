/**
 * Shared live TTS controller (class/factory) so React UI panels, settings page,
 * transcript entry buttons, and selection actions all share ONE AudioContext,
 * queue, 60fps RMS lip-sync envelope ref, and backend RPC transport (`ctx.call`).
 */

import { useSyncExternalStore } from "react";
import {
	DEFAULT_LOCAL_TTS_PREFS,
	StreamingSpeechChunker,
	getCompanionBubbleVoiceUrl,
	sanitizeTextForSpeech,
	splitSpokenText,
	type LocalTtsEngine,
	type LocalTtsPrefs,
	type TtsStatusResponse,
} from "../core/index.ts";
import { getTeacherAssetsBase } from "./assets-context";

const TTS_PREFS_KEY = "lh.companion.tts.prefs.v2";
const MAX_PREFETCH_AHEAD = 2;

export type TtsCallFn = <T = unknown>(operation: string, input?: unknown) => Promise<T>;

export interface SpeakTextOptions {
	messageId?: string;
	interrupt?: boolean;
	force?: boolean;
}

interface SynthesizeRpcResult {
	audioBase64: string;
	contentType: string;
	engine: LocalTtsEngine;
	fallbackReason?: string;
}

interface QueueItem {
	id: number;
	text: string;
	messageId: string | null;
	staticAudioUrl?: string;
	status: "pending" | "fetching" | "ready" | "playing" | "browser" | "done" | "failed";
	audioBuffer?: AudioBuffer;
	engineUsed?: LocalTtsEngine;
	cancelled?: boolean;
}

export interface ExternalStepSpeakRequest {
	stepId: string;
	text: string;
	onStart?: (info: { durationMs: number; engine: string }) => void;
	onEnd?: () => void;
	onError?: (reason: string) => void;
}

export interface LocalTtsController {
	readonly prefs: LocalTtsPrefs;
	readonly serverStatus: TtsStatusResponse | null;
	readonly isSpeakingAudio: boolean;
	readonly queuedCount: number;
	readonly activeEngine: LocalTtsEngine | null;
	readonly activeMessageId: string | null;
	readonly audioLevelRef: { current: number };
	subscribe(listener: () => void): () => void;
	getVersion(): number;
	updatePrefs(patch: Partial<LocalTtsPrefs>): void;
	refreshStatus(): Promise<void>;
	startKokoroSetup(): Promise<void>;
	speakText(rawMarkdown: string, opts?: SpeakTextOptions): void;
	speakBubble(bubbleText: string): void;
	enqueueStreamText(messageId: string, fullMarkdown: string): void;
	flushStream(): void;
	resetStream(): void;
	acquireSpeechLock(owner: string): boolean;
	releaseSpeechLock(owner?: string): void;
	prefetchExternal(rawText: string): Promise<void>;
	speakExternalStep(req: ExternalStepSpeakRequest): { cancel(): void };
	stopExternalStep(stepId?: string): void;
	stopAll(): void;
	testVoice(): void;
	dispose(): void;
}

function readStoredPrefs(): LocalTtsPrefs {
	if (typeof window === "undefined") return DEFAULT_LOCAL_TTS_PREFS;
	try {
		const raw = window.localStorage.getItem(TTS_PREFS_KEY);
		if (!raw) return DEFAULT_LOCAL_TTS_PREFS;
		const parsed = JSON.parse(raw) as Partial<LocalTtsPrefs>;
		return {
			...DEFAULT_LOCAL_TTS_PREFS,
			...parsed,
			rate:
				typeof parsed.rate === "number" && Number.isFinite(parsed.rate)
					? Math.max(0.8, Math.min(1.4, parsed.rate))
					: DEFAULT_LOCAL_TTS_PREFS.rate,
		};
	} catch {
		return DEFAULT_LOCAL_TTS_PREFS;
	}
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
	const bin = atob(b64);
	const len = bin.length;
	const bytes = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		bytes[i] = bin.charCodeAt(i);
	}
	return bytes.buffer;
}

export function createLocalTtsController(callBackend: TtsCallFn): LocalTtsController {
	let prefs: LocalTtsPrefs = readStoredPrefs();
	let serverStatus: TtsStatusResponse | null = null;
	let isSpeakingAudio = false;
	let queuedCount = 0;
	let activeEngine: LocalTtsEngine | null = null;
	let activeMessageId: string | null = null;
	let version = 0;
	let disposed = false;

	const audioLevelRef = { current: 0 };
	const listeners = new Set<() => void>();
	const staticBufferCache = new Map<string, AudioBuffer>();

	let queue: QueueItem[] = [];
	let nextItemId = 1;
	let generation = 0;
	let activeSource: AudioBufferSourceNode | null = null;
	let audioCtx: AudioContext | null = null;
	let analyser: AnalyserNode | null = null;
	let timeData: Float32Array<ArrayBuffer> | null = null;
	let rafId = 0;
	let browserSpeaking = false;
	let browserPulse = 0;
	let downloadPollTimer: number | null = null;

	let chunker = new StreamingSpeechChunker({ skipCodeAndMath: prefs.skipCodeAndMath });
	let streamMessageId: string | null = null;
	let speechLockOwner: string | null = null;
	let externalStepId: string | null = null;
	const externalCache = new Map<string, Promise<{ audioBuffer?: AudioBuffer; engine: LocalTtsEngine } | null>>();

	const emit = () => {
		version += 1;
		for (const fn of listeners) {
			try {
				fn();
			} catch {
				/* isolate listener error */
			}
		}
	};

	const persistPrefs = () => {
		try {
			window.localStorage.setItem(TTS_PREFS_KEY, JSON.stringify(prefs));
		} catch {
			/* ignore storage quota */
		}
	};

	const stopDownloadPolling = () => {
		if (downloadPollTimer !== null) {
			window.clearInterval(downloadPollTimer);
			downloadPollTimer = null;
		}
	};

	const syncDownloadPolling = () => {
		const downloading = serverStatus?.engines?.kokoro?.setup?.status === "downloading";
		if (downloading && downloadPollTimer === null && !disposed) {
			downloadPollTimer = window.setInterval(() => {
				void refreshStatus();
			}, 1500);
		} else if (!downloading && downloadPollTimer !== null) {
			stopDownloadPolling();
		}
	};

	const refreshStatus = async () => {
		if (disposed) return;
		try {
			const data = await callBackend<TtsStatusResponse | null>("tts.status");
			if (disposed) return;
			if (data?.engines?.kokoro?.setup) {
				serverStatus = data;
				syncDownloadPolling();
				emit();
			}
		} catch {
			/* ignore transient errors */
		}
	};

	const startKokoroSetup = async () => {
		if (disposed) return;
		try {
			const data = await callBackend<TtsStatusResponse | null>("tts.setup");
			if (disposed) return;
			if (data?.engines?.kokoro?.setup) {
				serverStatus = data;
				syncDownloadPolling();
				emit();
			}
		} catch {
			/* ignore */
		}
	};

	const syncQueueCounters = () => {
		const active = queue.filter((it) => it.status !== "done" && it.status !== "failed");
		const nextQueued = active.length;
		const playing = active.find((it) => it.status === "playing" || it.status === "browser");
		const nextSpeaking = Boolean(playing);
		const nextMsgId = playing?.messageId ?? active[0]?.messageId ?? null;
		if (nextQueued !== queuedCount || nextSpeaking !== isSpeakingAudio || nextMsgId !== activeMessageId) {
			queuedCount = nextQueued;
			isSpeakingAudio = nextSpeaking;
			activeMessageId = nextMsgId;
			emit();
		}
	};

	const stopEnvelopeLoop = () => {
		if (rafId) {
			cancelAnimationFrame(rafId);
			rafId = 0;
		}
		audioLevelRef.current = 0;
	};

	const startEnvelopeLoop = () => {
		if (rafId || disposed) return;
		const tick = () => {
			if (disposed) {
				audioLevelRef.current = 0;
				rafId = 0;
				return;
			}
			if (activeSource && analyser && timeData) {
				analyser.getFloatTimeDomainData(timeData);
				let sumSq = 0;
				for (let i = 0; i < timeData.length; i++) {
					const v = timeData[i]!;
					sumSq += v * v;
				}
				const rms = Math.sqrt(sumSq / timeData.length);
				const rawLevel = rms < 0.012 ? 0 : Math.min(1, Math.pow(rms * 5.2, 0.85));
				audioLevelRef.current = audioLevelRef.current * 0.35 + rawLevel * 0.65;
				rafId = requestAnimationFrame(tick);
				return;
			}
			if (browserSpeaking) {
				browserPulse = Math.max(0.18, browserPulse * 0.9);
				const wave = 0.45 + 0.45 * Math.sin(performance.now() * 0.018);
				audioLevelRef.current = Math.min(1, wave * browserPulse);
				rafId = requestAnimationFrame(tick);
				return;
			}
			audioLevelRef.current = 0;
			rafId = 0;
		};
		rafId = requestAnimationFrame(tick);
	};

	const ensureAudioContext = (): AudioContext | null => {
		if (typeof window === "undefined" || disposed) return null;
		const AudioCtx =
			window.AudioContext ||
			(window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
		if (!AudioCtx) return null;

		if (!audioCtx || audioCtx.state === "closed") {
			const ctx = new AudioCtx();
			const node = ctx.createAnalyser();
			node.fftSize = 256;
			node.smoothingTimeConstant = 0.65;
			node.connect(ctx.destination);
			audioCtx = ctx;
			analyser = node;
			timeData = new Float32Array(new ArrayBuffer(node.fftSize * 4));
		}
		if (audioCtx.state === "suspended") {
			void audioCtx.resume().catch(() => {});
		}
		return audioCtx;
	};

	const playWithBrowserSpeech = (item: QueueItem, gen: number) => {
		if (typeof window === "undefined" || !("speechSynthesis" in window)) {
			item.status = "failed";
			queue = queue.filter((x) => x.id !== item.id);
			syncQueueCounters();
			pumpQueue();
			return;
		}
		item.status = "browser";
		activeEngine = "browser";
		item.engineUsed = "browser";
		browserSpeaking = true;
		browserPulse = 0.85;
		syncQueueCounters();
		startEnvelopeLoop();

		const utter = new SpeechSynthesisUtterance(item.text);
		utter.rate = Math.max(0.8, Math.min(1.4, prefs.rate));
		utter.lang = /[\u3400-\u9FFF]/.test(item.text) ? "zh-CN" : "en-US";
		utter.onboundary = () => {
			browserPulse = 1.0;
		};
		const finish = () => {
			if (generation !== gen) return;
			browserSpeaking = false;
			item.status = "done";
			queue = queue.filter((x) => x.id !== item.id);
			if (queue.length === 0) stopEnvelopeLoop();
			syncQueueCounters();
			pumpQueue();
		};
		utter.onend = finish;
		utter.onerror = finish;
		try {
			window.speechSynthesis.speak(utter);
		} catch {
			finish();
		}
	};

	const fetchItemAudio = async (item: QueueItem, gen: number) => {
		if (disposed || item.cancelled) return;

		// Fast path: pre-rendered static MP3 asset for fixed companion bubble lines
		if (item.staticAudioUrl) {
			const ctx = ensureAudioContext();
			const cached = staticBufferCache.get(item.staticAudioUrl);
			if (cached) {
				item.audioBuffer = cached;
				item.engineUsed = "edge-neural";
				item.status = "ready";
				if (generation === gen) pumpQueue();
				return;
			}
			if (ctx) {
				item.status = "fetching";
				try {
					const res = await fetch(item.staticAudioUrl);
					if (generation !== gen || item.cancelled || disposed) return;
					if (res.ok) {
						const buf = await res.arrayBuffer();
						if (generation !== gen || item.cancelled || disposed) return;
						const decoded = await ctx.decodeAudioData(buf.slice(0));
						if (generation !== gen || item.cancelled || disposed) return;
						staticBufferCache.set(item.staticAudioUrl, decoded);
						item.audioBuffer = decoded;
						item.engineUsed = "edge-neural";
						item.status = "ready";
						pumpQueue();
						return;
					}
				} catch {
					if (generation !== gen || item.cancelled || disposed) return;
					// Fall through to live backend synthesis
				}
			}
		}

		if (prefs.engine === "browser") {
			item.status = "ready";
			item.engineUsed = "browser";
			if (generation === gen) pumpQueue();
			return;
		}

		item.status = "fetching";
		try {
			const res = await callBackend<SynthesizeRpcResult>("tts.synthesize", {
				text: item.text,
				engine: prefs.engine,
				voice: prefs.voice,
				rate: prefs.rate,
			});
			if (generation !== gen || item.cancelled || disposed) return;

			if (!res || typeof res.audioBase64 !== "string" || !res.audioBase64) {
				item.status = "ready";
				item.engineUsed = "browser";
				pumpQueue();
				return;
			}
			if (res.fallbackReason === "kokoro-downloading") {
				void refreshStatus();
			}

			const ctx = ensureAudioContext();
			if (!ctx) {
				item.status = "ready";
				item.engineUsed = "browser";
				pumpQueue();
				return;
			}

			const arrayBuf = base64ToArrayBuffer(res.audioBase64);
			const decoded = await ctx.decodeAudioData(arrayBuf);
			if (generation !== gen || item.cancelled || disposed) return;

			item.audioBuffer = decoded;
			item.engineUsed = res.engine ?? prefs.engine;
			item.status = "ready";
			pumpQueue();
		} catch {
			if (generation !== gen || item.cancelled || disposed) return;
			item.status = "ready";
			item.engineUsed = "browser";
			pumpQueue();
		}
	};

	const pumpQueue = () => {
		const gen = generation;
		if (queue.length === 0) {
			stopEnvelopeLoop();
			syncQueueCounters();
			return;
		}

		let inFlight = queue.filter((it) => it.status === "fetching").length;
		for (let i = 0; i < queue.length && inFlight < MAX_PREFETCH_AHEAD; i++) {
			const it = queue[i]!;
			if (it.status === "pending") {
				inFlight += 1;
				void fetchItemAudio(it, gen);
			}
		}

		if (queue.some((it) => it.status === "playing" || it.status === "browser")) {
			syncQueueCounters();
			return;
		}

		const head = queue[0];
		if (!head || head.status !== "ready") {
			syncQueueCounters();
			return;
		}

		if (head.engineUsed === "browser" || !head.audioBuffer) {
			playWithBrowserSpeech(head, gen);
			return;
		}

		const ctx = ensureAudioContext();
		if (!ctx || !analyser) {
			playWithBrowserSpeech(head, gen);
			return;
		}

		head.status = "playing";
		activeEngine = head.engineUsed ?? prefs.engine;

		const source = ctx.createBufferSource();
		source.buffer = head.audioBuffer;
		source.connect(analyser);
		activeSource = source;

		source.onended = () => {
			if (activeSource === source) activeSource = null;
			try {
				source.disconnect();
			} catch {
				/* ignore */
			}
			if (generation !== gen) return;
			head.status = "done";
			queue = queue.filter((x) => x.id !== head.id);
			if (queue.length === 0) stopEnvelopeLoop();
			syncQueueCounters();
			pumpQueue();
		};

		syncQueueCounters();
		startEnvelopeLoop();
		try {
			source.start(0);
		} catch {
			activeSource = null;
			head.status = "failed";
			queue = queue.filter((x) => x.id !== head.id);
			syncQueueCounters();
			pumpQueue();
		}
	};

	const stopAll = () => {
		generation += 1;
		for (const item of queue) item.cancelled = true;
		queue = [];
		if (activeSource) {
			try {
				activeSource.onended = null;
				activeSource.stop();
				activeSource.disconnect();
			} catch {
				/* ignore */
			}
			activeSource = null;
		}
		if (browserSpeaking && typeof window !== "undefined" && "speechSynthesis" in window) {
			try {
				window.speechSynthesis.cancel();
			} catch {
				/* ignore */
			}
		}
		browserSpeaking = false;
		stopEnvelopeLoop();
		const changed = isSpeakingAudio || queuedCount !== 0 || activeMessageId !== null;
		isSpeakingAudio = false;
		queuedCount = 0;
		activeMessageId = null;
		if (changed) emit();
	};

	const enqueueChunks = (chunks: string[], messageId: string | null) => {
		if (chunks.length === 0 || disposed) return;
		ensureAudioContext();
		for (const chunk of chunks) {
			const clean = chunk.trim();
			if (!clean) continue;
			queue.push({ id: nextItemId++, text: clean, messageId, status: "pending" });
		}
		syncQueueCounters();
		pumpQueue();
	};

	const speakText = (rawMarkdown: string, opts: SpeakTextOptions = {}) => {
		const { messageId = null, interrupt = true, force = false } = opts;
		if (disposed || (!force && !prefs.enabled)) return;
		if (interrupt) stopAll();
		const cleaned = sanitizeTextForSpeech(rawMarkdown, { skipCodeAndMath: prefs.skipCodeAndMath });
		if (!cleaned) return;
		enqueueChunks(splitSpokenText(cleaned, 120), messageId);
	};

	const speakBubble = (bubbleText: string) => {
		if (disposed || !prefs.enabled || !prefs.readBubbles || speechLockOwner !== null) return;
		const hasNonBubble = queue.some(
			(it) => it.messageId !== "__bubble__" && it.status !== "done" && it.status !== "failed",
		);
		if (hasNonBubble) return;
		if (queue.length > 0 || activeSource) stopAll();

		const staticUrl = getCompanionBubbleVoiceUrl(bubbleText, getTeacherAssetsBase());
		const usePreRendered =
			Boolean(staticUrl) && (prefs.voice === "auto" || prefs.voice === "zh-CN-XiaoyiNeural");
		if (usePreRendered && staticUrl) {
			ensureAudioContext();
			queue.push({
				id: nextItemId++,
				text: bubbleText.trim(),
				messageId: "__bubble__",
				staticAudioUrl: staticUrl,
				status: "pending",
			});
			syncQueueCounters();
			pumpQueue();
			return;
		}
		const cleaned = sanitizeTextForSpeech(bubbleText, { skipCodeAndMath: true });
		if (!cleaned) return;
		enqueueChunks([cleaned], "__bubble__");
	};

	const enqueueStreamText = (messageId: string, fullMarkdown: string) => {
		if (disposed || !prefs.enabled || !prefs.autoReadStream || speechLockOwner !== null) return;
		if (streamMessageId !== messageId) {
			streamMessageId = messageId;
			chunker = new StreamingSpeechChunker({ skipCodeAndMath: prefs.skipCodeAndMath });
		}
		const chunks = chunker.push(fullMarkdown);
		if (chunks.length > 0) enqueueChunks(chunks, messageId);
	};

	const flushStream = () => {
		if (disposed || !prefs.enabled || !prefs.autoReadStream || speechLockOwner !== null) return;
		const chunks = chunker.flush();
		if (chunks.length > 0) enqueueChunks(chunks, streamMessageId);
	};

	const acquireSpeechLock = (owner: string): boolean => {
		if (disposed || !owner.trim()) return false;
		if (speechLockOwner !== null && speechLockOwner !== owner) return false;
		const wasUnlocked = speechLockOwner === null;
		speechLockOwner = owner;
		if (wasUnlocked) stopAll();
		return true;
	};

	const releaseSpeechLock = (owner?: string) => {
		if (owner && speechLockOwner !== owner) return;
		speechLockOwner = null;
		externalStepId = null;
	};

	const fetchExternalAudio = (rawText: string): Promise<{ audioBuffer?: AudioBuffer; engine: LocalTtsEngine } | null> => {
		const cleaned = sanitizeTextForSpeech(rawText, { skipCodeAndMath: true });
		if (!cleaned || disposed) return Promise.resolve(null);
		const key = `${prefs.engine}:${prefs.voice}:${prefs.rate.toFixed(2)}:${cleaned}`;
		const hit = externalCache.get(key);
		if (hit) return hit;
		if (prefs.engine === "browser") return Promise.resolve({ engine: "browser" });
		const task = callBackend<SynthesizeRpcResult>("tts.synthesize", {
			text: cleaned,
			engine: prefs.engine,
			voice: prefs.voice,
			rate: prefs.rate,
		})
			.then(async (res) => {
				if (!res || !res.audioBase64) return { engine: "browser" as LocalTtsEngine };
				const ctx = ensureAudioContext();
				if (!ctx) return { engine: "browser" as LocalTtsEngine };
				const decoded = await ctx.decodeAudioData(base64ToArrayBuffer(res.audioBase64));
				return { audioBuffer: decoded, engine: res.engine ?? prefs.engine };
			})
			.catch(() => null);
		if (externalCache.size > 16) {
			const first = externalCache.keys().next().value;
			if (first !== undefined) externalCache.delete(first);
		}
		externalCache.set(key, task);
		return task;
	};

	const prefetchExternal = async (rawText: string): Promise<void> => {
		await fetchExternalAudio(rawText);
	};

	const speakExternalStep = (req: ExternalStepSpeakRequest): { cancel(): void } => {
		stopAll();
		const gen = generation;
		externalStepId = req.stepId;
		let cancelled = false;

		const cancel = () => {
			if (cancelled) return;
			cancelled = true;
			if (externalStepId === req.stepId) {
				externalStepId = null;
				stopAll();
			}
		};

		const cleaned = sanitizeTextForSpeech(req.text, { skipCodeAndMath: true });
		if (!cleaned || disposed) {
			req.onEnd?.();
			return { cancel };
		}

		void fetchExternalAudio(cleaned).then((res) => {
			if (cancelled || generation !== gen || disposed) return;
			const ctx = ensureAudioContext();
			if (!res || res.engine === "browser" || !res.audioBuffer || !ctx || !analyser) {
				const estMs = Math.max(1200, Math.round(cleaned.length * 160));
				req.onStart?.({ durationMs: estMs, engine: "browser" });
				if (typeof window === "undefined" || !("speechSynthesis" in window)) {
					req.onError?.("no-audio");
					return;
				}
				browserSpeaking = true;
				browserPulse = 0.85;
				isSpeakingAudio = true;
				activeEngine = "browser";
				activeMessageId = `__ext_${req.stepId}`;
				startEnvelopeLoop();
				emit();
				const utter = new SpeechSynthesisUtterance(cleaned);
				utter.rate = Math.max(0.8, Math.min(1.4, prefs.rate));
				utter.lang = /[\u3400-\u9FFF]/.test(cleaned) ? "zh-CN" : "en-US";
				const done = () => {
					if (generation !== gen) return;
					browserSpeaking = false;
					isSpeakingAudio = false;
					activeMessageId = null;
					externalStepId = null;
					stopEnvelopeLoop();
					emit();
					req.onEnd?.();
				};
				utter.onend = done;
				utter.onerror = done;
				try {
					window.speechSynthesis.speak(utter);
				} catch {
					done();
				}
				return;
			}

			const durationMs = Math.max(400, Math.round(res.audioBuffer.duration * 1000));
			const source = ctx.createBufferSource();
			source.buffer = res.audioBuffer;
			source.connect(analyser);
			activeSource = source;
			activeEngine = res.engine;
			activeMessageId = `__ext_${req.stepId}`;
			isSpeakingAudio = true;
			startEnvelopeLoop();
			emit();
			source.onended = () => {
				if (activeSource === source) activeSource = null;
				try {
					source.disconnect();
				} catch {
					/* ignore */
				}
				if (generation !== gen) return;
				isSpeakingAudio = false;
				activeMessageId = null;
				externalStepId = null;
				stopEnvelopeLoop();
				emit();
				req.onEnd?.();
			};
			try {
				source.start(0);
				req.onStart?.({ durationMs, engine: res.engine });
			} catch {
				activeSource = null;
				isSpeakingAudio = false;
				activeMessageId = null;
				externalStepId = null;
				stopEnvelopeLoop();
				emit();
				req.onError?.("play-failed");
			}
		});

		return { cancel };
	};

	const stopExternalStep = (stepId?: string) => {
		if (stepId && externalStepId !== stepId) return;
		externalStepId = null;
		stopAll();
	};

	const resetStream = () => {
		streamMessageId = null;
		chunker = new StreamingSpeechChunker({ skipCodeAndMath: prefs.skipCodeAndMath });
	};

	const updatePrefs = (patch: Partial<LocalTtsPrefs>) => {
		const next: LocalTtsPrefs = { ...prefs, ...patch };
		if (patch.engine && patch.engine !== prefs.engine && patch.voice === undefined) {
			next.voice = "auto";
		}
		if (patch.skipCodeAndMath !== undefined && patch.skipCodeAndMath !== prefs.skipCodeAndMath) {
			chunker = new StreamingSpeechChunker({ skipCodeAndMath: next.skipCodeAndMath });
		}
		prefs = next;
		persistPrefs();
		if (patch.enabled === false) stopAll();
		emit();
	};

	const testVoice = () => {
		speakText("你好呀！我是你的伴学老师，学累了可以眨眨眼放松一下，接下来我们一起把知识点彻底弄懂～", {
			messageId: "__test__",
			interrupt: true,
			force: true,
		});
	};

	const onVisibility = () => {
		if (document.visibilityState === "hidden" && activeSource) stopAll();
	};
	if (typeof document !== "undefined") {
		document.addEventListener("visibilitychange", onVisibility);
	}

	// Fetch initial TTS status asynchronously
	void refreshStatus();

	return {
		get prefs() {
			return prefs;
		},
		get serverStatus() {
			return serverStatus;
		},
		get isSpeakingAudio() {
			return isSpeakingAudio;
		},
		get queuedCount() {
			return queuedCount;
		},
		get activeEngine() {
			return activeEngine;
		},
		get activeMessageId() {
			return activeMessageId;
		},
		audioLevelRef,
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		getVersion() {
			return version;
		},
		updatePrefs,
		refreshStatus,
		startKokoroSetup,
		speakText,
		speakBubble,
		enqueueStreamText,
		flushStream,
		resetStream,
		acquireSpeechLock,
		releaseSpeechLock,
		prefetchExternal,
		speakExternalStep,
		stopExternalStep,
		stopAll,
		testVoice,
		dispose() {
			disposed = true;
			speechLockOwner = null;
			externalStepId = null;
			externalCache.clear();
			stopDownloadPolling();
			if (typeof document !== "undefined") {
				document.removeEventListener("visibilitychange", onVisibility);
			}
			stopAll();
			if (audioCtx && audioCtx.state !== "closed") {
				void audioCtx.close().catch(() => {});
			}
			audioCtx = null;
			analyser = null;
			listeners.clear();
		},
	};
}

/** Subscribe a React component to a shared `LocalTtsController`. */
export function useTtsVersion(tts: LocalTtsController): number {
	return useSyncExternalStore(
		(cb) => tts.subscribe(cb),
		() => tts.getVersion(),
		() => 0,
	);
}
