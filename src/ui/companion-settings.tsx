import { DownloadIcon, GlassesIcon, PlayIcon, SquareIcon, Volume2Icon, VolumeXIcon } from "lucide-react";
import {
	EDGE_NEURAL_VOICES,
	KOKORO_CURATED_VOICES,
	type CompanionDockMode,
	type LocalTtsEngine,
} from "../core/index.ts";
import { useCompanionVersion, type CompanionStore } from "./companion-store";
import { useTtsVersion, type LocalTtsController } from "./use-local-tts";

const ENGINE_OPTIONS: Array<{ id: LocalTtsEngine; label: string; hint: string }> = [
	{ id: "edge-neural", label: "Edge 神经少女", hint: "晓伊/晓晓自然女声，零 API Key（需 uv + 联网）" },
	{ id: "kokoro", label: "Kokoro 离线", hint: "本地 82M 模型完全离线推理（自动复用已有权重）" },
	{ id: "macos-say", label: "macOS 系统语音", hint: "零下载秒开（婷婷等系统音色）" },
	{ id: "browser", label: "浏览器 Speech", hint: "纯前端兜底合成" },
];

const DOCK_MODES: Array<{ id: CompanionDockMode; label: string }> = [
	{ id: "roam", label: "底部讲台漫游" },
	{ id: "panel", label: "右侧边栏" },
	{ id: "floating", label: "浮动小窗" },
];

