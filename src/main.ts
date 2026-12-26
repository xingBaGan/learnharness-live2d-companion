import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PluginFrontendContext, PluginSurfaceTarget } from "learnharness-plugin-api";
import { setPluginAssetUrls } from "./ui/assets-context";
import { createLocalTtsController, useTtsVersion, type LocalTtsController } from "./ui/use-local-tts";
import { registerLive2dBridge } from "./ui/bridge";
import { createCompanionStore, useCompanionVersion, type CompanionStore } from "./ui/companion-store";
import { CompanionPanel } from "./ui/companion-panel";
import { CompanionFocusStage } from "./ui/companion-focus-stage";
import { CompanionSettingsView } from "./ui/companion-settings";

function CompanionBoundPanel({
	store,
	tts,
}: {
	store: CompanionStore;
	tts: LocalTtsController;
}) {
	useCompanionVersion(store);
	useTtsVersion(tts);
	return createElement(CompanionPanel, {
		open: store.prefs.open,
		dockMode: store.prefs.dockMode,
		engine: store.prefs.engine,
		muted: store.prefs.muted,
		cubismUrl: store.prefs.cubismUrl,
		glassesOn: store.prefs.glassesOn,
		focusOpen: false, // Focus stage is mounted via host ctx.ui.openSurface
		stats: store.stats,
		expression: store.expression,
		speaking: store.speaking,
		hasReactionOverride: store.hasReactionOverride,
		roamPaused: store.prefs.roamPaused,
		roamSizeIdx: store.prefs.roamSizeIdx,
		speechPulse: store.speechPulse,
		bubble: store.bubble,
		effect: store.effect,
		effectTick: store.effectTick,
		tts,
		onClose: () => store.setOpen(false),
		onToggleDockMode: () => store.toggleDockMode(),
		onToggleRoamPaused: () => store.toggleRoamPaused(),
		onCycleRoamSize: () => store.cycleRoamSize(),
		onSetEngine: (e) => store.setEngine(e),
		onToggleMuted: () => store.toggleMuted(),
		onToggleGlasses: () => store.toggleGlasses(),
		onOpenFocus: () => store.openFocus(),
		onCloseFocus: () => store.closeFocus(),
		onSetCubismUrl: (u) => store.setCubismUrl(u),
		onDismissBubble: () => store.dismissBubble(),
		onTap: () => store.handleTap(),
		onTapZone: (z) => store.handleTapZone(z),
		onHeadPatComplete: () => store.handleHeadPatComplete(),
		onPreviewExpression: (expr) => store.triggerPreviewExpression(expr),
	});
}

function CompanionBoundFocus({
	store,
	tts,
	onClose,
}: {
	store: CompanionStore;
	tts: LocalTtsController;
	onClose: () => void;
}) {
	useCompanionVersion(store);
	useTtsVersion(tts);
	return createElement(CompanionFocusStage, {
		engine: store.prefs.engine,
		muted: store.prefs.muted,
		cubismUrl: store.prefs.cubismUrl,
		glassesOn: store.prefs.glassesOn,
		stats: store.stats,
		expression: store.expression,
		speaking: store.speaking,
		speechPulse: store.speechPulse,
		bubble: store.bubble,
		effect: store.effect,
		effectTick: store.effectTick,
		tts,
		onClose,
		onSetEngine: (e) => store.setEngine(e),
		onToggleMuted: () => store.toggleMuted(),
		onToggleGlasses: () => store.toggleGlasses(),
		onSetCubismUrl: (u) => store.setCubismUrl(u),
		onDismissBubble: () => store.dismissBubble(),
		onTapZone: (z) => store.handleTapZone(z),
		onHeadPatComplete: () => store.handleHeadPatComplete(),
		onPreviewExpression: (expr) => store.triggerPreviewExpression(expr),
	});
}

const SPARKLES_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/></svg>';

function mountReact(container: HTMLElement, node: ReturnType<typeof createElement>): () => void {
	const root: Root = createRoot(container);
	root.render(node);
	return () => {
		try {
			root.unmount();
		} catch {
			/* ignore */
		}
	};
}

