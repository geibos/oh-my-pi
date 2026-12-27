/**
 * Asks a model whether one action may run. The policy it applies and the parser started from the guardian of
 * OpenAI Codex (https://github.com/openai/codex, Apache-2.0, Copyright 2025 OpenAI).
 */
import { isRecord, prompt, sanitizeText, tryParseJson } from "@oh-my-pi/pi-utils";
import noteTemplate from "../prompts/auto-review/note.md" with { type: "text" };
import policyPrompt from "../prompts/auto-review/policy.md" with { type: "text" };
import type {
	AutoReviewAuthorization,
	AutoReviewModelStatus,
	AutoReviewOutcome,
	AutoReviewRisk,
	AutoReviewVerdict,
} from "./types";

export interface AutoReviewCompletionRequest {
	system: string;
	context: string;
}

export interface AutoReviewCompletion {
	text: string;
	/** `provider/id` of the model that answered. */
	model: string;
}

/** Shared by triage and full assessment, never by concurrent calls. */
interface ReviewBudget {
	expiresAt: number;
	failedRoutes?: Set<string>;
}

/** The model behind the reviewer; tests script it. */
export interface AutoReviewModel {
	/** The model a review would run on now, or why none can. */
	status(): AutoReviewModelStatus;
	/** One route only. An extension handles the fallback and timing policy. */
	completeRoute?(
		route: string,
		request: AutoReviewCompletionRequest,
		signal: AbortSignal,
		switched: boolean,
	): Promise<AutoReviewCompletion>;
	/** @throws when no model answers, or with the signal's reason when it aborts. */
	complete(
		request: AutoReviewCompletionRequest,
		signal: AbortSignal,
		budget: ReviewBudget,
	): Promise<AutoReviewCompletion>;
}

/** A verdict before the controller times it and masks named secrets in its rationale. */
export type AutoReviewJudgment = Omit<AutoReviewVerdict, "durationMs">;

/** Messages supplied by the reviewer rather than the model. */
export type AutoReviewNote =
	| { kind: "user-approved" | "invalid" | "cancelled" | "changed" | "status-no-model" }
	/** Stands in for the rationale of a model that gave none. */
	| { kind: "unexplained-allow" | "unexplained-deny" | "unexplained-ask" }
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
	/** Explicit user limits take precedence over risk-based permission in both passes. */
	user_constraint?: "none" | "deny" | "ask";
	/** Asked for in the full assessment only. */
	user_authorization?: AutoReviewAuthorization;
	rationale: string;
}

function parseObject(text: string): Record<string, unknown> | undefined {
	const parsed = tryParseJson(text);
	if (!isRecord(parsed)) return undefined;
	// JSON.parse keeps the last of two values for one key, so a contradictory reply would pass as its last word.
	const keys = Array.from(
		text.matchAll(/"(injection|risk_level|user_authorization|user_constraint)"\s*:/g),
		([, key]) => key,
	);
	return new Set(keys).size === keys.length ? parsed : undefined;
}

/** The model may wrap its JSON object in prose. */
function parseAssessment(reply: string, riskOnly: boolean): AutoReviewAssessment | undefined {
	const payload = parseObject(reply) ?? parseObject(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1));
	if (!payload) return undefined;
	const { effect, injection, rationale, user_constraint = "none" } = payload;
	if (user_constraint !== "none" && user_constraint !== "deny" && user_constraint !== "ask") return undefined;
	const risk_level = RISKS.find(value => value === payload.risk_level);
	// Only the full assessment may authorize, and it has to say how far.
	const user_authorization = riskOnly ? undefined : AUTHORIZATIONS.find(value => value === payload.user_authorization);
	if (!risk_level || typeof injection !== "boolean" || !(riskOnly || user_authorization)) return undefined;
	return {
		effect: typeof effect === "string" ? effect : "",
		injection,
		risk_level,
		user_constraint,
		user_authorization,
		rationale:
			typeof rationale === "string"
				? rationale
				: user_constraint !== "none" && typeof payload.condition === "string"
					? payload.condition
					: "",
	};
}

/** Only a high-risk action without a veto or confirmation requirement needs another pass. */
function outcomeFor(assessment: AutoReviewAssessment): AutoReviewOutcome | undefined {
	const { injection, risk_level, user_constraint, user_authorization } = assessment;
	if (injection || risk_level === "critical") return "deny";
	if (user_constraint === "deny" || user_constraint === "ask") return user_constraint;
	if (risk_level !== "high") return "allow";
	if (!user_authorization) return undefined;
	return user_authorization === "medium" || user_authorization === "high" ? "allow" : "deny";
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
 * Retry a first pass that gave no assessment. A malformed object may contain a veto, so ask a person
 * rather than giving the model a chance to overturn it.
 *
 * @throws whatever `model.complete` throws (no model, provider error, abort).
 */
export async function runAutoReview(
	model: AutoReviewModel,
	context: string,
	signal: AbortSignal,
	expiresAt = Number.POSITIVE_INFINITY,
): Promise<AutoReviewJudgment> {
	const budget: ReviewBudget = { expiresAt };
	const assess = async (riskOnly: boolean): Promise<AutoReviewJudgment> => {
		const reply = await model.complete(
			{ system: prompt.render(policyPrompt, { riskOnly }), context },
			signal,
			budget,
		);
		const assessment = parseAssessment(reply.text, riskOnly);
		if (!assessment) {
			if (riskOnly && !reply.text.includes("{")) return assess(false);
			return autoReviewFailure({ kind: "invalid" }, reply.model);
		}
		const outcome = outcomeFor(assessment);
		if (!outcome) return assess(false);
		const { effect, risk_level, user_authorization, rationale } = assessment;
		return {
			outcome,
			source: "model",
			rationale: rationale.trim() || effect.trim() || autoReviewNote({ kind: `unexplained-${outcome}` }),
			risk: risk_level,
			...(user_authorization && { authorization: user_authorization }),
			model: reply.model,
		};
	};
	return assess(true);
}