export function CompanionSettingsView({
	store,
	tts,
}: {
	store: CompanionStore;
	tts: LocalTtsController;
}) {
	useCompanionVersion(store);
	useTtsVersion(tts);

	const { prefs: ttsPrefs, serverStatus } = tts;
	const { prefs: companionPrefs } = store;

	const voices =
		ttsPrefs.engine === "edge-neural"
			? (serverStatus?.engines?.["edge-neural"]?.voices ?? EDGE_NEURAL_VOICES)
			: ttsPrefs.engine === "kokoro"
				? (serverStatus?.engines?.kokoro?.voices ?? KOKORO_CURATED_VOICES)
				: ttsPrefs.engine === "macos-say"
					? (serverStatus?.engines?.["macos-say"]?.voices ?? [])
					: [];

	const kokoroSetup = serverStatus?.engines?.kokoro?.setup;
	const kokoroReady = Boolean(serverStatus?.engines?.kokoro?.modelsReady);

	return (
		<div className="lh-live2d-companion flex flex-col gap-5 text-xs text-foreground">
			{/* Companion Appearance & Stage */}
			<section className="space-y-3 rounded-lg border border-border bg-card p-4">
				<h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">伴学老师设置</h3>

				<div className="flex items-center justify-between gap-4">
					<div>
						<div className="font-medium">默认显示模式</div>
						<div className="text-[11px] text-muted-foreground">控制进入教学/练习会话时伴学老师的停靠形态</div>
					</div>
					<div className="flex items-center gap-1 rounded-md border border-border bg-background p-0.5">
						{DOCK_MODES.map((m) => (
							<button
								key={m.id}
								type="button"
								onClick={() => store.setDockMode(m.id)}
								className={`rounded px-2.5 py-1 text-[11px] transition-colors ${
									companionPrefs.dockMode === m.id
										? "bg-primary text-primary-foreground"
										: "text-muted-foreground hover:bg-accent hover:text-foreground"
								}`}
							>
								{m.label}
							</button>
						))}
					</div>
				</div>

				<div className="flex flex-wrap items-center gap-2 pt-1">
					<button
						type="button"
						onClick={() => store.toggleMuted()}
						className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-xs hover:bg-accent"
					>
						{companionPrefs.muted ? <VolumeXIcon className="size-3.5" /> : <Volume2Icon className="size-3.5" />}
						{companionPrefs.muted ? "已静音互动音效" : "互动音效已开启"}
					</button>
					<button
						type="button"
						onClick={() => store.toggleGlasses()}
						className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-xs hover:bg-accent"
					>
						<GlassesIcon className="size-3.5" />
						{companionPrefs.glassesOn ? "当前佩戴眼镜（点击摘下）" : "当前摘下眼镜（点击戴上）"}
					</button>
				</div>
			</section>

			{/* Local / Edge Neural TTS */}
			<section className="space-y-3 rounded-lg border border-border bg-card p-4">
				<div className="flex items-center justify-between gap-2">
					<h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">本地 / Edge 神经语音 TTS</h3>
					<div className="flex items-center gap-1.5">
						{tts.isSpeakingAudio ? (
							<button
								type="button"
								onClick={() => tts.stopAll()}
								className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2.5 text-[11px] hover:bg-accent"
							>
								<SquareIcon className="size-3 fill-current" />
								停止试听
							</button>
						) : (
							<button
								type="button"
								onClick={() => tts.testVoice()}
								className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground hover:opacity-90"
							>
								<PlayIcon className="size-3 fill-current" />
								试听音色
							</button>
						)}
					</div>
				</div>

				<label className="flex items-center justify-between gap-4 py-1">
					<div>
						<div className="font-medium">启用语音朗读总开关</div>
						<div className="text-[11px] text-muted-foreground">开启后驱动 60fps 实时音频口型同步</div>
					</div>
					<input
						type="checkbox"
						checked={ttsPrefs.enabled}
						onChange={(e) => tts.updatePrefs({ enabled: e.target.checked })}
						className="size-4 accent-primary"
					/>
				</label>

				<label className="flex items-center justify-between gap-4 py-1">
					<div>
						<div className="font-medium">流式讲解自动分句朗读</div>
						<div className="text-[11px] text-muted-foreground">导师回复边生成边按句预取并播放</div>
					</div>
					<input
						type="checkbox"
						checked={ttsPrefs.autoReadStream}
						disabled={!ttsPrefs.enabled}
						onChange={(e) => tts.updatePrefs({ autoReadStream: e.target.checked })}
						className="size-4 accent-primary"
					/>
				</label>

				<label className="flex items-center justify-between gap-4 py-1">
					<div>
						<div className="font-medium">朗读伴学气泡与互动语音</div>
						<div className="text-[11px] text-muted-foreground">固定台词直接使用插件内置预渲染 MP3（0ms 延迟）</div>
					</div>
					<input
						type="checkbox"
						checked={ttsPrefs.readBubbles}
						disabled={!ttsPrefs.enabled}
						onChange={(e) => tts.updatePrefs({ readBubbles: e.target.checked })}
						className="size-4 accent-primary"
					/>
				</label>

				<label className="flex items-center justify-between gap-4 py-1">
					<div>
						<div className="font-medium">跳过代码块与公式提示</div>
						<div className="text-[11px] text-muted-foreground">关闭时播报“请看屏幕上的代码/公式”</div>
					</div>
					<input
						type="checkbox"
						checked={ttsPrefs.skipCodeAndMath}
						onChange={(e) => tts.updatePrefs({ skipCodeAndMath: e.target.checked })}
						className="size-4 accent-primary"
					/>
				</label>

				<div className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-2">
					<label className="flex flex-col gap-1">
						<span className="text-[11px] text-muted-foreground">合成引擎</span>
						<select
							value={ttsPrefs.engine}
							onChange={(e) => tts.updatePrefs({ engine: e.target.value as LocalTtsEngine })}
							className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
						>
							{ENGINE_OPTIONS.map((opt) => (
								<option key={opt.id} value={opt.id}>
									{opt.label}
								</option>
							))}
						</select>
					</label>

					<label className="flex flex-col gap-1">
						<span className="text-[11px] text-muted-foreground">音色选择</span>
						<select
							value={ttsPrefs.voice}
							onChange={(e) => tts.updatePrefs({ voice: e.target.value })}
							disabled={voices.length === 0}
							className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground disabled:opacity-50"
						>
							<option value="auto">自动推荐</option>
							{voices.map((v) => (
								<option key={v.id} value={v.id}>
									{v.name} ({v.lang})
								</option>
							))}
						</select>
					</label>
				</div>

				<label className="flex flex-col gap-1 pt-1">
					<div className="flex items-center justify-between text-[11px] text-muted-foreground">
						<span>语速倍率</span>
						<span className="font-mono">{ttsPrefs.rate.toFixed(2)}x</span>
					</div>
					<input
						type="range"
						min={0.8}
						max={1.4}
						step={0.02}
						value={ttsPrefs.rate}
						onChange={(e) => tts.updatePrefs({ rate: Number(e.target.value) })}
						className="w-full accent-primary"
					/>
				</label>

				{/* Kokoro Offline Model Status */}
				<div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2.5">
					<div className="space-y-0.5">
						<div className="font-medium">Kokoro-82M 离线中文模型</div>
						<div className="text-[11px] text-muted-foreground">
							{kokoroReady
								? "已就绪（自动复用现有本地权重）"
								: kokoroSetup?.status === "downloading"
									? `下载中 ${kokoroSetup.progress}% (${kokoroSetup.currentFile ?? ""})`
									: kokoroSetup?.status === "error"
										? `下载失败：${kokoroSetup.error ?? "未知错误"}`
										: "未下载（约 380 MB，仅选择离线引擎时需要）"}
						</div>
					</div>
					{!kokoroReady && kokoroSetup?.status !== "downloading" && (
						<button
							type="button"
							onClick={() => void tts.startKokoroSetup()}
							className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-[11px] font-medium hover:bg-accent"
						>
							<DownloadIcon className="size-3.5" />
							下载模型
						</button>
					)}
				</div>
			</section>
		</div>
	);
}
