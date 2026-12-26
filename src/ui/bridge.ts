/**
 * Optional cross-plugin companion bridge exposed on `window.__lhLive2dBridge`
 * so partner plugins (such as `live-whiteboard`) can share Live2D Companion's
 * TTS engine, 60fps RMS lip-sync, expressions, and speech mutex without
 * double-speaking during Mode A whiteboard derivations.
 */

import type { LocalTtsController } from "./use-local-tts";
import type { CompanionExpression } from "../core/index.ts";

export interface LhLive2dCompanionBridge {
	readonly version: 1;
	isAvailable(): boolean;
	acquireSpeechLock(owner: string): boolean;
	releaseSpeechLock(owner: string): void;
	prefetchStep(text: string): Promise<void>;
	speakStep(req: {
		stepId: string;
		text: string;
		expression?: "neutral" | "happy" | "thinking" | "encourage";
		onStart?: (info: { durationMs: number; engine: string }) => void;
		onEnd?: () => void;
		onError?: (reason: string) => void;
	}): { cancel(): void };
	stop(stepId?: string): void;
	react(expression: "neutral" | "happy" | "thinking" | "encourage", bubble?: string): void;
}

declare global {
	interface Window {
		__lhLive2dBridge?: LhLive2dCompanionBridge;
	}
}

function mapExpression(expr?: "neutral" | "happy" | "thinking" | "encourage"): CompanionExpression {
	if (expr === "encourage") return "encourage";
	if (expr === "happy") return "happy";
	if (expr === "thinking") return "thinking";
	return "neutral";
}

export function registerLive2dBridge(opts: {
	tts: LocalTtsController;
	onReact: (expression: CompanionExpression, bubble?: string) => void;
}): () => void {
	const token = Symbol("lh-live2d-bridge");
	let active = true;

	const bridge: LhLive2dCompanionBridge & { __token?: symbol } = {
		version: 1,
		__token: token,
		isAvailable() {
			return active;
		},
		acquireSpeechLock(owner: string) {
			if (!active) return false;
			return opts.tts.acquireSpeechLock(owner);
		},
		releaseSpeechLock(owner: string) {
			opts.tts.releaseSpeechLock(owner);
		},
		async prefetchStep(text: string) {
			if (!active) return;
			await opts.tts.prefetchExternal(text);
		},
		speakStep(req) {
			if (!active) {
				req.onError?.("bridge-inactive");
				return { cancel() {} };
			}
			if (req.expression) {
				opts.onReact(mapExpression(req.expression));
			}
			return opts.tts.speakExternalStep({
				stepId: req.stepId,
				text: req.text,
				onStart: req.onStart,
				onEnd: req.onEnd,
				onError: req.onError,
			});
		},
		stop(stepId?: string) {
			opts.tts.stopExternalStep(stepId);
		},
		react(expression, bubble) {
			if (!active) return;
			opts.onReact(mapExpression(expression), bubble);
		},
	};

	if (typeof window !== "undefined") {
		window.__lhLive2dBridge = bridge;
	}

	return () => {
		active = false;
		opts.tts.releaseSpeechLock();
		if (typeof window !== "undefined" && (window.__lhLive2dBridge as { __token?: symbol } | undefined)?.__token === token) {
			delete window.__lhLive2dBridge;
		}
	};
}
