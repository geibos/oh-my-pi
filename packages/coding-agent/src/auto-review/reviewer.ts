import { prompt, sanitizeText } from "@oh-my-pi/pi-utils";
import noteTemplate from "../prompts/auto-review/note.md" with { type: "text" };
import type { AutoReviewModelStatus, AutoReviewVerdict } from "./types";

export interface AutoReviewCompletionRequest {
	system: string;
	context: string;
}

export interface AutoReviewCompletion {
	text: string;
	/** `provider/id` of the model that answered. */
	model: string;
}

/** The host resolves and authenticates models. The selected extension owns the review policy. */
export interface AutoReviewModel {
	/** The model a review would run on now, or why none can. */
	status(): AutoReviewModelStatus;
	/** One route only. An extension handles the fallback and timing policy. */
	completeRoute(
		route: string,
		request: AutoReviewCompletionRequest,
		signal: AbortSignal,
		switched: boolean,
	): Promise<AutoReviewCompletion>;
}

/** A verdict before the controller times it and masks named secrets in its rationale. */
export type AutoReviewJudgment = Omit<AutoReviewVerdict, "durationMs">;

/** Messages supplied by the reviewer rather than the model. */
export type AutoReviewNote =
	| { kind: "user-approved" | "invalid" | "cancelled" | "changed" | "status-no-model" }
	| { kind: "limit-consecutive"; count: number }
	| { kind: "limit-recent"; count: number; window: number }
	| { kind: "no-model"; reason: string }
	| { kind: "timeout"; seconds: number }
	| { kind: "status-no-credential"; model: string };

export function autoReviewNote(note: AutoReviewNote): string {
	return prompt.render(noteTemplate, note).trim();
}

const RATIONALE_MAX_CHARS = 400;

/** Model-written text as one bounded, terminal-safe line. */
export function autoReviewRationale(text: string): string {
	const line = sanitizeText(text).replace(/\s+/g, " ").trim();
	return line.length <= RATIONALE_MAX_CHARS ? line : `${line.slice(0, RATIONALE_MAX_CHARS - 1)}…`;
}

/** The verdict of a review that could not judge: it asks a person and is never cached. */
export function autoReviewFailure(note: AutoReviewNote, model?: string): AutoReviewJudgment {
	return {
		outcome: "ask",
		source: note.kind === "timeout" ? "timeout" : "failure",
		rationale: autoReviewNote(note),
		...(model ? { model } : {}),
	};
}