export function activate(ctx: PluginFrontendContext): void {
	setPluginAssetUrls({
		teacherBase: new URL("./assets/teacher/", import.meta.url).href,
		cubismRuntimeUrl: new URL("./assets/cubism-runtime.js", import.meta.url).href,
	});

	const tts = createLocalTtsController((op, input) => ctx.call(op, input));
	const store = createCompanionStore(tts, (chatId) => ctx.call("session.read", { chatId }));
	const unregBridge = registerLive2dBridge({
		tts,
		onReact: (expression) => {
			store.triggerPreviewExpression(expression);
		},
	});

	ctx.cleanup(() => {
		unregBridge();
		store.dispose();
		tts.dispose();
	});

	// 1. Register native Right Side Panel for "panel" dock mode
	const sidePanel = ctx.registerSidePanel({
		id: "companion-panel",
		title: "伴学老师",
		mount(container, context) {
			const wrapper = container.ownerDocument.createElement("div");
			wrapper.className = "lh-live2d-companion h-full w-full";
			container.append(wrapper);
			const unmount = mountReact(wrapper, createElement(CompanionBoundPanel, { store, tts }));
			context.signal.addEventListener("abort", () => {
				unmount();
				wrapper.remove();
			}, { once: true });
			return () => {
				unmount();
				wrapper.remove();
			};
		},
	});
	ctx.cleanup(() => sidePanel.dispose());

	// 2. Register Top-Bar Toggle + Live Session Observer & Presentation Orchestrator
	const unregTopBar = ctx.registerTopBarItem({
		id: "companion-toggle",
		label: "伴学老师",
		sessions: ["teaching", "practice"],
		width: 112,
		mount(container, mountCtx) {
			const doc = container.ownerDocument;
			const btn = doc.createElement("button");
			btn.type = "button";
			btn.dataset.testid = "companion-topbar-toggle";
			btn.style.cssText =
				"display:inline-flex;align-items:center;justify-content:center;gap:6px;height:28px;padding:0 10px;border-radius:9999px;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;border:1px solid;transition:background-color 150ms,color 150ms,border-color 150ms;";
			btn.innerHTML = `${SPARKLES_SVG}<span>伴学老师</span>`;
			const syncButtonStyle = () => {
				const open = store.prefs.open;
				btn.title = open ? "收起伴学老师" : "打开伴学老师";
				btn.style.borderColor = open ? "color-mix(in oklab, var(--primary) 50%, transparent)" : "var(--border)";
				btn.style.backgroundColor = open ? "color-mix(in oklab, var(--primary) 12%, transparent)" : "transparent";
				btn.style.color = open ? "var(--primary)" : "var(--muted-foreground)";
			};
			syncButtonStyle();
			btn.addEventListener("click", (e) => {
				e.currentTarget && (e.currentTarget as HTMLButtonElement).blur();
				store.toggleOpen();
			});
			container.style.cssText = "display:flex;align-items:center;justify-content:center;height:100%;";
			container.append(btn);

			// Live session snapshot polling (only while streaming turn is active)
			let pollTimer: number | null = null;
			let activeSessionId: string | null = null;
			const stopPoll = () => {
				if (pollTimer !== null) {
					window.clearInterval(pollTimer);
					pollTimer = null;
				}
			};
			const pullContext = () => {
				if (mountCtx.signal.aborted) return;
				const topCtx = mountCtx.readContext();
				if (topCtx && topCtx.surface === "session") {
					activeSessionId = topCtx.sessionId;
					store.ingestSession({
						sessionId: topCtx.sessionId,
						surfaceTarget: topCtx.surfaceTarget,
						messages: topCtx.view.transcript,
						status: topCtx.view.status,
						busy: topCtx.view.busy,
					});
					if (topCtx.view.status === "streaming" || topCtx.view.status === "submitted") {
						if (pollTimer === null) {
							pollTimer = window.setInterval(pullContext, 120);
						}
					} else {
						stopPoll();
					}
				}
			};
			pullContext();

			const unsubEvents = ctx.onAppEvent((event) => {
				if (mountCtx.signal.aborted) return;
				if (event.type === "turn-started") {
					if (!activeSessionId || event.chatId === activeSessionId) {
						pullContext();
						if (pollTimer === null) {
							pollTimer = window.setInterval(pullContext, 120);
						}
					}
				} else if (event.type === "turn-settled" || event.type === "record-changed") {
					if (!activeSessionId || event.chatId === activeSessionId) {
						stopPoll();
						pullContext();
					}
				}
			});

			// Manage active presentation (roam/floating portal vs native side panel vs focus surface)
			let overlayHost: HTMLDivElement | null = null;
			let overlayUnmount: (() => void) | null = null;
			let focusHandle: { dispose(): void } | null = null;
			let panelOpening: { dispose(): void } | null = null;
			let lastMode: string = "";

			const disposeOverlay = () => {
				if (overlayUnmount) {
					overlayUnmount();
					overlayUnmount = null;
				}
				if (overlayHost) {
					overlayHost.remove();
					overlayHost = null;
				}
			};
			const disposeFocus = () => {
				if (focusHandle) {
					focusHandle.dispose();
					focusHandle = null;
				}
			};
			const closePanelIfOwned = () => {
				if (panelOpening) {
					panelOpening.dispose();
					panelOpening = null;
				}
			};

			const syncPresentation = () => {
				syncButtonStyle();
				if (mountCtx.signal.aborted) return;
				const { open, dockMode } = store.prefs;
				const focus = store.focusOpen;
				const target: PluginSurfaceTarget = mountCtx.surfaceTarget;

				if (!open) {
					disposeOverlay();
					disposeFocus();
					closePanelIfOwned();
					lastMode = "closed";
					return;
				}

				if (focus) {
					disposeOverlay();
					if (!focusHandle) {
						focusHandle = ctx.ui.openSurface(
							target,
							{
								title: "伴学老师 · 专注舞台",
								background: "dimmed",
								onClose: () => {
									focusHandle = null;
									if (store.focusOpen) store.closeFocus();
								},
								content(surfaceEl, surfaceSignal) {
									const wrap = surfaceEl.ownerDocument.createElement("div");
									wrap.className = "lh-live2d-companion h-full w-full";
									surfaceEl.append(wrap);
									const unmount = mountReact(
										wrap,
										createElement(CompanionBoundFocus, {
											store,
											tts,
											onClose: () => store.closeFocus(),
										}),
									);
									surfaceSignal.addEventListener("abort", () => {
										unmount();
										wrap.remove();
									}, { once: true });
									return () => {
										unmount();
										wrap.remove();
									};
								},
							},
							{ signal: mountCtx.signal },
						);
					}
					lastMode = "focus";
					return;
				}

				disposeFocus();

				if (dockMode === "panel") {
					disposeOverlay();
					if (lastMode !== "panel") {
						try {
							panelOpening = sidePanel.open(target);
						} catch {
							/* ignore expired target */
						}
					}
					lastMode = "panel";
					return;
				}

				closePanelIfOwned();
				// "roam" or "floating": mount non-blocking portal on document.body for this session
				const wantClass =
					dockMode === "roam"
						? "lh-live2d-companion lh-live2d-roam-layer"
						: "lh-live2d-companion lh-live2d-floating-layer";
				if (!overlayHost) {
					overlayHost = doc.createElement("div");
					overlayHost.className = wantClass;
					doc.body.append(overlayHost);
					overlayUnmount = mountReact(overlayHost, createElement(CompanionBoundPanel, { store, tts }));
				} else if (overlayHost.className !== wantClass) {
					overlayHost.className = wantClass;
				}
				lastMode = dockMode;
			};

			const unsubStore = store.subscribe(syncPresentation);
			syncPresentation();

			return () => {
				stopPoll();
				unsubEvents();
				unsubStore();
				disposeOverlay();
				disposeFocus();
				closePanelIfOwned();
				btn.remove();
				if (activeSessionId) store.clearSession(activeSessionId);
			};
		},
	});
	ctx.cleanup(unregTopBar);

	// 3. Native Transcript Entry Action (Read / Stop Reading per tutor message)
	let lastPlayingId: string | null = null;
	const transcriptAction = ctx.registerTranscriptEntryAction({
		id: "read-aloud",
		button(entry) {
			if (entry.kind !== "message" || entry.author !== "tutor" || entry.streaming) return null;
			const isPlaying = tts.isSpeakingAudio && tts.activeMessageId === entry.id;
			return isPlaying
				? { label: "停止朗读", icon: "square" }
				: { label: "朗读", icon: "volume-2" };
		},
		run({ entry, text }) {
			if (tts.isSpeakingAudio && tts.activeMessageId === entry.id) {
				tts.stopAll();
				return;
			}
			if (text && text.trim()) {
				tts.speakText(text, { messageId: entry.id, interrupt: true, force: true });
			}
		},
	});
	const unsubTtsRefresh = tts.subscribe(() => {
		const playingId = tts.isSpeakingAudio ? tts.activeMessageId : null;
		if (playingId !== lastPlayingId) {
			lastPlayingId = playingId;
			transcriptAction.refresh();
		}
	});
	ctx.cleanup(() => {
		unsubTtsRefresh();
		transcriptAction.dispose();
	});

	// 4. Selection Action (Read selected passage aloud)
	const unregSelection = ctx.registerSelectionAction({
		id: "read-selection",
		name: "朗读选中",
		run(selection) {
			if (selection.text.trim()) {
				tts.speakText(selection.text, { interrupt: true, force: true });
			}
		},
	});
	ctx.cleanup(unregSelection);

	// 5. Passive Submission Observer (never mutates submission; triggers quiz reaction & stops TTS)
	const unregInterceptor = ctx.registerSubmissionInterceptor({
		id: "companion-quiz-observer",
		priority: 100,
		intercept(_input, context) {
			context.onAccepted(() => {
				tts.stopAll();
				tts.resetStream();
				if (context.type === "answer") {
					store.markPendingQuiz(context.sessionId, context.question.occurrence.toolCallId);
				}
			});
		},
	});
	ctx.cleanup(unregInterceptor);

	// 6. Keyboard Shortcut to Toggle Companion
	const unregAction = ctx.registerAction({
		id: "toggle-companion",
		name: "切换伴学老师",
		shortcut: {
			scope: { sessions: ["teaching", "practice"] },
			defaultBinding: "alt+c",
		},
		run() {
			store.toggleOpen();
		},
	});
	ctx.cleanup(unregAction);

	// 7. Dedicated Settings Page
	const unregSettings = ctx.registerSettings((container, signal) => {
		const wrapper = container.ownerDocument.createElement("div");
		container.append(wrapper);
		const unmount = mountReact(wrapper, createElement(CompanionSettingsView, { store, tts }));
		signal.addEventListener("abort", () => {
			unmount();
			wrapper.remove();
		}, { once: true });
		return () => {
			unmount();
			wrapper.remove();
		};
	});
	ctx.cleanup(unregSettings);
}
