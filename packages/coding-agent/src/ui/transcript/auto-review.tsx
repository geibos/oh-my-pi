/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Auto review in the transcript.
 *
 * - On a tool card: the review under way, the reviewer's allow as a compact mark, its deny as the
 *   "Blocked by auto review" card. A live card takes its state from the session's `auto_review`
 *   events and a rebuilt one from the session's approval records ({@link autoReviewVerdicts}), so
 *   both draw the same card.
 * - {@link AutoReviewApprovalNotice}: the line left where the user allowed a blocked call once.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatDuration, isRecord } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspToolProps } from "@oh-my-pi/pi-wire";
import type { AutoReviewVerdict } from "../../auto-review/types";
import { sanitizeDisplayLine } from "../../extensibility/inventory/display-text";
import type { ToolActivity, ToolView } from "../tools/contract";
import { StatusBlock } from "./messages/notices";

/** Only live events include the model's risk assessment, name and latency. */
export type AutoReviewResult = Pick<AutoReviewVerdict, "outcome" | "rationale"> & Partial<AutoReviewVerdict>;
export type AutoReview = "reviewing" | AutoReviewResult;

/** The mark a reviewed call's card carries: the review under way, or the reviewer's allow. */
export type AutoReviewMark =
	| { readonly state: "reviewing" }
	| { readonly state: "allowed"; readonly rationale: string };

/** Terminal facts of a blocked call's card (the `auto-review-blocked` look). */
export type AutoReviewBlockedTerm = {
	readonly look: "auto-review-blocked";
	readonly action: ToolActivity;
	readonly rationale: string;
	/** How the verdict was reached: risk, authorization, model, time. */
	readonly facts: readonly string[];
};

export const AUTO_REVIEW_BLOCKED_TITLE = "Blocked by auto review";

/** Whether the reviewer denied the call. */
export function isAutoReviewDeny(review: AutoReview | undefined): review is AutoReviewResult & { outcome: "deny" } {
	return typeof review === "object" && review.outcome === "deny";
}

/** The mark `review` leaves on a card; none for a deny (its own card) or an escalation (the approval prompt). */
export function autoReviewMark(review: AutoReview | undefined): AutoReviewMark | undefined {
	if (review === "reviewing") return { state: "reviewing" };
	if (review?.outcome !== "allow") return undefined;
	return { state: "allowed", rationale: sanitizeDisplayLine(review.rationale) };
}

/** A native tool badge shows the rationale as its tooltip. */
export function autoReviewBadge(mark: AutoReviewMark): NonNullable<TspToolProps["badges"]>[number] {
	if (mark.state === "reviewing") return { text: "auto: reviewing", tone: "accent" };
	return { text: "auto ✓", tone: "muted", ...(mark.rationale ? { title: mark.rationale } : {}) };
}

function verdictFacts(verdict: AutoReviewResult): string[] {
	const facts: string[] = [];
	if (verdict.risk) facts.push(`risk ${verdict.risk}`);
	if (verdict.authorization) facts.push(`authorization ${verdict.authorization}`);
	if (verdict.source === "cache") facts.push("same call denied earlier");
	if (verdict.source === "breaker") facts.push("denial limit reached");
	if (verdict.model) facts.push(sanitizeDisplayLine(verdict.model));
	if (verdict.durationMs !== undefined && verdict.durationMs > 0) facts.push(formatDuration(verdict.durationMs));
	return facts;
}

/** The card of a call the reviewer denied: what was attempted and why it was blocked. */
export function autoReviewBlockedView(action: ToolActivity, verdict: AutoReviewResult, expanded: boolean): ToolView {
	const rationale = sanitizeDisplayLine(verdict.rationale);
	const facts = verdictFacts(verdict);
	const term: AutoReviewBlockedTerm = { look: "auto-review-blocked", action, rationale, facts };
	return {
		head: {
			title: AUTO_REVIEW_BLOCKED_TITLE,
			target: action.detail ? `${action.label}: ${action.detail}` : action.label,
			targetKind: "text",
		},
		tone: "warning",
		body: [
			<text key="rationale" role="omp.autoReview.rationale" wrap="word" text={rationale} />,
			expanded && facts.length > 0 && (
				<text key="facts" role="omp.autoReview.facts" wrap="word" spans={[{ t: facts.join(" · "), s: "dim" }]} />
			),
		],
		term,
	};
}

/** The call an `auto-review-approval` message allowed, from the message's details; empty when it names none. */
export function autoReviewApprovalSummary(details: unknown): string {
	return isRecord(details) && typeof details.summary === "string" ? sanitizeDisplayLine(details.summary) : "";
}

/**
 * The user allowed a blocked call once (`/auto-review denials`): one compact line naming the call. The
 * message's content is the note the agent reads, which the transcript does not show.
 */
export function AutoReviewApprovalNotice(props: { details: unknown }): JSXNode {
	const summary = autoReviewApprovalSummary(props.details);
	const symbols = currentTheme().symbols;
	const message: TspSpan[] = [{ t: "Allowed once" }];
	if (summary) message.push({ t: " · ", s: "dim" }, { t: summary, s: "dim" });
	return (
		<StatusBlock
			rows={[
				{
					parts: [
						{ text: `${symbols.symbol("status.success")} Allowed once`, color: "success" },
						summary ? { text: `${symbols.symbol("format.dash")} ${summary}`, color: "dim" } : undefined,
					],
					native: { tone: "success", message },
				},
			]}
		/>
	);
}

/** A session entry as the approval records are read from it. */
type RecordEntry = { readonly type: string; readonly customType?: string; readonly data?: unknown };

/** `entry`'s verdict and call when it records auto review's own allow or deny (`tool_approval_resolved`). */
export function autoReviewVerdictOf(
	entry: RecordEntry,
): { readonly toolCallId: string; readonly verdict: AutoReviewResult } | undefined {
	if (entry.type !== "custom" || entry.customType !== "tool_approval_resolved" || !isRecord(entry.data))
		return undefined;
	const { toolCallId, by, approved, review } = entry.data;
	if (by !== "reviewer" || typeof toolCallId !== "string" || !isRecord(review)) return undefined;
	const { decision, reason, via } = review;
	if (decision !== "allow" && decision !== "deny") return undefined;
	if (typeof reason !== "string" || approved !== (decision === "allow")) return undefined;
	if (via !== "model" && via !== "cache" && !(via === "allow-once" && approved)) return undefined;
	return {
		toolCallId,
		verdict: { outcome: decision, rationale: reason, ...(via === "cache" ? { source: "cache" } : {}) },
	};
}

/** The reviewer's allow and deny verdicts by call id, as `entries` recorded them: what a rebuilt transcript marks its cards with. */
export function autoReviewVerdicts(entries: readonly RecordEntry[]): Map<string, AutoReviewResult> {
	const verdicts = new Map<string, AutoReviewResult>();
	for (const entry of entries) {
		const recorded = autoReviewVerdictOf(entry);
		if (recorded) verdicts.set(recorded.toolCallId, recorded.verdict);
	}
	return verdicts;
}
