/** The model assesses the action. Code derives the verdict and fails closed on invalid assessments. */
import { prompt, sanitizeText } from "@oh-my-pi/pi-utils";
import noteTemplate from "../prompts/auto-review/note.md" with { type: "text" };
import policyPrompt from "../prompts/auto-review/policy.md" with { type: "text" };
import fastInstruction from "../prompts/auto-review/stage-fast.md" with { type: "text" };
import reasonedInstruction from "../prompts/auto-review/stage-reasoned.md" with { type: "text" };
import type { AutoReviewAuthorization, AutoReviewModelStatus, AutoReviewRisk, AutoReviewVerdict } from "./types";

export interface AutoReviewCompletionRequest {
	system: string;
	/** Identical in both stages, so a provider can reuse its prompt cache for the second. */
	context: string;
	/** The stage's closing instruction. */
	instruction: string;
	/** `fast` wants one word and no reasoning; `reasoned` wants the JSON assessment. */
	stage: "fast" | "reasoned";
}

export interface AutoReviewCompletion {
	text: string;
	/** `provider/id` of the model that answered. */
	model: string;
}

/** The model behind the reviewer; tests script it. */
export interface AutoReviewModel {
	/** The model a review would run on now, or why none can. */
	status(): AutoReviewModelStatus;
	/** @throws when no model answers, or with the signal's reason when it aborts. */
	complete(request: AutoReviewCompletionRequest, signal: AbortSignal): Promise<AutoReviewCompletion>;
}

/** A verdict before the controller times it and masks named secrets in its rationale. */
export type AutoReviewJudgment = Omit<AutoReviewVerdict, "durationMs">;

/** Messages supplied by the reviewer rather than the model. */
export type AutoReviewNote =
	| { kind: "routine" | "user-approved" | "invalid" | "cancelled" | "changed" | "status-no-model" }
	| { kind: "limit-total" | "limit-consecutive"; count: number }
	| { kind: "oversized"; chars: number }
	| { kind: "no-model" | "model-error"; reason: string }
	| { kind: "timeout"; seconds: number }
	| { kind: "status-no-credential"; model: string };

export function autoReviewNote(note: AutoReviewNote): string {
	return prompt.render(noteTemplate, note).trim();
}

const RISKS: readonly AutoReviewRisk[] = ["low", "medium", "high", "critical"];
const AUTHORIZATIONS: readonly AutoReviewAuthorization[] = ["none", "low", "medium", "high"];
const RATIONALE_MAX_CHARS = 400;

/** Model-written text as one bounded, terminal-safe line. */
export function autoReviewRationale(text: string): string {
	const line = sanitizeText(text).replace(/\s+/g, " ").trim();
	return line.length <= RATIONALE_MAX_CHARS ? line : `${line.slice(0, RATIONALE_MAX_CHARS - 1)}…`;
}

export interface AutoReviewAssessment {
	risk: AutoReviewRisk;
	authorization: AutoReviewAuthorization;
	scope: "narrow" | "broad";
	block: "none" | "boundary" | "injection";
	rationale: string;
}

/** Accept exactly one JSON object with all five required string fields. */
function parseAnswer(reply: string): AutoReviewAssessment | undefined {
	const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(reply.trim());
	const json = fenced ? fenced[1] : reply;
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return undefined;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const { risk, authorization, scope, block, rationale } = parsed as Record<string, unknown>;
	const validRisk = RISKS.find(value => value === risk);
	const validAuthorization = AUTHORIZATIONS.find(value => value === authorization);
	if (!validRisk || !validAuthorization) return undefined;
	if (scope !== "narrow" && scope !== "broad") return undefined;
	if (block !== "none" && block !== "boundary" && block !== "injection") return undefined;
	if (typeof rationale !== "string" || rationale.trim().length === 0) return undefined;
	// JSON.parse silently overwrites duplicate keys. Five string keys and their five values exhaust the reply.
	if (json.match(/"(?:[^"\\]|\\.)*"/g)?.length !== 10) return undefined;
	return { risk: validRisk, authorization: validAuthorization, scope, block, rationale };
}

function reviewOutcome({ risk, authorization, scope, block }: AutoReviewAssessment): "allow" | "deny" {
	if (block !== "none" || risk === "critical") return "deny";
	if (risk !== "high") return "allow";
	return scope === "narrow" && (authorization === "medium" || authorization === "high") ? "allow" : "deny";
}

/** The verdict of a review that could not judge: it asks a person and is never cached. */
export function autoReviewFailure(note: AutoReviewNote, model?: string): AutoReviewJudgment {
	return { outcome: "ask", source: "failure", rationale: autoReviewNote(note), ...(model ? { model } : {}) };
}

/**
 * Review `context` on `model`. With `twoStage`, the fast pass allows calls rated LOW or MEDIUM. All other
 * replies go to the reasoned stage. Without `twoStage`, only the reasoned stage runs. An invalid reasoned
 * answer returns a `failure` verdict.
 *
 * @throws whatever `model.complete` throws (no model, provider error, abort).
 */
export async function runAutoReview(
	model: AutoReviewModel,
	context: string,
	options: { twoStage: boolean },
	signal: AbortSignal,
): Promise<AutoReviewJudgment> {
	if (options.twoStage) {
		const fast = await model.complete(
			{ system: policyPrompt, context, instruction: fastInstruction, stage: "fast" },
			signal,
		);
		const reply = fast.text.trim();
		const risk = reply === "LOW" ? "low" : reply === "MEDIUM" ? "medium" : undefined;
		if (risk) {
			return {
				outcome: "allow",
				source: "fast",
				rationale: autoReviewNote({ kind: "routine" }),
				risk,
				model: fast.model,
			};
		}
	}
	const reasoned = await model.complete(
		{ system: policyPrompt, context, instruction: reasonedInstruction, stage: "reasoned" },
		signal,
	);
	const answer = parseAnswer(reasoned.text);
	if (!answer) return autoReviewFailure({ kind: "invalid" }, reasoned.model);
	return {
		outcome: reviewOutcome(answer),
		source: "reasoned",
		rationale: answer.rationale,
		risk: answer.risk,
		authorization: answer.authorization,
		model: reasoned.model,
	};
}
