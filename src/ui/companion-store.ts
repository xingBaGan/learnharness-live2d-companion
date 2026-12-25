/**
 * Shared reactive Companion state store (persists prefs & stats in the exact
 * same localStorage keys as the original LearnHarness fork so bond XP, streaks,
 * and voice choices survive the migration seamlessly).
 */

import { useSyncExternalStore } from "react";
import type { PluginSurfaceTarget } from "learnharness-plugin-api";
import {
	INITIAL_COMPANION_STATS,
	analyzeStreamingText,
	extractAssistantSpeechText,
	extractAssistantStreamSnapshot,
	normalizeCompanionStats,
	reactToGlassesToggle,
	reactToHeadPatComplete,
	reactToPracticeOutcome,
	reactToQuizAnswer,
	reactToTap,
	reactToZoneTap,
	type CompanionDockMode,
	type CompanionEffect,
	type CompanionExpression,
	type CompanionHitZone,
	type CompanionQuestionAnswer,
	type CompanionReaction,
	type CompanionRenderEngine,
	type CompanionStats,
	type LhViewMessage,
} from "../core/index.ts";
import { playCompanionSfx } from "./companion-sfx";
import type { LocalTtsController } from "./use-local-tts";

const PREFS_KEY = "lh.companion.prefs.v2";
const LEGACY_PREFS_KEY = "lh.companion.prefs.v1";
const STATS_KEY = "lh.companion.stats.v1";

export interface CompanionPrefs {
	open: boolean;
	dockMode: CompanionDockMode;
	engine: CompanionRenderEngine;
	muted: boolean;
	cubismUrl: string;
	roamPaused: boolean;
	roamSizeIdx: number;
	glassesOn: boolean;
}

const DEFAULT_PREFS: CompanionPrefs = {
	open: true,
	dockMode: "roam",
	engine: "layered",
	muted: false,
	cubismUrl: "/companion/cubism/model.model3.json",
	roamPaused: false,
	roamSizeIdx: 1,
	glassesOn: true,
};

function isValidDockMode(v: unknown): v is CompanionDockMode {
	return v === "roam" || v === "panel" || v === "floating";
}

function nextDockMode(mode: CompanionDockMode): CompanionDockMode {
	if (mode === "roam") return "panel";
	if (mode === "panel") return "floating";
	return "roam";
}

function readCompanionPrefs(): CompanionPrefs {
	if (typeof window === "undefined") return DEFAULT_PREFS;
	try {
		const rawV2 = window.localStorage.getItem(PREFS_KEY);
		if (rawV2) {
			const parsed = JSON.parse(rawV2) as Partial<CompanionPrefs>;
			return {
				...DEFAULT_PREFS,
				...parsed,
				dockMode: isValidDockMode(parsed.dockMode) ? parsed.dockMode : DEFAULT_PREFS.dockMode,
				roamSizeIdx:
					typeof parsed.roamSizeIdx === "number" && Number.isFinite(parsed.roamSizeIdx)
						? Math.max(0, Math.min(2, Math.floor(parsed.roamSizeIdx)))
						: DEFAULT_PREFS.roamSizeIdx,
				glassesOn: typeof parsed.glassesOn === "boolean" ? parsed.glassesOn : DEFAULT_PREFS.glassesOn,
			};
		}
		const rawV1 = window.localStorage.getItem(LEGACY_PREFS_KEY);
		if (rawV1) {
			const legacy = JSON.parse(rawV1) as Partial<CompanionPrefs>;
			return {
				...DEFAULT_PREFS,
				open: typeof legacy.open === "boolean" ? legacy.open : DEFAULT_PREFS.open,
				engine: legacy.engine === "cubism" ? "cubism" : "layered",
				muted: typeof legacy.muted === "boolean" ? legacy.muted : DEFAULT_PREFS.muted,
				cubismUrl:
					typeof legacy.cubismUrl === "string" && legacy.cubismUrl ? legacy.cubismUrl : DEFAULT_PREFS.cubismUrl,
				dockMode: "roam",
			};
		}
		return DEFAULT_PREFS;
	} catch {
		return DEFAULT_PREFS;
	}
}

function readStatsStorage(): CompanionStats {
	if (typeof window === "undefined") return INITIAL_COMPANION_STATS;
	try {
		const raw = window.localStorage.getItem(STATS_KEY);
		if (!raw) return INITIAL_COMPANION_STATS;
		return normalizeCompanionStats(JSON.parse(raw) as Partial<CompanionStats>);
	} catch {
		return INITIAL_COMPANION_STATS;
	}
}

