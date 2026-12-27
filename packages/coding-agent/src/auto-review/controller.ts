/**
 * One session's auto review: reviews the approval prompts the mode raises and keeps the state those reviews
 * share (verdict cache, denial counters, recent denials, statistics). Everything here belongs to one
 * session and resets when its host switches to another.
 */
import { logger, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import type { ExtensionApprovalPrompt, ExtensionApprovalReviewer } from "../extensibility/extensions/types";
import { runExtensionReview } from "./extension";
import approvedTemplate from "../prompts/auto-review/approved.md" with { type: "text" };
import type { SessionEntry, SessionHeader } from "../session/session-entries";
import type { ApprovalMode } from "../tools/approval";
import type { ApprovalReview, ApprovalReviewer, ReviewableApproval } from "../tools/approval-review";
import {
	type AutoReviewAction,
	type AutoReviewContextSources,
	type AutoReviewDelegation,
	type AutoReviewInstructionFile,
	type AutoReviewInput,
	type AutoReviewMark,
	autoReviewDelegation,
	autoReviewMark,
	buildAutoReviewInput,
	readCheckpoint,
} from "./context";
import {
	type AutoReviewJudgment,
	type AutoReviewModel,
	type AutoReviewNote,
	autoReviewFailure,
	autoReviewNote,
	autoReviewRationale,
	runAutoReview,
} from "./reviewer";
import { AUTO_REVIEW_DENIAL_WINDOW, autoReviewOperator } from "./settings";
import type {
	AutoReviewApprovalDetails,
	AutoReviewDenial,
	AutoReviewModelStatus,
	AutoReviewEvent,
	AutoReviewStateView,
	AutoReviewStats,
	AutoReviewVerdict,
} from "./types";

type SessionIdentity = string | SessionHeader | null;
/** undefined uses the native policy; null means a required extension is unavailable. */
type SelectedPolicy = ExtensionApprovalReviewer | null | undefined;

interface ReviewDeadline {
	expiresAt: number;
	timeout: AbortSignal;
}

function reviewDeadline(settings: Settings): ReviewDeadline {
	const ms = autoReviewOperator.timeoutMs.get(settings);
	return { expiresAt: performance.now() + ms, timeout: AbortSignal.timeout(ms) };
}

/** What a controller reads from, and reports to, the session it belongs to. */
export interface AutoReviewHost {
	readonly settings: Settings;
	/** Header identity distinguishes a transcript reload from continuing the same session. */
	sessionId(): SessionIdentity;
	/** The session's effective approval mode. */
	approvalMode(): ApprovalMode;
	/** The session's current branch, oldest first. */
	entries(): readonly SessionEntry[];
	writes(toolName: string): boolean;
	mountedCommands?(): readonly string[];
	instructionFiles(): readonly AutoReviewInstructionFile[];
	operatorInstructions?(): string | undefined;
	/** True for a subagent, whose user-role messages come from its parent agent. */
	subagent(): boolean;
	/** What the session that spawned this subagent handed it; `undefined` in a root session. */
	delegation(): AutoReviewDelegation | undefined;
	/** Masks the session's named secrets in text that leaves it: the reviewer's prompt, a rationale, a summary. */
	redact(text: string): string;
	readonly model: AutoReviewModel;
	extensionReviewer?(path: string): ExtensionApprovalReviewer | undefined;
	emit(event: AutoReviewEvent): void;
	/** Queue `text` for the agent as the note that the user approved `denial`. */
	tellAgent(text: string, denial: AutoReviewApprovalDetails): void;
}

const RECENT_DENIALS = 20;

interface DenialRecord extends AutoReviewDenial {
	key: string;
	epoch: string;
	lastWrite: string;
}

interface CachedVerdict {
	verdict: AutoReviewVerdict;
	evidence: string;
}

interface SettledVerdict {
	input: AutoReviewInput;
	verdict: AutoReviewVerdict;
	allowOnce?: DenialRecord;
}

interface PreparedVerdict extends SettledVerdict {
	status: AutoReviewModelStatus;
}

interface ReviewResult {
	verdict: AutoReviewVerdict;
	report: ApprovalReview;
}

export class AutoReviewController implements AutoReviewStateView, ApprovalReviewer {
	readonly mode = "auto-review";
	readonly #host: AutoReviewHost;
	readonly #listeners = new Set<() => void>();
	#sessionId: SessionIdentity;
	#policy: SelectedPolicy;
	#epoch = "";
	/** Allow and deny verdicts by action key. */
	#cache = new Map<string, CachedVerdict>();
	#approved = new Map<string, DenialRecord>();
	#denials: DenialRecord[] = [];
	#consecutiveDenials = 0;
	/** Whether each of the model's latest verdicts in this user turn was a denial, oldest first. */
	#recentReviews: boolean[] = [];
	#pending = 0;
	#reviews = 0;
	#allowed = 0;
	#denied = 0;
	#escalated = 0;
	#failures = 0;
	#timed = 0;
	#latencyMs = 0;
	#modelStatus: AutoReviewModelStatus | undefined;

	constructor(host: AutoReviewHost) {
		this.#host = host;
		this.#sessionId = host.sessionId();
	}

	reviewLocalReads(): boolean {
		return this.#host.subagent()
			? this.#host.delegation()?.readCheckpoint === true
			: readCheckpoint(this.#host.entries(), this.#host.operatorInstructions?.());
	}

	get pendingReviews(): number {
		return this.#pending;
	}

	get stats(): AutoReviewStats {
		this.#followSession();
		return {
			reviews: this.#reviews,
			allowed: this.#allowed,
			denied: this.#denied,
			escalated: this.#escalated,
			failures: this.#failures,
			meanLatencyMs: this.#timed === 0 ? 0 : this.#latencyMs / this.#timed,
		};
	}

	get recentDenials(): readonly AutoReviewDenial[] {
		this.#followSession();
		return this.#denials.map(({ key: _key, epoch: _epoch, lastWrite: _lastWrite, ...denial }) => denial);
	}

	get modelStatus(): AutoReviewModelStatus | undefined {
		return this.#modelStatus;
	}

	#selectedPolicy(): SelectedPolicy {
		const path = autoReviewOperator.extension.get(this.#host.settings);
		return path ? (this.#host.extensionReviewer?.(path) ?? null) : undefined;
	}

	reviewerStatus(): AutoReviewModelStatus {
		if (this.#selectedPolicy() === null)
			return { kind: "unavailable", reason: "selected review extension is not active" };
		return this.#host.model.status();
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	approveDenial(id: string): boolean {
		this.#followSession();
		const index = this.#denials.findIndex(denial => denial.id === id);
		if (index < 0) return false;
		const [denial] = this.#denials.splice(index, 1);
		if (!this.#stands(denial, undefined, denial.toolCallId)) {
			this.#changed();
			return false;
		}
		this.#approved.set(denial.key, denial);
		this.#cache.delete(denial.key);
		this.#clearDenialCounts();
		const { summary, toolName, toolCallId } = denial;
		this.#host.tellAgent(prompt.render(approvedTemplate, { summary }), { summary, toolName, toolCallId });
		this.#changed();
		return true;
	}

	limitLifted(): void {
		this.#clearDenialCounts();
	}

	/** Whether the user has said nothing and no file was written since `mark`; no other activity unsettles a review. */
	#stands(mark: AutoReviewMark, pendingId?: string, deniedId?: string): boolean {
		const { epoch, lastWrite } = autoReviewMark(this.#sources(), pendingId, deniedId);
		return epoch === mark.epoch && lastWrite === mark.lastWrite;
	}

	#clearDenialCounts(): void {
		this.#consecutiveDenials = 0;
		this.#recentReviews = [];
	}

	/**
	 * Re-read which model a review would run on: after the approval mode, the model roles or the session's
	 * model changed, and at session start. `undefined` outside auto review, where no review runs.
	 */
	refreshModelStatus(): AutoReviewModelStatus | undefined {
		const status = this.#host.approvalMode() === "auto-review" ? this.reviewerStatus() : undefined;
		this.#modelStatus = status;
		this.#changed();
		return status;
	}

	/** Descendants follow the original root, never a replacement session or a parent's assignment. */
	delegation(): AutoReviewDelegation {
		const host = this.#host;
		if (host.subagent()) return host.delegation() ?? { entries: [] };
		const sessionId = host.sessionId();
		const snapshot = () => autoReviewDelegation(this.#sources(host.model.status()));
		let current = snapshot();
		let branch: readonly SessionEntry[] | undefined = host.entries();
		let length = branch.length;
		let instructions = host.operatorInstructions?.();
		let revision = host.settings.revision;
		const latest = (): AutoReviewDelegation => {
			if (!branch || host.sessionId() !== sessionId) {
				branch = undefined;
				return current;
			}
			const entries = host.entries();
			const standing = host.operatorInstructions?.();
			// The branch view grows in place but is replaced on a branch switch.
			if (
				entries !== branch ||
				entries.length !== length ||
				standing !== instructions ||
				revision !== host.settings.revision
			) {
				current = snapshot();
				branch = entries;
				length = entries.length;
				instructions = standing;
				revision = host.settings.revision;
			}
			return current;
		};
		return {
			get entries() {
				return latest().entries;
			},
			get epoch() {
				return latest().epoch;
			},
			get detached() {
				return !branch || host.sessionId() !== sessionId;
			},
			get readCheckpoint() {
				return this.detached || latest().readCheckpoint;
			},
		};
	}

	instructionFiles(): readonly string[] {
		return this.#host.instructionFiles().flatMap(file => [file.path, ...(file.imports ?? [])]);
	}

	async prepare(
		request: ReviewableApproval,
		prompt: ExtensionApprovalPrompt,
		signal: AbortSignal,
	): Promise<() => ApprovalReview> {
		const { toolCallId, toolName, tier, reason, call } = request;
		const { args, cwd, masked, targets = [] } = call;
		const commit = await this.#prepare(
			{ toolCallId, toolName, tier, reason, args, cwd, masked, targets, details: prompt.full },
			signal,
		);
		return () => commit().report;
	}

	/** No verdict, grant, denial or cache state from a shadow review enters the execution gate. */
	async shadow(action: AutoReviewAction, signal: AbortSignal): Promise<AutoReviewVerdict> {
		const started = performance.now();
		const status = this.#host.model.status();
		const timeout = reviewDeadline(this.#host.settings);
		const input = buildAutoReviewInput(this.#sources(status), action);
		const judgment = await this.#consult(input.context, status, timeout, this.#selectedPolicy(), signal);
		return {
			...judgment,
			rationale: autoReviewRationale(this.#host.redact(judgment.rationale)),
			durationMs: Math.round(performance.now() - started),
		};
	}

	/** A standalone review has no competing answer and can commit immediately. */
	async review(action: AutoReviewAction, signal?: AbortSignal): Promise<AutoReviewVerdict> {
		const commit = await this.#prepare(action, signal);
		return commit().verdict;
	}

	async #prepare(action: AutoReviewAction, signal?: AbortSignal): Promise<() => ReviewResult> {
		signal?.throwIfAborted();
		this.#followSession();
		const sessionId = this.#sessionId;
		const policy = this.#policy;
		const { toolCallId, toolName } = action;
		// Pending activity brackets the model call. Only the winning answer changes review state.
		this.#pending++;
		const finish = (verdict: AutoReviewVerdict) => {
			signal?.removeEventListener("abort", cancel);
			this.#pending--;
			this.#host.emit({ type: "auto_review", phase: "end", toolCallId, toolName, verdict });
			this.#changed();
		};
		const cancel = () => finish({ ...autoReviewFailure({ kind: "cancelled" }), durationMs: 0 });
		signal?.addEventListener("abort", cancel, { once: true });
		this.#host.emit({ type: "auto_review", phase: "start", toolCallId, toolName });
		this.#changed();
		let prepared: PreparedVerdict | undefined;
		try {
			if (!this.#host.delegation()?.detached) prepared = await this.#judge(action, sessionId, policy, signal);
		} catch (error) {
			signal?.throwIfAborted();
			logger.warn("auto review failed", { error: String(error) });
		}
		signal?.throwIfAborted();
		let result: ReviewResult | undefined;
		return () => {
			if (result) return result;
			signal?.throwIfAborted();
			try {
				result = this.#commit(action, sessionId, policy, prepared);
			} catch (error) {
				logger.warn("auto review commit failed", { error: String(error) });
				result = this.#failure();
			}
			finish(result.verdict);
			return result;
		};
	}

	async #judge(
		action: AutoReviewAction,
		sessionId: SessionIdentity,
		policy: SelectedPolicy,
		signal?: AbortSignal,
	): Promise<PreparedVerdict> {
		const status = this.reviewerStatus();
		const started = performance.now();
		const timeout = reviewDeadline(this.#host.settings);
		for (;;) {
			const input = buildAutoReviewInput(this.#sources(status), action);
			const settled = this.#settled(input, action);
			if (settled) return { ...settled, status };
			const judgment = await this.#consult(input.context, status, timeout, policy, signal);
			const verdict: AutoReviewVerdict = {
				...judgment,
				rationale: autoReviewRationale(this.#host.redact(judgment.rationale)),
				durationMs: Math.round(performance.now() - started),
			};
			const outdated =
				verdict.outcome === "allow" &&
				sessionId === this.#host.sessionId() &&
				this.#host.approvalMode() === this.mode &&
				!this.#host.delegation()?.detached &&
				!this.#stands(input, action.toolCallId);
			if (!outdated) return { input, verdict, status };
		}
	}

	#settled(input: AutoReviewInput, { masked, toolCallId }: AutoReviewAction): SettledVerdict | undefined {
		if (this.#sessionId !== this.#host.sessionId()) return;
		const { key, epoch, evidence } = input;
		const grant = !masked && this.#approved.get(key);
		if (grant && this.#stands(grant, toolCallId, grant.toolCallId)) {
			return {
				input,
				allowOnce: grant,
				verdict: {
					outcome: "allow",
					source: "cache",
					rationale: autoReviewNote({ kind: "user-approved" }),
					durationMs: 0,
				},
			};
		}
		const entry = !masked && epoch === this.#epoch ? this.#cache.get(key) : undefined;
		const cached: AutoReviewVerdict | undefined =
			entry?.evidence === evidence ? { ...entry.verdict, source: "cache", durationMs: 0 } : undefined;
		if (cached?.outcome === "allow") return { input, verdict: cached };
		const limit = epoch === this.#epoch ? this.#limitReached() : undefined;
		if (limit) {
			return {
				input,
				verdict: { outcome: "ask", source: "breaker", rationale: autoReviewNote(limit), durationMs: 0 },
			};
		}
		return cached && { input, verdict: cached };
	}

	#failure(): ReviewResult {
		const verdict = { ...autoReviewFailure({ kind: "invalid" }), durationMs: 0 };
		this.#reviews++;
		this.#escalated++;
		this.#failures++;
		return { verdict, report: { decision: "ask", via: "failure", reason: verdict.rationale } };
	}

	#commit(
		action: AutoReviewAction,
		sessionId: SessionIdentity,
		policy: SelectedPolicy,
		prepared: PreparedVerdict | undefined,
	): ReviewResult {
		if (
			sessionId !== this.#host.sessionId() ||
			policy !== this.#selectedPolicy() ||
			this.#host.approvalMode() !== this.mode ||
			this.#host.delegation()?.detached
		) {
			const verdict = { ...autoReviewFailure({ kind: "changed" }), durationMs: 0 };
			return { verdict, report: { decision: "ask", via: "changed", reason: verdict.rationale } };
		}
		this.#followSession();
		if (!prepared) return this.#failure();
		const { input, status, allowOnce } = prepared;
		const { key, epoch, lastWrite, evidence } = input;
		const latest = autoReviewMark(this.#sources(), action.toolCallId);
		const current = epoch === latest.epoch;
		const unchanged = current && lastWrite === latest.lastWrite;
		if (latest.epoch !== this.#epoch) {
			this.#epoch = latest.epoch;
			this.#cache.clear();
			this.#approved.clear();
			this.#clearDenialCounts();
		}
		this.#modelStatus = status;
		let { verdict } = prepared;
		const changed =
			verdict.outcome === "allow" && (!unchanged || (allowOnce && this.#approved.get(key) !== allowOnce));
		if (allowOnce && !changed) this.#approved.delete(key);
		if (changed) {
			verdict = { ...autoReviewFailure({ kind: "changed" }), durationMs: verdict.durationMs };
		} else if (unchanged && !action.masked && verdict.source === "model" && verdict.outcome !== "ask") {
			this.#cache.set(key, { verdict, evidence });
		}
		this.#record(action, input, verdict, current);
		const { outcome: decision, rationale: reason, source } = verdict;
		if (decision === "ask") {
			const via = changed
				? "changed"
				: source === "breaker"
					? "limit"
					: source === "timeout"
						? "timeout"
						: source === "model"
							? "model"
							: "failure";
			return { verdict, report: { decision, via, reason } };
		}
		if (decision === "allow" && allowOnce) return { verdict, report: { decision, via: "allow-once", reason } };
		return { verdict, report: { decision, via: source === "cache" ? "cache" : "model", reason } };
	}

	#limitReached(): AutoReviewNote | undefined {
		const { settings } = this.#host;
		if (this.#consecutiveDenials >= autoReviewOperator.maxConsecutiveDenials.get(settings)) {
			return { kind: "limit-consecutive", count: this.#consecutiveDenials };
		}
		const count = this.#recentReviews.filter(denied => denied).length;
		if (count >= autoReviewOperator.maxRecentDenials.get(settings)) {
			return { kind: "limit-recent", count, window: AUTO_REVIEW_DENIAL_WINDOW };
		}
		return undefined;
	}

	/** Ask the model, turning every way it can fail to answer into a `failure` verdict. */
	async #consult(
		context: string,
		status: AutoReviewModelStatus,
		{ timeout, expiresAt }: ReviewDeadline,
		policy: SelectedPolicy,
		signal?: AbortSignal,
	): Promise<AutoReviewJudgment> {
		const { model, settings } = this.#host;
		if (status.kind === "unavailable") return autoReviewFailure({ kind: "no-model", reason: status.reason });
		if (policy === null) return autoReviewFailure({ kind: "invalid" });
		const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
		try {
			if (policy) {
				const session = this.#host.sessionId();
				return await untilAborted(deadline, () =>
					runExtensionReview(
						policy,
						model,
						status.chain ?? [status.model],
						context,
						deadline,
						expiresAt,
						() => session === this.#host.sessionId() && policy === this.#selectedPolicy(),
					),
				);
			}
			// Raced against the deadline too, so a model that ignores its signal cannot hold the call.
			return await untilAborted(deadline, () => runAutoReview(model, context, deadline, expiresAt));
		} catch (error) {
			if (signal?.aborted) throw error;
			if (timeout.aborted || performance.now() >= expiresAt) {
				const seconds = Math.round(autoReviewOperator.timeoutMs.get(settings) / 1000);
				return autoReviewFailure({ kind: "timeout", seconds }, status.model);
			}
			if (policy) return autoReviewFailure({ kind: "invalid" }, status.model);
			const reason = error instanceof Error ? error.message : String(error);
			logger.warn("auto review failed", { error: reason });
			return autoReviewFailure({ kind: "model-error", reason }, status.model);
		}
	}

	/** Count `verdict`; one reached in a user turn that has since ended (`current` false) moves no denial counter. */
	#record(action: AutoReviewAction, input: AutoReviewInput, verdict: AutoReviewVerdict, current: boolean): void {
		this.#reviews++;
		if (verdict.source === "model" || verdict.durationMs > 0) {
			this.#timed++;
			this.#latencyMs += verdict.durationMs;
		}
		if (verdict.source === "model" && current) {
			this.#recentReviews.push(verdict.outcome === "deny");
			if (this.#recentReviews.length > AUTO_REVIEW_DENIAL_WINDOW) this.#recentReviews.shift();
		}
		if (verdict.source === "failure" || verdict.source === "timeout") this.#failures++;
		if (verdict.outcome === "allow") {
			this.#allowed++;
			this.#consecutiveDenials = 0;
		} else if (verdict.outcome === "ask") {
			this.#escalated++;
		} else {
			this.#denied++;
			if (current) this.#consecutiveDenials++;
			// Two masked calls can hide different secrets, so neither can identify a one-shot retry.
			if (action.masked) return;
			const { key, summary, epoch, lastWrite } = input;
			// The agent retrying a denied call moves its entry to the top instead of adding another.
			this.#denials = this.#denials.filter(denial => denial.key !== key);
			this.#denials.unshift({
				id: crypto.randomUUID(),
				toolCallId: action.toolCallId,
				toolName: action.toolName,
				summary,
				rationale: verdict.rationale,
				at: Date.now(),
				key,
				epoch,
				lastWrite,
			});
			this.#denials.length = Math.min(this.#denials.length, RECENT_DENIALS);
		}
	}

	/** `reviewer` is the model the prompt is for; a reader that builds no prompt leaves it out. */
	#sources(reviewer?: AutoReviewModelStatus): AutoReviewContextSources {
		const host = this.#host;
		return {
			entries: host.entries(),
			writes: name => host.writes(name),
			mountedCommands: host.mountedCommands,
			instructionFiles: host.instructionFiles(),
			operatorInstructions: host.operatorInstructions?.(),
			settings: host.settings,
			subagent: host.subagent(),
			delegation: host.delegation(),
			reviewerWindow: reviewer?.kind === "ok" ? reviewer.contextWindow : undefined,
			redact: text => host.redact(text),
		};
	}

	/** A host that switched sessions (`/new`, resume) starts the new one with nothing carried over. */
	#followSession(): void {
		const sessionId = this.#host.sessionId();
		const policy = this.#selectedPolicy();
		if (sessionId === this.#sessionId && policy === this.#policy) return;
		this.#sessionId = sessionId;
		this.#policy = policy;
		this.#epoch = "";
		this.#cache.clear();
		this.#approved.clear();
		this.#denials = [];
		this.#clearDenialCounts();
		this.#reviews = this.#allowed = this.#denied = this.#escalated = this.#failures = 0;
		this.#timed = this.#latencyMs = 0;
	}

	#changed(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				logger.warn("auto review listener failed", { error: String(error) });
			}
		}
	}
}
