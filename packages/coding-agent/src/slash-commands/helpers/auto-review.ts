import { formatDuration } from "@oh-my-pi/pi-utils";
import { autoReviewOperator } from "../../auto-review/settings";
import type { AutoReviewDenial } from "../../auto-review/types";
import { sanitizeDisplayLine } from "../../extensibility/inventory/display-text";
import type { AgentSession } from "../../session/agent-session";
import type { ApprovalMode } from "../../tools/approval";
import { cfgToolsApprovalMode } from "../../tools/settings";
import { toggleTarget } from "./spec-handlers";

/** The session surface auto review commands read and drive. */
export type AutoReviewSession = Pick<
	AgentSession,
	"approvalMode" | "approvalModePinned" | "setApprovalMode" | "autoReview" | "settings"
>;

/** The order `app.approvalMode.cycle` steps through: most asking first. */
export const APPROVAL_MODE_CYCLE: readonly ApprovalMode[] = [
	"always-ask",
	"always-ask-cached",
	"write",
	"auto-review",
	"yolo",
];

export const APPROVAL_MODE_NOTES: Readonly<Record<ApprovalMode, string>> = {
	"always-ask": "asks before every write and exec call",
	"always-ask-cached": "asks before file reads, writes and exec calls, and can remember answers",
	write: "asks before exec calls",
	"auto-review": "a reviewer checks tool calls and returns refusals to the agent",
	yolo: "auto-approves all tools unless a policy blocks or asks",
};

/** One line naming `mode` and what it asks for. */
export function describeApprovalMode(mode: ApprovalMode): string {
	return `Approval mode: ${mode} (${APPROVAL_MODE_NOTES[mode]})`;
}

/** What a session started with `--yolo` (`--auto-approve`) answers to every request for another mode. */
const PINNED_YOLO =
	"Approval mode is pinned to yolo: this session was started with --yolo (--auto-approve), which approves every call.";

/** The mode auto replaced in each session, however auto was reached here: what turning it off returns to. */
const modeBeforeAutoReview = new WeakMap<AutoReviewSession, ApprovalMode>();

/** Move the session to `mode`, remembering the mode auto replaces. */
function switchApprovalMode(session: AutoReviewSession, mode: ApprovalMode): void {
	if (mode !== "auto-review") modeBeforeAutoReview.delete(session);
	else if (session.approvalMode !== "auto-review") modeBeforeAutoReview.set(session, session.approvalMode);
	session.setApprovalMode(mode);
}

/** The mode the user's configuration sets beneath this session's runtime override (`--approval-mode`, `/auto-review`). */
function configuredApprovalMode(session: AutoReviewSession): ApprovalMode {
	const configured = session.settings.operatorUnderlyingValue(cfgToolsApprovalMode);
	return APPROVAL_MODE_CYCLE.find(mode => mode === configured) ?? cfgToolsApprovalMode.default;
}

/** Step the session to the next approval mode of {@link APPROVAL_MODE_CYCLE}; returns the line saying where it is now. */
export function cycleApprovalMode(session: AutoReviewSession): string {
	if (session.approvalModePinned) return PINNED_YOLO;
	const at = APPROVAL_MODE_CYCLE.indexOf(session.approvalMode);
	const next = APPROVAL_MODE_CYCLE[(at + 1) % APPROVAL_MODE_CYCLE.length]!;
	switchApprovalMode(session, next);
	return describeApprovalMode(next);
}

/**
 * Turn auto review on or off for the session and return the mode it is in afterwards. Off returns to
 * the mode auto replaced; a session that started in auto review returns to its configured mode, or
 * `always-ask` when that is auto too.
 */
function setAutoReview(session: AutoReviewSession, enable: boolean): ApprovalMode {
	const current = session.approvalMode;
	if (enable === (current === "auto-review")) return current;
	if (enable) {
		switchApprovalMode(session, "auto-review");
		return session.approvalMode;
	}
	const previous = modeBeforeAutoReview.get(session) ?? configuredApprovalMode(session);
	switchApprovalMode(session, previous === "auto-review" ? "always-ask" : previous);
	return session.approvalMode;
}

/** The reviewer model line: its name, or why none can run. */
function reviewerLine(
	session: AutoReviewSession,
	status = session.autoReview.modelStatus ?? session.autoReview.reviewerStatus(),
): string {
	if (status.kind === "ok") return `Reviewer: ${sanitizeDisplayLine(status.model)}`;
	return `Reviewer: unavailable (${sanitizeDisplayLine(status.reason)}); risky calls ask you instead`;
}