export interface CompanionSessionSnapshot {
	sessionId: string;
	surfaceTarget: PluginSurfaceTarget | null;
	messages: readonly LhViewMessage[];
	status: "ready" | "submitted" | "streaming" | "error";
	busy: boolean;
}

export interface CompanionStore {
	readonly prefs: CompanionPrefs;
	readonly stats: CompanionStats;
	readonly focusOpen: boolean;
	readonly expression: CompanionExpression;
	readonly speaking: boolean;
	readonly hasReactionOverride: boolean;
	readonly speechPulse: number;
	readonly bubble: string | null;
	readonly effect: CompanionEffect;
	readonly effectTick: number;
	readonly session: CompanionSessionSnapshot | null;
	subscribe(listener: () => void): () => void;
	getVersion(): number;
	ingestSession(snap: CompanionSessionSnapshot): void;
	clearSession(sessionId?: string): void;
	markPendingQuiz(sessionId: string, toolCallId: string): void;
	setOpen(open: boolean): void;
	toggleOpen(): void;
	setDockMode(mode: CompanionDockMode): void;
	toggleDockMode(): void;
	toggleRoamPaused(): void;
	cycleRoamSize(): void;
	setEngine(engine: CompanionRenderEngine): void;
	toggleMuted(): void;
	toggleGlasses(): void;
	setCubismUrl(url: string): void;
	openFocus(): void;
	closeFocus(): void;
	dismissBubble(): void;
	notifyQuizAnswer(answer: CompanionQuestionAnswer): void;
	handleTap(): void;
	handleTapZone(zone: CompanionHitZone): void;
	handleHeadPatComplete(): void;
	triggerPreviewExpression(expr: CompanionExpression): void;
	dispose(): void;
}

