/**
 * The chat model behind the auto reviewer: the `autoReview` model role, which follows the `judge` role
 * and its fallback chain when unset.
 */
import { type AssistantMessage, completeSimple, retryTransientCompletion } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { type Model, modelKind } from "@oh-my-pi/pi-catalog/types";
import { untilAborted } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelString,
	formatModelStringWithRouting,
	type RoleChainCandidate,
	resolveModelRoleValue,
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
import { cfgRetryFallbackChains } from "../session/settings";
import { cfgAutoReviewAppendDefaultModel } from "./settings";
import type { AutoReviewModelStatus } from "./types";

export interface AutoReviewModelDeps {
	settings: Settings;
	registry: ModelRegistry;
	/** The session's active model determines which provider `models.offline` permits. */
	sessionModel(): Model | undefined;
	sessionId(): string | undefined;
	/** Where review completions are billed. */
	usageLedger(): Partial<ModelUsageLedger> | undefined;
	metadataResolver?(provider: string): Record<string, unknown> | undefined;
}

/** Room for the model's thinking and its JSON verdict. */
const REVIEW_MAX_TOKENS = 2_048;

/**
 * The reviewer's candidates in attempt order. Roles are read from the operator's layers only: a project
 * config, which the agent can write, must not pick the model that reviews the agent.
 */
function reviewerCandidates(deps: AutoReviewModelDeps): RoleChainCandidate[] {
	const authority = deps.settings.grantAuthority();
	const pool = roleCandidatePool("autoReview", authority, deps.registry);
	const candidates = resolveRoleChain("autoReview", authority, pool);
	const chain = cfgRetryFallbackChains.get(authority).autoReview;
	if (chain?.length !== 0 && cfgAutoReviewAppendDefaultModel.get(authority)) {
		const { model, thinkingLevel } = resolveModelRoleValue("@default", pool, { settings: authority });
		if (model && modelKind(model) === "chat") {
			const route = formatModelStringWithRouting(model);
			if (!candidates.some(candidate => formatModelStringWithRouting(candidate.model) === route)) {
				candidates.push({ model, thinkingLevel, explicit: true });
			}
		}
	}
	return allowedJudgeCandidates(candidates, authority, deps.sessionModel());
}

function reviewEffort(candidate: RoleChainCandidate): Effort | undefined {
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
	let owner = deps.sessionId();
	let switches = 0;
	let lastFallback: string | undefined;
	const followSession = () => {
		const current = deps.sessionId();
		if (owner === current) return;
		owner = current;
		switches = 0;
		lastFallback = undefined;
	};
	const completeOn = async (
		candidate: RoleChainCandidate,
		request: AutoReviewCompletionRequest,
		signal: AbortSignal,
	): Promise<AutoReviewCompletion> => {
		const { model } = candidate;
		if (
			[model.compat, model.compatConfig].some(
				value => value && "extraBody" in value && value.extraBody && Object.keys(value.extraBody).length > 0,
			)
		) {
			throw new Error("Reviewer request overrides are not supported");
		}
		const sessionId = deps.sessionId();
		// The prompt carries the user's messages and instruction files: bill it, but keep it out of the journal.
		const journal = journalCompletion(deps.usageLedger(), {
			purpose: "autoReview",
			role: "autoReview",
			usageOnly: true,
		});
		const response = await retryTransientCompletion(
			() =>
				completeSimple(
					model,
					{
						systemPrompt: [request.system],
						messages: [{ role: "user", content: request.context, timestamp: Date.now() }],
					},
					{
						apiKey: deps.registry.resolver(model, sessionId),
						sessionId,
						metadata: deps.metadataResolver?.(model.provider),
						signal,
						maxTokens: REVIEW_MAX_TOKENS,
						reasoning: reviewEffort(candidate),
						// Reviews keep no provider state, so a websocket would be opened for each one and never reused.
						preferWebsockets: false,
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
		if (
			response.stopReason !== "stop" ||
			response.provider !== model.provider ||
			response.model !== model.id ||
			response.content.some(part => part.type === "toolCall")
		)
			throw new Error("Reviewer response was incomplete or came from an unexpected model");
		return { text: replyText(response), model: formatModelString(model) };
	};

	return {
		status(): AutoReviewModelStatus {
			const candidates = reviewerCandidates(deps);
			// A stored credential is enough here; `complete` resolves and refreshes the real key.
			followSession();
			const usable = candidates.filter(candidate => deps.registry.hasConfiguredAuth(candidate.model));
			if (usable.length) {
				const chain = usable.map(({ model }) => formatModelStringWithRouting(model));
				let contextWindow: number | undefined;
				for (const { model } of usable) {
					if (model.contextWindow && (!contextWindow || model.contextWindow < contextWindow)) {
						contextWindow = model.contextWindow;
					}
				}
				return {
					kind: "ok",
					model: chain[0]!,
					chain,
					switches,
					lastFallback,
					...(contextWindow && { contextWindow }),
				};
			}
			const reason = candidates[0]
				? autoReviewNote({ kind: "status-no-credential", model: formatModelString(candidates[0].model) })
				: autoReviewNote({ kind: "status-no-model" });
			return { kind: "unavailable", reason };
		},
		async complete(request, signal, budget) {
			followSession();
			const session = owner;
			let failure: unknown;
			const candidates = reviewerCandidates(deps).filter(
				({ model }) =>
					!budget.failedRoutes?.has(formatModelStringWithRouting(model)) && deps.registry.hasConfiguredAuth(model),
			);
			for (const [index, candidate] of candidates.entries()) {
				signal.throwIfAborted();
				if (session !== deps.sessionId()) throw new AIError.AbortError("review session changed");
				if (index > 0) {
					switches++;
					lastFallback = formatModelStringWithRouting(candidate.model);
				}
				const remaining = candidates.length - index;
				const share = Math.max(1, Math.floor((budget.expiresAt - performance.now()) / remaining));
				const attempt =
					remaining === 1 || !Number.isFinite(share)
						? signal
						: AbortSignal.any([signal, AbortSignal.timeout(share)]);
				try {
					return await untilAborted(attempt, async () => {
						const key = await deps.registry.getApiKey(candidate.model, deps.sessionId(), { signal: attempt });
						attempt.throwIfAborted();
						if (!key) throw new Error(`no credential for ${formatModelString(candidate.model)}`);
						return completeOn(candidate, request, attempt);
					});
				} catch (error) {
					signal.throwIfAborted();
					(budget.failedRoutes ??= new Set()).add(formatModelStringWithRouting(candidate.model));
					failure = error;
				}
			}
			signal.throwIfAborted();
			throw failure ?? new Error("no reviewer model is available");
		},
	};
}