/** `/permissions [mode]`: report or switch the session's approval mode. */
export function permissionsReply(args: string, session: AutoReviewSession, tui: boolean): string | undefined {
	const arg = args.trim().toLowerCase();
	const mode = APPROVAL_MODE_CYCLE.find(mode => mode === arg);
	if (arg && mode === undefined) return undefined;
	if (session.approvalModePinned) return PINNED_YOLO;
	if (mode !== undefined) switchApprovalMode(session, mode);
	const current = describeApprovalMode(session.approvalMode);
	if (!tui && mode === "auto-review" && session.autoReview.modelStatus?.kind === "unavailable")
		return `${current}\n${reviewerLine(session)}`;
	return current;
}

/** `/auto-review status`: the mode, the reviewer model and this session's review counts. */
export function autoReviewStatusText(session: AutoReviewSession): string {
	const on = session.approvalMode === "auto-review";
	const { stats } = session.autoReview;
	const status = session.autoReview.reviewerStatus();
	const lines = [
		on ? "Auto review: on" : `Auto review: off (approval mode ${session.approvalMode})`,
		reviewerLine(session, status),
	];
	const extension = autoReviewOperator.extension.get(session.settings);
	if (extension) lines.push(`Review policy: ${sanitizeDisplayLine(extension)}`);
	if (status.kind === "ok" && status.chain) {
		lines.push(`Chain: ${status.chain.map(name => sanitizeDisplayLine(name)).join(" → ")}`);
		const last = status.lastFallback ? ` · last: ${sanitizeDisplayLine(status.lastFallback)}` : "";
		lines.push(`Fallback switches: ${status.switches ?? 0}${last}`);
	}
	lines.push(
		`Reviews: ${stats.reviews} · allowed ${stats.allowed} · denied ${stats.denied} · escalated ${stats.escalated} · failed ${stats.failures}`,
	);
	if (stats.reviews > 0) lines.push(`Mean review time: ${formatDuration(Math.round(stats.meanLatencyMs))}`);
	return lines.join("\n");
}

/** A denial as a list row: the blocked action, and why it was blocked. */
export function autoReviewDenialRow(denial: AutoReviewDenial): { label: string; description: string } {
	return { label: sanitizeDisplayLine(denial.summary), description: sanitizeDisplayLine(denial.rationale) };
}

/** The session's recent denials, newest first. */
export function recentAutoReviewDenials(session: AutoReviewSession): AutoReviewDenial[] {
	return session.autoReview.recentDenials.toSorted((a, b) => b.at - a.at);
}

/** A recent denial as a picker row. */
export interface AutoReviewDenialChoice {
	/**
	 * The row's number and the blocked action. The number keeps two rows of one action apart; `#3`
	 * rather than `3.` so that no digit key picks a row.
	 */
	readonly label: string;
	readonly description: string;
	/** The denial this row allows ({@link AutoReviewDenial.id}). */
	readonly id: string;
}

/** The session's recent denials as numbered picker rows, newest first; each row names its own denial. */
export function autoReviewDenialChoices(session: AutoReviewSession): AutoReviewDenialChoice[] {
	return recentAutoReviewDenials(session).map((denial, index) => {
		const row = autoReviewDenialRow(denial);
		return { label: `#${index + 1} ${row.label}`, description: row.description, id: denial.id };
	});
}

/** `/auto-review denials` where nothing can be picked: the recent denials as a list. */
export function autoReviewDenialsText(session: AutoReviewSession): string {
	const denials = recentAutoReviewDenials(session);
	if (denials.length === 0) return "Auto review has not blocked anything recently.";
	const rows = denials.map(autoReviewDenialRow).flatMap(row => [`  ${row.label}`, `    ${row.description}`]);
	return ["Recently blocked by auto review:", ...rows].join("\n");
}

/** `/auto-review [on|off|status|denials]`: the reply, or `undefined` for arguments it rejects. */
export function autoReviewReply(args: string, session: AutoReviewSession, tui: boolean): string | undefined {
	const arg = args.trim().toLowerCase();
	if (arg === "status") return autoReviewStatusText(session);
	if (arg === "denials") return autoReviewDenialsText(session);
	const enable = toggleTarget(arg, session.approvalMode === "auto-review");
	if (enable === undefined) return undefined;
	if (session.approvalModePinned) return PINNED_YOLO;
	const mode = setAutoReview(session, enable);
	if (mode !== "auto-review") return `Auto review off. ${describeApprovalMode(mode)}`;
	const status = session.autoReview.modelStatus;
	// The TUI warns about a missing reviewer itself, whichever way auto review was turned on.
	if (!tui && status?.kind === "unavailable")
		return `Auto review on, but no reviewer model is available (${sanitizeDisplayLine(status.reason)}): risky calls ask you instead.`;
	return "Auto review on. The reviewer asks you only if a review fails or it reaches a denial limit.";
}