export function createCompanionStore(
	tts: LocalTtsController,
	readSavedSession: (chatId: string) => Promise<unknown>,
): CompanionStore {
	let prefs = readCompanionPrefs();
	let stats = readStatsStorage();
	let focusOpen = false;
	let overrideExpr: CompanionExpression | null = null;
	let bubble: string | null = null;
	let effect: CompanionEffect = "none";
	let effectTick = 0;
	let speechPulse = 0;
	let derivedExpression: CompanionExpression = "neutral";
	let streamSpeaking = false;
	let version = 0;
	let disposed = false;

	let session: CompanionSessionSnapshot | null = null;
	let prevChatId: string | null = null;
	let prevStatus: CompanionSessionSnapshot["status"] = "ready";
	let lastTextLen = 0;
	let seenConcludeId: string | null = null;
	let pendingQuiz: { sessionId: string; toolCallId: string } | null = null;
	let tapCount = 0;
	const cheekBurst = { count: 0, lastTs: 0 };

	let overrideTimer: ReturnType<typeof setTimeout> | null = null;
	let bubbleTimer: ReturnType<typeof setTimeout> | null = null;
	const listeners = new Set<() => void>();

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

	const savePrefs = () => {
		try {
			window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
		} catch {
			/* ignore */
		}
	};

	const saveStats = () => {
		try {
			window.localStorage.setItem(STATS_KEY, JSON.stringify(stats));
		} catch {
			/* ignore */
		}
	};

	const applyReaction = (reaction: CompanionReaction) => {
		if (disposed) return;
		if (overrideTimer) clearTimeout(overrideTimer);
		if (bubbleTimer) clearTimeout(bubbleTimer);

		overrideExpr = reaction.expression;
		if (reaction.effect !== "none") {
			effect = reaction.effect;
			effectTick += 1;
		}
		if (reaction.sfx !== "none") {
			playCompanionSfx(reaction.sfx, prefs.muted);
		}
		if (reaction.bubble) {
			bubble = reaction.bubble;
			tts.speakBubble(reaction.bubble);
			bubbleTimer = setTimeout(() => {
				bubble = null;
				emit();
			}, reaction.durationMs);
		}
		overrideTimer = setTimeout(() => {
			overrideExpr = null;
			emit();
		}, reaction.durationMs);
		emit();
	};

	const notifyQuizAnswer = (answer: CompanionQuestionAnswer) => {
		const res = reactToQuizAnswer(answer, stats, Date.now());
		stats = res.stats;
		saveStats();
		applyReaction(res.reaction);
	};

	const inspectPendingQuizInRecord = async (sessionId: string, toolCallId: string) => {
		try {
			const record = (await readSavedSession(sessionId)) as {
				messages?: Array<{ role?: string; toolCallId?: string; details?: unknown }>;
			} | null;
			if (!record || !Array.isArray(record.messages)) return;
			for (let i = record.messages.length - 1; i >= 0; i--) {
				const msg = record.messages[i];
				if (msg?.role === "toolResult" && msg.toolCallId === toolCallId && msg.details && typeof msg.details === "object") {
					const d = msg.details as CompanionQuestionAnswer;
					if (pendingQuiz && pendingQuiz.toolCallId === toolCallId) {
						pendingQuiz = null;
					}
					notifyQuizAnswer(d);
					return;
				}
			}
		} catch {
			/* ignore */
		}
	};

	const ingestSession = (next: CompanionSessionSnapshot) => {
		if (disposed) return;
		const switched = next.sessionId !== prevChatId;
		session = next;
		const snap = extractAssistantStreamSnapshot(next.messages);

		if (switched) {
			prevChatId = next.sessionId;
			prevStatus = next.status;
			lastTextLen = snap.textLength;
			seenConcludeId = snap.latestConclude?.callId ?? null;
			pendingQuiz = null;
			tts.stopAll();
			tts.resetStream();
		} else {
			// Detect newly arrived practice conclude verdict
			const conclude = snap.latestConclude;
			if (conclude && conclude.callId !== seenConcludeId) {
				seenConcludeId = conclude.callId;
				const res = reactToPracticeOutcome(conclude.outcome, stats, stats.answered);
				stats = res.stats;
				saveStats();
				applyReaction(res.reaction);
			}

			// Detect streaming speech pulse & feed live TTS chunker
			if (next.status === "streaming" && snap.textLength > lastTextLen) {
				speechPulse += 1;
			}
			lastTextLen = snap.textLength;

			if (next.status === "streaming") {
				for (let i = next.messages.length - 1; i >= 0; i--) {
					const msg = next.messages[i]!;
					if (msg.role === "assistant") {
						const text = extractAssistantSpeechText(msg);
						if (text) tts.enqueueStreamText(msg.id, text);
						break;
					}
				}
			} else if (prevStatus === "streaming" && next.status === "ready") {
				for (let i = next.messages.length - 1; i >= 0; i--) {
					const msg = next.messages[i]!;
					if (msg.role === "assistant") {
						const text = extractAssistantSpeechText(msg);
						if (text) tts.enqueueStreamText(msg.id, text);
						break;
					}
				}
				tts.flushStream();
			}
			prevStatus = next.status;

			// If a quiz submission was just accepted, inspect transcript or saved record for graded outcome
			if (pendingQuiz && pendingQuiz.sessionId === next.sessionId) {
				const targetId = pendingQuiz.toolCallId;
				let foundInView = false;
				for (let i = next.messages.length - 1; i >= 0; i--) {
					const msg = next.messages[i]!;
					if (msg.role !== "assistant") continue;
					for (const part of msg.parts) {
						if (part.toolCallId === targetId && part.state === "output-available" && part.output && typeof part.output === "object") {
							pendingQuiz = null;
							foundInView = true;
							notifyQuizAnswer(part.output as CompanionQuestionAnswer);
							break;
						}
					}
					if (foundInView) break;
				}
				if (!foundInView) {
					void inspectPendingQuizInRecord(next.sessionId, targetId);
				}
			}
		}

		// Derive idle/streaming expression
		streamSpeaking = next.status === "streaming" && !snap.isReasoning && snap.textLength > 0;
		if (next.status === "submitted" || (next.busy && snap.isReasoning)) {
			derivedExpression = "thinking";
		} else if (streamSpeaking) {
			derivedExpression = analyzeStreamingText(snap.tailText);
		} else if (tts.isSpeakingAudio) {
			derivedExpression = "explain";
		} else {
			derivedExpression = "neutral";
		}
		emit();
	};

	// Mirror audioSpeaking changes so expression stays "explain" during TTS playback
	const unsubTts = tts.subscribe(() => {
		if (!streamSpeaking && !(session && (session.status === "submitted" || session.busy))) {
			const nextExpr: CompanionExpression = tts.isSpeakingAudio ? "explain" : "neutral";
			if (nextExpr !== derivedExpression) {
				derivedExpression = nextExpr;
				emit();
			}
		}
	});

	return {
		get prefs() {
			return prefs;
		},
		get stats() {
			return stats;
		},
		get focusOpen() {
			return focusOpen;
		},
		get expression() {
			return overrideExpr ?? derivedExpression;
		},
		get speaking() {
			return streamSpeaking || tts.isSpeakingAudio;
		},
		get hasReactionOverride() {
			return overrideExpr !== null;
		},
		get speechPulse() {
			return speechPulse;
		},
		get bubble() {
			return bubble;
		},
		get effect() {
			return effect;
		},
		get effectTick() {
			return effectTick;
		},
		get session() {
			return session;
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		getVersion() {
			return version;
		},
		ingestSession,
		clearSession(sessionId) {
			if (!sessionId || session?.sessionId === sessionId) {
				session = null;
				prevChatId = null;
				tts.stopAll();
				tts.resetStream();
				emit();
			}
		},
		markPendingQuiz(sessionId, toolCallId) {
			pendingQuiz = { sessionId, toolCallId };
		},
		setOpen(open) {
			prefs = { ...prefs, open };
			savePrefs();
			emit();
		},
		toggleOpen() {
			prefs = { ...prefs, open: !prefs.open };
			savePrefs();
			emit();
		},
		setDockMode(dockMode) {
			prefs = { ...prefs, dockMode };
			savePrefs();
			emit();
		},
		toggleDockMode() {
			prefs = { ...prefs, dockMode: nextDockMode(prefs.dockMode) };
			savePrefs();
			emit();
		},
		toggleRoamPaused() {
			prefs = { ...prefs, roamPaused: !prefs.roamPaused };
			savePrefs();
			emit();
		},
		cycleRoamSize() {
			prefs = { ...prefs, roamSizeIdx: (prefs.roamSizeIdx + 1) % 3 };
			savePrefs();
			emit();
		},
		setEngine(engine) {
			prefs = { ...prefs, engine };
			savePrefs();
			emit();
		},
		toggleMuted() {
			prefs = { ...prefs, muted: !prefs.muted };
			savePrefs();
			emit();
		},
		toggleGlasses() {
			tapCount += 1;
			const nextOn = !prefs.glassesOn;
			prefs = { ...prefs, glassesOn: nextOn };
			savePrefs();
			applyReaction(reactToGlassesToggle(nextOn, tapCount));
		},
		setCubismUrl(cubismUrl) {
			prefs = { ...prefs, cubismUrl };
			savePrefs();
			emit();
		},
		openFocus() {
			focusOpen = true;
			emit();
		},
		closeFocus() {
			focusOpen = false;
			emit();
		},
		dismissBubble() {
			bubble = null;
			emit();
		},
		notifyQuizAnswer,
		handleTap() {
			tapCount += 1;
			applyReaction(reactToTap(stats, tapCount));
		},
		handleTapZone(zone) {
			tapCount += 1;
			const now = Date.now();
			let consecutiveCheekPokes = 0;
			if (zone === "cheek_l" || zone === "cheek_r") {
				if (now - cheekBurst.lastTs < 6500) cheekBurst.count += 1;
				else cheekBurst.count = 1;
				cheekBurst.lastTs = now;
				consecutiveCheekPokes = cheekBurst.count;
			}
			const res = reactToZoneTap(zone, stats, {
				seed: tapCount,
				consecutiveCheekPokes,
				nowMs: now,
			});
			stats = res.stats;
			saveStats();
			applyReaction(res.reaction);
		},
		handleHeadPatComplete() {
			tapCount += 1;
			const res = reactToHeadPatComplete(stats, Date.now(), tapCount);
			stats = res.stats;
			saveStats();
			applyReaction(res.reaction);
		},
		triggerPreviewExpression(expr) {
			const eff: CompanionEffect =
				expr === "happy"
					? "sparkle"
					: expr === "bliss" || expr === "shy"
						? "heart_burst"
						: expr === "confident"
							? "glasses_glint"
							: expr === "encourage" || expr === "pout"
								? "warm_glow"
								: "none";
			applyReaction({
				expression: expr,
				effect: eff,
				sfx: expr === "happy" ? "correct" : expr === "bliss" ? "pat" : expr === "confident" ? "glint" : "tap",
				bubble: null,
				durationMs: 4200,
			});
		},
		dispose() {
			disposed = true;
			unsubTts();
			if (overrideTimer) clearTimeout(overrideTimer);
			if (bubbleTimer) clearTimeout(bubbleTimer);
			listeners.clear();
		},
	};
}

export function useCompanionVersion(store: CompanionStore): number {
	return useSyncExternalStore(
		(cb) => store.subscribe(cb),
		() => store.getVersion(),
		() => 0,
	);
}
