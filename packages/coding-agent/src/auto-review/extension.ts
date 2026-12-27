import type { ExtensionApprovalReviewer, ExtensionReviewResult } from "../extensibility/extensions/types";
import { type AutoReviewJudgment, type AutoReviewModel, autoReviewFailure } from "./reviewer";

/** Validate the runtime boundary even for JavaScript extensions. Never accept cache or grant provenance. */
function judgment(result: ExtensionReviewResult, answered: string | undefined): AutoReviewJudgment {
	const { outcome, source, rationale } = result;
	if (typeof rationale !== "string" || !rationale.trim()) return autoReviewFailure({ kind: "invalid" });
	if (source === "failure" || source === "timeout") {
		if (outcome === "ask") return { outcome, source, rationale };
		return autoReviewFailure({ kind: "invalid" });
	}
	if (source !== "model" || !answered || result.model !== answered) return autoReviewFailure({ kind: "invalid" });
	const { risk, authorization } = result;
	if (
		!["low", "medium", "high", "critical"].includes(risk) ||
		(authorization !== undefined && !["unknown", "low", "medium", "high"].includes(authorization)) ||
		!["allow", "ask", "deny"].includes(outcome) ||
		(outcome === "allow" &&
			(risk === "critical" || (risk === "high" && authorization !== "medium" && authorization !== "high")))
	)
		return autoReviewFailure({ kind: "invalid" });
	return { outcome, source, rationale, risk, model: answered, ...(authorization && { authorization }) };
}

/** The transport is scoped to one masked context and at most two successful assessments. */
export async function runExtensionReview(
	reviewer: ExtensionApprovalReviewer,
	model: AutoReviewModel,
	routes: readonly string[],
	context: string,
	signal: AbortSignal,
	expiresAt: number,
	current: () => boolean,
): Promise<AutoReviewJudgment> {
	const lifetime = new AbortController();
	const active = AbortSignal.any([signal, lifetime.signal]);
	let index = 0;
	let pending: AbortSignal | undefined;
	let answers = 0;
	let answered: string | undefined;
	let lastAttempt: AbortSignal | undefined;
	const check = () => {
		active.throwIfAborted();
		if (!current() || performance.now() >= expiresAt) throw new Error("Review expired");
	};
	try {
		check();
		const result = await reviewer({
			context,
			routes: Object.freeze([...routes]),
			signal: active,
			expiresAt,
			async complete(route, system, attempt) {
				check();
				// A response can arrive after its time slice but before the timer callback runs.
				if (answered && lastAttempt?.aborted) {
					index++;
					answers--;
					answered = undefined;
				}
				if (
					pending ||
					answers >= 2 ||
					!route ||
					route !== routes[index] ||
					typeof system !== "string" ||
					!model.completeRoute
				) {
					throw new Error("Invalid review attempt");
				}
				const combined = AbortSignal.any([active, attempt]);
				combined.throwIfAborted();
				pending = combined;
				const failed = () => {
					// A timed-out attempt may not unwind before the extension starts its fallback.
					if (pending !== combined) return;
					pending = undefined;
					index++;
					answered = undefined;
				};
				combined.addEventListener("abort", failed, { once: true });
				try {
					const reply = await model.completeRoute(
						route,
						{ context, system },
						combined,
						index > 0 && answered !== route,
					);
					check();
					combined.throwIfAborted();
					pending = undefined;
					answers++;
					answered = route;
					lastAttempt = attempt;
					return reply.text;
				} catch (error) {
					failed();
					throw error;
				} finally {
					combined.removeEventListener("abort", failed);
				}
			},
		});
		check();
		return judgment(result, pending || lastAttempt?.aborted ? undefined : answered);
	} finally {
		lifetime.abort();
	}
}
