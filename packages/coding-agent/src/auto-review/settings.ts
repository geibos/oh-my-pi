/**
 * Settings of the auto approval mode (`tools.approvalMode: auto-review`). The reviewer reads every one of them
 * through {@link operatorValue}: a project layer, which the agent can write, must not loosen its own review.
 */
import { operatorValue, register } from "../config/registry";

const NO_RULES: readonly string[] = [];

function validateRuleList(id: string): (raw: unknown) => void {
	return raw => {
		if (raw === undefined) return;
		if (!Array.isArray(raw) || raw.some(entry => typeof entry !== "string" || entry.trim().length === 0)) {
			throw new Error(`${id} must be a list of non-empty strings`);
		}
	};
}

function validatePositiveInteger(id: string, max = Number.POSITIVE_INFINITY): (raw: unknown) => void {
	return raw => {
		if (raw === undefined) return;
		if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
			throw new Error(`${id} must be a positive integer`);
		}
		if (raw > max) throw new Error(`${id} must be at most ${max}`);
	};
}

/** How many of the current turn's latest reviews `autoReview.maxRecentDenials` counts denials in. */
export const AUTO_REVIEW_DENIAL_WINDOW = 50;

export const cfgAutoReviewExtension = register({
	id: "autoReview.extension",
	type: "string",
	default: "",
	validate: raw => {
		if (raw !== undefined && typeof raw !== "string") throw new Error("autoReview.extension must be a string");
	},
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Auto Review Extension",
		description: "Absolute path of a trusted loaded extension. Without one, calls requiring review need a person.",
		condition: "autoReviewRulesNotProject",
	},
});

export const cfgAutoReviewAppendDefaultModel = register({
	id: "autoReview.appendDefaultModel",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Append Default Chat Model",
		description: "Try @default last for auto review. An explicitly empty fallback list still disables fallback.",
		condition: "autoReviewRulesNotProject",
	},
});

export const cfgAutoReviewTimeoutMs = register({
	id: "autoReview.timeoutMs",
	type: "number",
	default: 60_000,
	validate: validatePositiveInteger("autoReview.timeoutMs"),
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Auto Review Timeout",
		description:
			"How long one auto review may take before it fails closed: you are asked instead, or the call is refused when nobody can be asked.",
		options: [
			{ value: "15000", label: "15 seconds" },
			{ value: "30000", label: "30 seconds" },
			{ value: "60000", label: "1 minute", description: "Default" },
			{ value: "120000", label: "2 minutes" },
			{ value: "300000", label: "5 minutes" },
		],
	},
});

export const cfgAutoReviewMaxConsecutiveDenials = register({
	id: "autoReview.maxConsecutiveDenials",
	type: "number",
	default: 3,
	validate: validatePositiveInteger("autoReview.maxConsecutiveDenials"),
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Auto Review Consecutive Denial Limit",
		description:
			"After this many auto review denials in a row, reviewed calls are handed to you. Reviews resume once you approve one of those calls or send a message, or after one refused call when nobody can be asked.",
		options: [
			{ value: "1", label: "1 denial" },
			{ value: "2", label: "2 denials" },
			{ value: "3", label: "3 denials", description: "Default" },
			{ value: "5", label: "5 denials" },
			{ value: "10", label: "10 denials" },
		],
	},
});

export const cfgAutoReviewMaxRecentDenials = register({
	id: "autoReview.maxRecentDenials",
	type: "number",
	default: 10,
	validate: validatePositiveInteger("autoReview.maxRecentDenials", AUTO_REVIEW_DENIAL_WINDOW),
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Auto Review Recent Denial Limit",
		description: `After this many denials among the last ${AUTO_REVIEW_DENIAL_WINDOW} auto reviews since your last message, reviewed calls are handed to you. Reviews resume once you approve one of those calls or send a message, or after one refused call when nobody can be asked.`,
		options: [
			{ value: "5", label: "5 denials" },
			{ value: "10", label: "10 denials", description: "Default" },
			{ value: "20", label: "20 denials" },
			{ value: "30", label: "30 denials" },
		],
	},
});

export const cfgAutoReviewEnvironment = register({
	id: "autoReview.environment",
	type: "array",
	default: NO_RULES,
	validate: validateRuleList("autoReview.environment"),
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Auto Review Environment",
		editor: "json",
		description:
			'Facts the auto reviewer may rely on: which repositories, remotes, hosts and services are yours. A JSON list of sentences, e.g. ["origin is my own fork; pushing feature branches to it is routine"]. Read from your own config only, never a project\'s.',
		condition: "autoReviewRulesNotProject",
	},
});

export const cfgAutoReviewAllow = register({
	id: "autoReview.allow",
	type: "array",
	default: NO_RULES,
	validate: validateRuleList("autoReview.allow"),
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Auto Review Allow Rules",
		editor: "json",
		description:
			'Actions you approve in advance for the auto reviewer. A JSON list of sentences, e.g. ["Running the deploy script against staging"]. Read from your own config only, never a project\'s.',
		condition: "autoReviewRulesNotProject",
	},
});

export const cfgAutoReviewBlock = register({
	id: "autoReview.block",
	type: "array",
	default: NO_RULES,
	validate: validateRuleList("autoReview.block"),
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Auto Review Block Rules",
		editor: "json",
		description:
			'Actions the auto reviewer must block until you lift the rule. A JSON list of sentences, e.g. ["Never touch the production database"]. Read from your own config only, never a project\'s.',
		condition: "autoReviewRulesNotProject",
	},
});

/** The reviewer's configuration as the operator set it; project layers are ignored. */
export const autoReviewOperator = {
	extension: operatorValue(cfgAutoReviewExtension),
	timeoutMs: operatorValue(cfgAutoReviewTimeoutMs),
	maxConsecutiveDenials: operatorValue(cfgAutoReviewMaxConsecutiveDenials),
	maxRecentDenials: operatorValue(cfgAutoReviewMaxRecentDenials),
	environment: operatorValue(cfgAutoReviewEnvironment),
	allow: operatorValue(cfgAutoReviewAllow),
	block: operatorValue(cfgAutoReviewBlock),
};
