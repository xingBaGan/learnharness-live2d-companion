/**
 * Plugin-scoped local offline & Edge Neural TTS orchestration:
 * - Primary neural engine: persistent Edge Neural Python worker via `uv`
 * - Offline neural engine: persistent Kokoro-82M v1.1-zh Python worker via `uv`
 *   (reuses `<learningDirectory>/tts-models/kokoro-v1.1-zh` if already downloaded;
 *    otherwise downloads into `<dataDirectory>/tts-models/kokoro-v1.1-zh`)
 * - Zero-download fallback: macOS `/usr/bin/say` outputting standard WAV directly
 * - Strict input validation, voice whitelisting, and clean per-activation teardown
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, statSync } from "node:fs";
import { mkdir, readFile, rename, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import {
	EDGE_NEURAL_VOICES,
	KOKORO_CURATED_VOICES,
	detectSpeechLocale,
	type LocalTtsEngine,
	type TtsSetupState,
	type TtsStatusResponse,
	type TtsVoiceInfo,
} from "../core/index.ts";

const execFileAsync = promisify(execFile);

interface ModelAssetSpec {
	filename: string;
	url: string;
	minBytes: number;
}

const KOKORO_ASSETS: readonly ModelAssetSpec[] = [
	{
		filename: "config.json",
		url: "https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh/resolve/main/config.json",
		minBytes: 500,
	},
	{
		filename: "voices-v1.1-zh.bin",
		url: "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/voices-v1.1-zh.bin",
		minBytes: 10_000_000,
	},
	{
		filename: "kokoro-v1.1-zh.onnx",
		url: "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/kokoro-v1.1-zh.onnx",
		minBytes: 100_000_000,
	},
];

const PREFERRED_SAY_VOICES: ReadonlyArray<{
	base: string;
	label: string;
	lang: string;
	recommended?: boolean;
}> = [
	{ base: "Tingting", label: "婷婷 (中文女声)", lang: "zh-CN", recommended: true },
	{ base: "Meijia", label: "美佳 (中文台湾女声)", lang: "zh-TW" },
	{ base: "Sinji", label: "善怡 (粤语女声)", lang: "zh-HK" },
	{ base: "Samantha", label: "Samantha (English Female)", lang: "en-US" },
	{ base: "Shelley", label: "Shelley (中文女声)", lang: "zh-CN" },
	{ base: "Sandy", label: "Sandy (中文女声)", lang: "zh-CN" },
	{ base: "Eddy", label: "Eddy (中文男声)", lang: "zh-CN" },
];

interface SayVoiceCache {
	voices: TtsVoiceInfo[];
	allowedNames: Set<string>;
	defaultZh: string | null;
	defaultEn: string | null;
}

interface WorkerState {
	proc: ChildProcess | null;
	port: number | null;
	starting: Promise<number> | null;
	lastError: string | null;
}

export interface LocalTtsServiceConfig {
	codeDirectory: string;
	dataDirectory: string;
	learningDirectory: string;
	signal: AbortSignal;
}

export interface SynthesizeLocalTtsRequest {
	text: string;
	engine?: LocalTtsEngine;
	voice?: string;
	rate?: number;
}

export interface SynthesizeLocalTtsResult {
	audio: Buffer;
	contentType: "audio/mpeg" | "audio/wav";
	engine: Exclude<LocalTtsEngine, "browser">;
	fallbackReason?: string;
}

export function createLocalTtsService(config: LocalTtsServiceConfig) {
	const legacyModelDir = path.join(config.learningDirectory, "tts-models", "kokoro-v1.1-zh");
	const pluginModelDir = path.join(config.dataDirectory, "tts-models", "kokoro-v1.1-zh");
	const workerScriptPath = path.join(config.codeDirectory, "assets", "scripts", "local-tts-worker.py");
	const edgeWorkerScriptPath = path.join(config.codeDirectory, "assets", "scripts", "edge-tts-worker.py");

	let disposed = false;
	let uvChecked = false;
	let uvBin: string | null = null;
	let sayCache: SayVoiceCache | null = null;
	let setupPromise: Promise<TtsSetupState> | null = null;
	let setup: TtsSetupState = {
		status: "idle",
		progress: 0,
		currentFile: null,
		downloadedBytes: 0,
		totalBytes: 0,
		error: null,
	};
	const worker: WorkerState = { proc: null, port: null, starting: null, lastError: null };
	const edgeWorker: WorkerState = { proc: null, port: null, starting: null, lastError: null };

	function killWorkers(): void {
		for (const w of [worker, edgeWorker]) {
			const proc = w.proc;
			if (proc && !proc.killed) {
				try {
					proc.kill("SIGTERM");
				} catch {
					/* ignore */
				}
			}
			w.proc = null;
			w.port = null;
			w.starting = null;
		}
	}

	function dispose(): void {
		disposed = true;
		killWorkers();
	}

	function modelsReadyIn(dir: string): boolean {
		for (const asset of KOKORO_ASSETS) {
			const fullPath = path.join(dir, asset.filename);
			if (!existsSync(fullPath)) return false;
			try {
				const st = statSync(fullPath);
				if (!st.isFile() || st.size < asset.minBytes) return false;
			} catch {
				return false;
			}
		}
		return true;
	}

	/** Reuse pre-existing host Kokoro weights if ready; otherwise use plugin data dir. */
	function resolveKokoroModelDir(): string {
		if (modelsReadyIn(legacyModelDir)) return legacyModelDir;
		return pluginModelDir;
	}

	function areKokoroModelsReady(): boolean {
		return modelsReadyIn(legacyModelDir) || modelsReadyIn(pluginModelDir);
	}

	async function resolveUvBinary(): Promise<string | null> {
		if (uvChecked) return uvBin;

		const candidates = [
			"uv",
			"/opt/homebrew/bin/uv",
			"/usr/local/bin/uv",
			path.join(os.homedir(), ".local", "bin", "uv"),
			path.join(os.homedir(), ".cargo", "bin", "uv"),
		];

		for (const candidate of candidates) {
			try {
				await execFileAsync(candidate, ["--version"], { timeout: 3000 });
				uvBin = candidate;
				uvChecked = true;
				return candidate;
			} catch {
				/* try next */
			}
		}

		uvChecked = true;
		uvBin = null;
		return null;
	}

	function startKokoroModelSetup(): Promise<TtsSetupState> {
		if (areKokoroModelsReady()) {
			setup = {
				status: "ready",
				progress: 100,
				currentFile: null,
				downloadedBytes: 0,
				totalBytes: 0,
				error: null,
			};
			return Promise.resolve({ ...setup });
		}
		if (setupPromise) return setupPromise;

		setup = {
			status: "downloading",
			progress: 0,
			currentFile: KOKORO_ASSETS[0]!.filename,
			downloadedBytes: 0,
			totalBytes: 0,
			error: null,
		};

		const run = async (): Promise<TtsSetupState> => {
			try {
				await mkdir(pluginModelDir, { recursive: true });
				const estimatedTotal = 380_000_000;
				let completedBytes = 0;

				for (const asset of KOKORO_ASSETS) {
					if (disposed || config.signal.aborted) {
						throw new Error("TTS setup cancelled");
					}
					const dest = path.join(pluginModelDir, asset.filename);
					if (existsSync(dest)) {
						const st = statSync(dest);
						if (st.isFile() && st.size >= asset.minBytes) {
							completedBytes += st.size;
							continue;
						}
					}

					setup.currentFile = asset.filename;
					const partPath = `${dest}.part`;

					const res = await fetch(asset.url, { redirect: "follow", signal: config.signal });
					if (!res.ok || !res.body) {
						throw new Error(`Failed to download ${asset.filename} (HTTP ${res.status})`);
					}

					const contentLen = Number(res.headers.get("content-length") || "0");
					const denom = Math.max(estimatedTotal, completedBytes + contentLen);
					setup.totalBytes = denom;

					let fileRead = 0;
					const reader = res.body.getReader();
					const fileStream = createWriteStream(partPath);

					try {
						const nodeReadable = new Readable({
							async read() {
								try {
									const { done, value } = await reader.read();
									if (done) {
										this.push(null);
										return;
									}
									fileRead += value.byteLength;
									setup.downloadedBytes = completedBytes + fileRead;
									setup.progress = Math.min(
										99,
										Math.round(((completedBytes + fileRead) / Math.max(1, denom)) * 100),
									);
									this.push(Buffer.from(value));
								} catch (err) {
									this.destroy(err instanceof Error ? err : new Error(String(err)));
								}
							},
						});
						await pipeline(nodeReadable, fileStream);
					} catch (err) {
						await unlink(partPath).catch(() => {});
						throw err;
					}

					await rename(partPath, dest);
					completedBytes += fileRead;
				}

				setup = {
					status: "ready",
					progress: 100,
					currentFile: null,
					downloadedBytes: completedBytes,
					totalBytes: completedBytes,
					error: null,
				};
				return { ...setup };
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				setup = {
					status: "error",
					progress: setup.progress,
					currentFile: setup.currentFile,
					downloadedBytes: setup.downloadedBytes,
					totalBytes: setup.totalBytes,
					error: msg,
				};
				return { ...setup };
			} finally {
				setupPromise = null;
			}
		};

		setupPromise = run();
		return setupPromise;
	}

	function spawnWorker(
		state: WorkerState,
		uv: string,
		args: string[],
		label: string,
		timeoutMs: number,
	): Promise<number> {
		if (disposed || config.signal.aborted) {
			return Promise.reject(new Error(`${label} aborted (plugin deactivated)`));
		}
		if (state.port && state.proc && state.proc.exitCode === null) {
			return Promise.resolve(state.port);
		}
		if (state.starting) {
			return state.starting;
		}

		state.starting = new Promise<number>((resolve, reject) => {
			const child = spawn(uv, args, {
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env },
			});
			state.proc = child;
			state.port = null;
			state.lastError = null;

			let settled = false;
			let stdoutBuf = "";
			let stderrTail = "";

			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					try {
						child.kill("SIGTERM");
					} catch {
						/* ignore */
					}
					state.proc = null;
					state.port = null;
					state.starting = null;
					state.lastError = `${label} timed out during startup`;
					reject(new Error(state.lastError));
				}
			}, timeoutMs);

			child.stdout?.on("data", (chunk: Buffer) => {
				stdoutBuf += chunk.toString("utf8");
				const lines = stdoutBuf.split(/\r?\n/);
				stdoutBuf = lines.pop() ?? "";
				for (const line of lines) {
					const match = /^READY\s+(\d+)$/.exec(line.trim());
					if (match && !settled) {
						const port = Number(match[1]);
						settled = true;
						clearTimeout(timer);
						state.port = port;
						state.starting = null;
						resolve(port);
					}
				}
			});

			child.stderr?.on("data", (chunk: Buffer) => {
				stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1200);
			});

			child.on("error", (err) => {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					state.proc = null;
					state.port = null;
					state.starting = null;
					state.lastError = err.message;
					reject(err);
				}
			});

			child.on("exit", (code, sig) => {
				if (state.proc === child) {
					state.proc = null;
					state.port = null;
				}
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					state.starting = null;
					const msg = `${label} exited early (code=${code}, signal=${sig}): ${stderrTail.slice(-300)}`;
					state.lastError = msg;
					reject(new Error(msg));
				}
			});
		});

		return state.starting;
	}

	async function ensureKokoroWorker(): Promise<number> {
		const uv = await resolveUvBinary();
		if (!uv) throw new Error("uv is not installed on this machine");
		if (!areKokoroModelsReady()) throw new Error("Kokoro model weights are not downloaded yet");
		if (!existsSync(workerScriptPath)) throw new Error(`Missing TTS worker script: ${workerScriptPath}`);

		const modelDir = resolveKokoroModelDir();
		return spawnWorker(
			worker,
			uv,
			[
				"run",
				"--python",
				"3.12",
				"--with",
				"kokoro-onnx",
				"--with",
				"soundfile",
				"--with",
				"numpy",
				"--with",
				"misaki-fork[zh]",
				workerScriptPath,
				"--model-dir",
				modelDir,
				"--port",
				"0",
				"--idle-seconds",
				"900",
				"--parent-pid",
				String(process.pid),
			],
			"Kokoro worker",
			120_000,
		);
	}

	async function synthesizeWithKokoro(text: string, voice: string, rate: number): Promise<Buffer> {
		const port = await ensureKokoroWorker();
		const locale = detectSpeechLocale(text);
		const resolvedVoice = voice && voice !== "auto" ? voice : locale === "en" ? "af_maple" : "zf_001";

		const res = await fetch(`http://127.0.0.1:${port}/synthesize`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text, voice: resolvedVoice, rate }),
			signal: AbortSignal.any([config.signal, AbortSignal.timeout(30_000)]),
		});
		if (!res.ok) {
			const errText = await res.text().catch(() => "");
			throw new Error(`Kokoro synthesize failed (${res.status}): ${errText.slice(0, 200)}`);
		}
		return Buffer.from(await res.arrayBuffer());
	}

	async function ensureEdgeWorker(): Promise<number> {
		const uv = await resolveUvBinary();
		if (!uv) throw new Error("uv is not installed on this machine");
		if (!existsSync(edgeWorkerScriptPath)) throw new Error(`Missing Edge TTS worker script: ${edgeWorkerScriptPath}`);

		return spawnWorker(
			edgeWorker,
			uv,
			[
				"run",
				"--python",
				"3.12",
				"--with",
				"edge-tts",
				edgeWorkerScriptPath,
				"--port",
				"0",
				"--idle-seconds",
				"900",
				"--parent-pid",
				String(process.pid),
			],
			"Edge TTS worker",
			45_000,
		);
	}

	async function synthesizeWithEdgeNeural(text: string, voice: string, rate: number): Promise<Buffer> {
		const port = await ensureEdgeWorker();
		const locale = detectSpeechLocale(text);
		const resolvedVoice =
			voice && voice !== "auto"
				? voice
				: locale === "en"
					? "en-US-JennyNeural"
					: "zh-CN-XiaoyiNeural";

		const res = await fetch(`http://127.0.0.1:${port}/synthesize`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text, voice: resolvedVoice, rate }),
			signal: AbortSignal.any([config.signal, AbortSignal.timeout(12_000)]),
		});
		if (!res.ok) {
			const errText = await res.text().catch(() => "");
			throw new Error(`Edge Neural synthesize failed (${res.status}): ${errText.slice(0, 200)}`);
		}
		return Buffer.from(await res.arrayBuffer());
	}

	async function loadMacOsSayVoices(): Promise<SayVoiceCache> {
		if (sayCache) return sayCache;
		if (process.platform !== "darwin") {
			sayCache = { voices: [], allowedNames: new Set(), defaultZh: null, defaultEn: null };
			return sayCache;
		}

		const allowedNames = new Set<string>();
		const discovered: Array<{ full: string; base: string; lang: string }> = [];
		try {
			const { stdout } = await execFileAsync("/usr/bin/say", ["-v", "?"], { timeout: 4000 });
			for (const rawLine of stdout.split(/\r?\n/)) {
				const match = /^(.+?)\s+([a-z]{2}_[A-Z]{2})\s+#/.exec(rawLine.trim());
				if (!match) continue;
				const full = match[1]!.trim();
				const lang = match[2]!.replace("_", "-");
				const base = full.replace(/\s*\(.*\)$/, "").trim();
				allowedNames.add(full);
				if (base) allowedNames.add(base);
				discovered.push({ full, base, lang });
			}
		} catch {
			sayCache = { voices: [], allowedNames: new Set(), defaultZh: null, defaultEn: null };
			return sayCache;
		}

		const voices: TtsVoiceInfo[] = [];
		const seenIds = new Set<string>();
		for (const pref of PREFERRED_SAY_VOICES) {
			const match = discovered.find(
				(d) =>
					d.base.toLowerCase() === pref.base.toLowerCase() &&
					d.lang.toLowerCase().startsWith(pref.lang.slice(0, 2).toLowerCase()),
			);
			if (!match) continue;
			const hasMultipleLocales =
				discovered.filter((d) => d.base.toLowerCase() === pref.base.toLowerCase()).length > 1;
			const id = hasMultipleLocales ? match.full : match.base;
			if (seenIds.has(id)) continue;
			seenIds.add(id);
			voices.push({
				id,
				name: pref.label,
				lang: match.lang,
				engine: "macos-say",
				recommended: pref.recommended,
			});
		}

		if (voices.length === 0 && discovered.length > 0) {
			const first = discovered[0]!;
			voices.push({
				id: first.full,
				name: first.full,
				lang: first.lang,
				engine: "macos-say",
				recommended: true,
			});
		}

		sayCache = {
			voices,
			allowedNames,
			defaultZh: voices.find((v) => v.lang.startsWith("zh"))?.id ?? discovered.find((d) => d.lang.startsWith("zh"))?.full ?? null,
			defaultEn: voices.find((v) => v.lang.startsWith("en"))?.id ?? discovered.find((d) => d.lang.startsWith("en"))?.full ?? null,
		};
		return sayCache;
	}

	async function synthesizeWithMacOsSay(text: string, voice: string, rate: number): Promise<Buffer> {
		if (process.platform !== "darwin") {
			throw new Error("macOS say is only available on darwin");
		}
		const cache = await loadMacOsSayVoices();
		const locale = detectSpeechLocale(text);
		const selectedVoice =
			voice && voice !== "auto" && cache.allowedNames.has(voice)
				? voice
				: locale === "en"
					? (cache.defaultEn ?? cache.defaultZh)
					: (cache.defaultZh ?? cache.defaultEn);

		const clampedRate = Math.max(0.7, Math.min(1.6, Number.isFinite(rate) ? rate : 1.0));
		const wpm = Math.round(185 * clampedRate);
		const tmpPath = path.join(os.tmpdir(), `lh-tts-${randomUUID()}.wav`);
		const args: string[] = [];
		if (selectedVoice) args.push("-v", selectedVoice);
		args.push("-r", String(wpm), "--file-format=WAVE", "--data-format=LEI16@22050", "-o", tmpPath, "--", text);

		try {
			await execFileAsync("/usr/bin/say", args, { timeout: 25_000 });
			return await readFile(tmpPath);
		} finally {
			await unlink(tmpPath).catch(() => {});
		}
	}

	async function getLocalTtsStatus(): Promise<TtsStatusResponse> {
		const uv = await resolveUvBinary();
		const modelsReady = areKokoroModelsReady();
		const say = await loadMacOsSayVoices();

		if (modelsReady && setup.status !== "ready") {
			setup = {
				status: "ready",
				progress: 100,
				currentFile: null,
				downloadedBytes: setup.downloadedBytes,
				totalBytes: setup.totalBytes,
				error: null,
			};
		}

		const edgeAvailable = Boolean(uv);
		const kokoroAvailable = Boolean(uv);
		const macOsAvailable = process.platform === "darwin" && say.voices.length > 0;

		return {
			platform: process.platform,
			defaultEngine: edgeAvailable ? "edge-neural" : kokoroAvailable ? "kokoro" : macOsAvailable ? "macos-say" : "browser",
			engines: {
				"edge-neural": {
					available: edgeAvailable,
					workerRunning: Boolean(edgeWorker.port && edgeWorker.proc && edgeWorker.proc.exitCode === null),
					voices: [...EDGE_NEURAL_VOICES],
				},
				kokoro: {
					available: kokoroAvailable,
					uvAvailable: Boolean(uv),
					modelsReady,
					workerRunning: Boolean(worker.port && worker.proc && worker.proc.exitCode === null),
					setup: { ...setup },
					voices: [...KOKORO_CURATED_VOICES],
				},
				"macos-say": {
					available: macOsAvailable,
					voices: [...say.voices],
				},
			},
		};
	}

	async function synthesizeLocalTts(req: SynthesizeLocalTtsRequest): Promise<SynthesizeLocalTtsResult> {
		const text = (req.text ?? "").trim();
		if (!text) throw new Error("TTS text must not be empty");
		if (text.length > 1500) throw new Error("TTS text exceeds 1500 character limit");

		const requestedEngine = req.engine ?? "edge-neural";
		const voice = typeof req.voice === "string" ? req.voice.trim() : "auto";
		const rate =
			typeof req.rate === "number" && Number.isFinite(req.rate)
				? Math.max(0.7, Math.min(1.6, req.rate))
				: 1.04;

		if (requestedEngine === "macos-say") {
			const audio = await synthesizeWithMacOsSay(text, voice, rate);
			return { audio, contentType: "audio/wav", engine: "macos-say" };
		}

		if (requestedEngine === "edge-neural") {
			const uv = await resolveUvBinary();
			if (uv) {
				try {
					const audio = await synthesizeWithEdgeNeural(text, voice, rate);
					return { audio, contentType: "audio/mpeg", engine: "edge-neural" };
				} catch (err) {
					const reason = err instanceof Error ? err.message : "edge-offline-fallback";
					if (areKokoroModelsReady()) {
						try {
							const audio = await synthesizeWithKokoro(text, "auto", rate);
							return { audio, contentType: "audio/wav", engine: "kokoro", fallbackReason: reason };
						} catch {
							/* fall through to macOS say */
						}
					}
					if (process.platform === "darwin") {
						const audio = await synthesizeWithMacOsSay(text, "auto", rate);
						return { audio, contentType: "audio/wav", engine: "macos-say", fallbackReason: reason };
					}
					throw err;
				}
			}
			if (process.platform === "darwin") {
				const audio = await synthesizeWithMacOsSay(text, "auto", rate);
				return { audio, contentType: "audio/wav", engine: "macos-say", fallbackReason: "uv-not-installed" };
			}
			throw new Error("No server TTS engine available on this platform");
		}

		const uv = await resolveUvBinary();
		if (uv && areKokoroModelsReady()) {
			try {
				const audio = await synthesizeWithKokoro(text, voice, rate);
				return { audio, contentType: "audio/wav", engine: "kokoro" };
			} catch (err) {
				if (process.platform === "darwin") {
					const audio = await synthesizeWithMacOsSay(text, "auto", rate);
					return {
						audio,
						contentType: "audio/wav",
						engine: "macos-say",
						fallbackReason: err instanceof Error ? err.message : "kokoro-worker-error",
					};
				}
				throw err;
			}
		}

		if (uv && !areKokoroModelsReady()) {
			if (setup.status === "idle") {
				void startKokoroModelSetup();
			}
			if (process.platform === "darwin") {
				const audio = await synthesizeWithMacOsSay(text, "auto", rate);
				return { audio, contentType: "audio/wav", engine: "macos-say", fallbackReason: "kokoro-downloading" };
			}
			throw new Error("Kokoro models are downloading; please retry shortly or use browser voice");
		}

		if (process.platform === "darwin") {
			const audio = await synthesizeWithMacOsSay(text, "auto", rate);
			return { audio, contentType: "audio/wav", engine: "macos-say", fallbackReason: "uv-not-installed" };
		}

		throw new Error("No local server TTS engine available on this platform");
	}

	return {
		areKokoroModelsReady,
		startKokoroModelSetup,
		getLocalTtsStatus,
		synthesizeLocalTts,
		dispose,
	};
}
