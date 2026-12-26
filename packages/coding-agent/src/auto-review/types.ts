export type AutoReviewRisk = "low" | "medium" | "high" | "critical";
export type AutoReviewAuthorization = "unknown" | "low" | "medium" | "high";
export type AutoReviewOutcome = "allow" | "deny" | "ask";

/**
 * How a verdict was reached. With `timeout` and `failure` the reviewer could not judge and the call failed
 * closed; `breaker` is a denial limit.
 */
export type AutoReviewVerdictSource = "model" | "cache" | "breaker" | "timeout" | "failure";

export interface AutoReviewVerdict {
	readonly outcome: AutoReviewOutcome;
	readonly source: AutoReviewVerdictSource;
	readonly rationale: string;
	readonly risk?: AutoReviewRisk;
	readonly authorization?: AutoReviewAuthorization;
	readonly model?: string;
	readonly durationMs: number;
}

export interface AutoReviewDenial {
	readonly id: string;
	readonly toolCallId: string;
	readonly toolName: string;
	/** One-line, sanitized summary of the blocked action for lists; named secrets redacted. */
	readonly summary: string;
	/** Why the reviewer blocked it; named secrets redacted. */
	readonly rationale: string;
	readonly at: number;
}

/** `customType` of the note that tells the agent the user approved a call auto review blocked. */
export const AUTO_REVIEW_APPROVAL_MESSAGE_TYPE = "auto-review-approval";

/** `details` of an {@link AUTO_REVIEW_APPROVAL_MESSAGE_TYPE} message: the denied call the user approved. */
export interface AutoReviewApprovalDetails {
	summary: string;
	toolName: string;
	toolCallId: string;
}

export interface AutoReviewStats {
	readonly reviews: number;
	readonly allowed: number;
	readonly denied: number;
	readonly escalated: number;
	readonly failures: number;
	readonly meanLatencyMs: number;
}

export type AutoReviewModelStatus =
	| {
			readonly kind: "ok";
			readonly model: string;
			readonly contextWindow?: number;
			readonly chain?: readonly string[];
			readonly switches?: number;
			readonly lastFallback?: string;
	  }
	| { readonly kind: "unavailable"; readonly reason: string };

/** Session-scoped auto review state the UI reads. Owned by the session; never process-global. */
export interface AutoReviewStateView {
	readonly pendingReviews: number;
	readonly stats: AutoReviewStats;
	readonly recentDenials: readonly AutoReviewDenial[];
	/** The reviewer model while the approval mode is `auto-review`; `undefined` in every other mode. */
	readonly modelStatus: AutoReviewModelStatus | undefined;
	/** The model a review would run on now, whatever the approval mode; reads only. */
	reviewerStatus(): AutoReviewModelStatus;
	/** Allows one identical retry unless a user message, form submission or write has superseded the denial. */
	approveDenial(id: string): boolean;
	/** Returns an unsubscribe function. Fires on every change to the fields above. */
	subscribe(listener: () => void): () => void;
}

/**
 * Session event emitted around every auto review (AgentSession event stream, forwarded like other session
 * events to the interactive event controller, RPC and ACP). `end` carries the verdict; a review that ends in
 * `ask` is followed by the ordinary human approval dock.
 */
export type AutoReviewEvent =
	| {
			readonly type: "auto_review";
			readonly phase: "start";
			readonly toolCallId: string;
			readonly toolName: string;
	  }
	| {
			readonly type: "auto_review";
			readonly phase: "end";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly verdict: AutoReviewVerdict;
	  };
