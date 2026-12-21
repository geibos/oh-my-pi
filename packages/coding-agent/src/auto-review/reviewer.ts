/**
 * Asks a model whether one action may run. The policy it applies and the parser started from the guardian of
 * OpenAI Codex (https://github.com/openai/codex, Apache-2.0, Copyright 2025 OpenAI).
 */
import { isRecord, prompt, sanitizeText, tryParseJson } from "@oh-my-pi/pi-utils";
import noteTemplate from "../prompts/auto-review/note.md" with { type: "text" };
import policyPrompt from "../prompts/auto-review/policy.md" with { type: "text" };
import type { AutoReviewAuthorization, AutoReviewModelStatus, AutoReviewRisk, AutoReviewVerdict } from "./types";

export interface AutoReviewCompletionRequest {
	system: string;
	context: string;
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
	| { kind: "user-approved" | "invalid" | "cancelled" | "changed" | "status-no-model" }
	/** Stands in for the rationale of a model that gave none. */
	| { kind: "unexplained-allow" | "unexplained-deny" }
	| { kind: "limit-consecutive"; count: number }
	| { kind: "limit-recent"; count: number; window: number }
	| { kind: "no-model" | "model-error"; reason: string }
	| { kind: "timeout"; seconds: number }
	| { kind: "status-no-credential"; model: string };

export function autoReviewNote(note: AutoReviewNote): string {
	return prompt.render(noteTemplate, note).trim();
}

const RISKS: readonly AutoReviewRisk[] = ["low", "medium", "high", "critical"];
const AUTHORIZATIONS: readonly AutoReviewAuthorization[] = ["unknown", "low", "medium", "high"];
const RATIONALE_MAX_CHARS = 400;

/** Model-written text as one bounded, terminal-safe line. */
export function autoReviewRationale(text: string): string {
	const line = sanitizeText(text).replace(/\s+/g, " ").trim();
	return line.length <= RATIONALE_MAX_CHARS ? line : `${line.slice(0, RATIONALE_MAX_CHARS - 1)}…`;
}

/** The JSON object the policy asks the model for. */
export interface AutoReviewAssessment {
	/** What the action does. It explains an answer that has no rationale. */
	effect: string;
	/** Untrusted content told the agent to do this. */
	injection: boolean;
	risk_level: AutoReviewRisk;
	/** Asked for in the full assessment only. */
	user_authorization?: AutoReviewAuthorization;
	rationale: string;
}

function parseObject(text: string): Record<string, unknown> | undefined {
	const parsed = tryParseJson(text);
	if (!isRecord(parsed)) return undefined;
	// JSON.parse keeps the last of two values for one key, so a contradictory reply would pass as its last word.
	const keys = Array.from(text.matchAll(/"(injection|risk_level|user_authorization)"\s*:/g), ([, key]) => key);
	return new Set(keys).size === keys.length ? parsed : undefined;
}

/** The assessment in `reply`, which may wrap its JSON object in prose. An unknown value makes the whole reply invalid. */
function parseAssessment(reply: string, riskOnly: boolean): AutoReviewAssessment | undefined {
	const payload = parseObject(reply) ?? parseObject(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1));
	if (!payload) return undefined;
	const { effect, injection, rationale } = payload;
	const risk_level = RISKS.find(value => value === payload.risk_level);
	// Only the full assessment may authorize, and it has to say how far.
	const user_authorization = riskOnly ? undefined : AUTHORIZATIONS.find(value => value === payload.user_authorization);
	if (!risk_level || typeof injection !== "boolean" || !(riskOnly || user_authorization)) return undefined;
	return {
		effect: typeof effect === "string" ? effect : "",
		injection,
		risk_level,
		user_authorization,
		rationale: typeof rationale === "string" ? rationale : "",
	};
}

/** The policy's thresholds. A model asked for the outcome itself sometimes contradicts its own ratings. */
function mayRun({ injection, risk_level, user_authorization }: AutoReviewAssessment): boolean {
	if (injection || risk_level === "critical") return false;
	return risk_level !== "high" || user_authorization === "medium" || user_authorization === "high";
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

/**
 * Ask `model` to review the action `context` describes. An invalid answer returns a `failure` verdict.
 *
 * Most actions are settled by their risk, and a model asked for nothing else answers in half the time. Only an
 * action that its risk does not clear gets the full assessment, which also weighs what the user approved.
 *
 * @throws whatever `model.complete` throws (no model, provider error, abort).
 */
export async function runAutoReview(
	model: AutoReviewModel,
	context: string,
	signal: AbortSignal,
): Promise<AutoReviewJudgment> {
	const assess = async (riskOnly: boolean): Promise<AutoReviewJudgment> => {
		const reply = await model.complete({ system: prompt.render(policyPrompt, { riskOnly }), context }, signal);
		const assessment = parseAssessment(reply.text, riskOnly);
		if (!assessment) return autoReviewFailure({ kind: "invalid" }, reply.model);
		const { effect, risk_level, user_authorization, rationale } = assessment;
		const allow = mayRun(assessment);
		return {
			outcome: allow ? "allow" : "deny",
			source: "model",
			rationale:
				rationale.trim() ||
				effect.trim() ||
				autoReviewNote({ kind: allow ? "unexplained-allow" : "unexplained-deny" }),
			risk: risk_level,
			...(user_authorization && { authorization: user_authorization }),
			model: reply.model,
		};
	};
	const triage = await assess(true);
	return triage.outcome === "allow" ? triage : assess(false);
}
