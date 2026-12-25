/** Minimal structural types shared across companion core, UI, and tests
 *  (mirrors LearnHarness public `PluginSessionViewContext["transcript"]` and
 *  `QuestionAnswerData` without importing private host modules). */
import type { PluginSessionViewContext } from "learnharness-plugin-api";

export type LhViewMessage = PluginSessionViewContext["transcript"][number];

export interface CompanionQuestionAnswer {
	kind?: string;
	correct?: boolean;
	dontKnow?: boolean;
	confidence?: number;
	dismissed?: boolean;
}
