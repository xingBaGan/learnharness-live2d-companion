import type { PluginBackendContext } from "learnharness-plugin-api";
import type { LocalTtsEngine } from "./core/index.ts";
import { createLocalTtsService } from "./server/tts-service.ts";

const VALID_ENGINES = new Set<LocalTtsEngine>(["edge-neural", "kokoro", "macos-say", "browser"]);

export function activate(ctx: PluginBackendContext): void {
	const ttsService = createLocalTtsService({
		codeDirectory: ctx.directory,
		dataDirectory: ctx.dataDirectory,
		learningDirectory: ctx.learning.directory,
		signal: ctx.signal,
	});

	ctx.cleanup(() => {
		ttsService.dispose();
	});

	ctx.handle("tts.status", async () => {
		return ttsService.getLocalTtsStatus();
	});

	ctx.handle("tts.setup", async () => {
		void ttsService.startKokoroModelSetup();
		return ttsService.getLocalTtsStatus();
	});

	ctx.handle("tts.synthesize", async (rawInput) => {
		if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
			throw new Error("tts:synthesize requires an object input");
		}
		const input = rawInput as Record<string, unknown>;
		const text = typeof input.text === "string" ? input.text.trim() : "";
		if (!text) throw new Error("text must be a non-empty string");
		if (text.length > 1500) throw new Error("text exceeds 1500 character limit");

		const requestedEngine =
			typeof input.engine === "string" && VALID_ENGINES.has(input.engine as LocalTtsEngine)
				? (input.engine as LocalTtsEngine)
				: "edge-neural";
		const voice = typeof input.voice === "string" ? input.voice.trim() : "auto";
		const rate =
			typeof input.rate === "number" && Number.isFinite(input.rate)
				? Math.max(0.7, Math.min(1.6, input.rate))
				: 1.04;

		const result = await ttsService.synthesizeLocalTts({
			text,
			engine: requestedEngine === "browser" ? "edge-neural" : requestedEngine,
			voice,
			rate,
		});
		return {
			audioBase64: result.audio.toString("base64"),
			contentType: result.contentType,
			engine: result.engine,
			...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
		};
	});

	ctx.handle("session.read", async (rawInput) => {
		if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
			throw new Error("session:read requires { chatId }");
		}
		const chatId = typeof (rawInput as { chatId?: unknown }).chatId === "string"
			? (rawInput as { chatId: string }).chatId.trim()
			: "";
		if (!chatId) throw new Error("chatId is required");
		return ctx.learning.getSession(chatId);
	});
}
