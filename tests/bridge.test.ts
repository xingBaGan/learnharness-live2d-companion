import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { registerLive2dBridge } from "../src/ui/bridge.ts";
import type { LocalTtsController } from "../src/ui/use-local-tts.ts";

function makeFakeTts() {
	let lock: string | null = null;
	const calls: string[] = [];
	const tts = {
		acquireSpeechLock(owner: string) {
			if (lock !== null && lock !== owner) return false;
			lock = owner;
			calls.push(`lock:${owner}`);
			return true;
		},
		releaseSpeechLock(owner?: string) {
			if (owner && lock !== owner) return;
			lock = null;
			calls.push(`unlock:${owner ?? "*"}`);
		},
		async prefetchExternal(text: string) {
			calls.push(`prefetch:${text}`);
		},
		speakExternalStep(req: { stepId: string; text: string; onEnd?: () => void }) {
			calls.push(`speak:${req.stepId}`);
			return {
				cancel() {
					calls.push(`cancel:${req.stepId}`);
				},
			};
		},
		stopExternalStep(stepId?: string) {
			calls.push(`stop:${stepId ?? "*"}`);
		},
	} as unknown as LocalTtsController;
	return { tts, calls, getLock: () => lock };
}

describe("Live2D Companion bridge", () => {
	it("registers window.__lhLive2dBridge, enforces speech lock, and cleans up safely", async () => {
		const fakeGlobal = {} as { __lhLive2dBridge?: unknown };
		const prevWin = (globalThis as Record<string, unknown>).window;
		(globalThis as Record<string, unknown>).window = fakeGlobal;
		try {
			const { tts, calls, getLock } = makeFakeTts();
			const reacted: string[] = [];
			const dispose = registerLive2dBridge({
				tts,
				onReact: (expr) => reacted.push(expr),
			});

			const bridge = fakeGlobal.__lhLive2dBridge as {
				version: number;
				isAvailable(): boolean;
				acquireSpeechLock(owner: string): boolean;
				releaseSpeechLock(owner: string): void;
				prefetchStep(text: string): Promise<void>;
				speakStep(req: { stepId: string; text: string; expression?: "happy" }): { cancel(): void };
				stop(stepId?: string): void;
			};
			assert.equal(bridge.version, 1);
			assert.equal(bridge.isAvailable(), true);
			assert.equal(bridge.acquireSpeechLock("live-whiteboard"), true);
			assert.equal(bridge.acquireSpeechLock("other-plugin"), false);
			await bridge.prefetchStep("Step 1");
			const h = bridge.speakStep({ stepId: "s1", text: "Hello", expression: "happy" });
			assert.deepEqual(reacted, ["happy"]);
			h.cancel();
			bridge.stop("s1");
			bridge.releaseSpeechLock("live-whiteboard");
			assert.equal(getLock(), null);
			assert.deepEqual(calls, [
				"lock:live-whiteboard",
				"prefetch:Step 1",
				"speak:s1",
				"cancel:s1",
				"stop:s1",
				"unlock:live-whiteboard",
			]);

			// Dispose deletes bridge cleanly
			dispose();
			assert.equal(fakeGlobal.__lhLive2dBridge, undefined);
		} finally {
			if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
			else (globalThis as Record<string, unknown>).window = prevWin;
		}
	});
});
