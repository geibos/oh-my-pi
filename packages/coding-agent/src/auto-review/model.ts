/**
 * The chat model behind the auto reviewer: the `autoReview` model role, which follows the `judge` role
 * and its fallback chain when unset, then the session's own model.
 */
import { type AssistantMessage, completeSimple, retryTransientCompletion } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { JUDGMENT_CHAT_MAX_TOKENS } from "@oh-my-pi/pi-ai/judgment/chat";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { type Model, modelKind } from "@oh-my-pi/pi-catalog/types";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelString,
	formatModelStringWithRouting,
	type RoleChainCandidate,
	resolveRoleChain,
} from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { allowedJudgeCandidates } from "../judgment";
import { journalCompletion, type ModelUsageLedger } from "../session/model-usage-journal";
import {
	type AutoReviewCompletion,
	type AutoReviewCompletionRequest,
	type AutoReviewModel,
	autoReviewNote,
} from "./reviewer";
import type { AutoReviewModelStatus } from "./types";

export interface AutoReviewModelDeps {
	settings: Settings;
	registry: ModelRegistry;
	/** The session's active model: the last candidate, and the provider `models.offline` restricts to. */
	sessionModel(): Model | undefined;
	sessionId(): string | undefined;
	/** Where review completions are billed. */
	usageLedger(): Partial<ModelUsageLedger> | undefined;
	metadataResolver?(provider: string): Record<string, unknown> | undefined;
}

/** Room for the reasoned stage's thinking and its JSON verdict. */
const REASONED_MAX_TOKENS = 16_000;

/**
 * The reviewer's candidates in attempt order. Roles are read from the operator's layers only: a project
 * config, which the agent can write, must not pick the model that reviews the agent.
 */
function reviewerCandidates(deps: AutoReviewModelDeps): RoleChainCandidate[] {
	const authority = deps.settings.grantAuthority();
	const pool = roleCandidatePool("autoReview", authority, deps.registry);
	const candidates: RoleChainCandidate[] = [];
	const routes = new Set<string>();
	const add = (candidate: RoleChainCandidate): void => {
		const route = formatModelStringWithRouting(candidate.model);
		if (routes.has(route)) return;
		routes.add(route);
		candidates.push(candidate);
	};
	for (const candidate of resolveRoleChain("autoReview", authority, pool)) add(candidate);
	const sessionModel = deps.sessionModel();
	if (sessionModel && modelKind(sessionModel) === "chat") add({ model: sessionModel, explicit: false });
	return allowedJudgeCandidates(candidates, authority, sessionModel);
}

function reasonedEffort(candidate: RoleChainCandidate): Effort | undefined {
	const configured = THINKING_EFFORTS.find(effort => effort === candidate.thinkingLevel);
	return clampThinkingLevelForModel(candidate.model, configured ?? Effort.Low);
}

function replyText(message: AssistantMessage): string {
	let text = "";
	for (const block of message.content) {
		if (block.type === "text") text += block.text;
	}
	return text.trim();
}

/** The reviewer model a session's auto review consults. */
export function createAutoReviewModel(deps: AutoReviewModelDeps): AutoReviewModel {
	const completeOn = async (
		candidate: RoleChainCandidate,
		request: AutoReviewCompletionRequest,
		signal: AbortSignal,
	): Promise<AutoReviewCompletion> => {
		const { model } = candidate;
		const sessionId = deps.sessionId();
		const fast = request.stage === "fast";
		// The prompt carries the user's messages and instruction files: bill it, but keep it out of the journal.
		const journal = journalCompletion(deps.usageLedger(), {
			purpose: `autoReview:${request.stage}`,
			role: "autoReview",
			usageOnly: true,
		});
		const response = await retryTransientCompletion(
			() =>
				completeSimple(
					model,
					{
						systemPrompt: [request.system],
						// The context block is the same in both stages, so the second reuses the first's prompt cache.
						messages: [
							{
								role: "user",
								content: [
									{ type: "text", text: request.context },
									{ type: "text", text: request.instruction },
								],
								timestamp: Date.now(),
							},
						],
					},
					{
						apiKey: deps.registry.resolver(model, sessionId),
						sessionId,
						metadata: deps.metadataResolver?.(model.provider),
						signal,
						...(fast
							? { maxTokens: JUDGMENT_CHAT_MAX_TOKENS, temperature: 0, disableReasoning: true }
							: { maxTokens: REASONED_MAX_TOKENS, reasoning: reasonedEffort(candidate) }),
					},
				),
			{ signal, provider: model.provider, baseUrl: model.baseUrl, onAttempt: message => journal?.(message) },
		);
		if (response.stopReason === "aborted" || signal.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("auto review aborted");
		}
		if (response.stopReason === "error") {
			throw new AIError.ProviderResponseError(response.errorMessage ?? "unknown error", {
				provider: model.provider,
			});
		}
		return { text: replyText(response), model: formatModelString(model) };
	};

	return {
		status(): AutoReviewModelStatus {
			const candidates = reviewerCandidates(deps);
			// A stored credential is enough here; `complete` resolves and refreshes the real key.
			const usable = candidates.find(candidate => deps.registry.hasConfiguredAuth(candidate.model));
			if (usable) return { kind: "ok", model: formatModelString(usable.model) };
			const reason = candidates[0]
				? autoReviewNote({ kind: "status-no-credential", model: formatModelString(candidates[0].model) })
				: autoReviewNote({ kind: "status-no-model" });
			return { kind: "unavailable", reason };
		},
		async complete(request, signal) {
			let failure: unknown;
			for (const candidate of reviewerCandidates(deps)) {
				if (signal.aborted) break;
				if (!(await deps.registry.getApiKey(candidate.model, deps.sessionId(), { signal }))) {
					failure ??= new Error(`no credential for ${formatModelString(candidate.model)}`);
					continue;
				}
				try {
					return await completeOn(candidate, request, signal);
				} catch (error) {
					if (signal.aborted) throw error;
					failure = error;
				}
			}
			if (signal.aborted) {
				throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("auto review aborted");
			}
			throw failure ?? new Error("no reviewer model is available");
		},
	};
}
