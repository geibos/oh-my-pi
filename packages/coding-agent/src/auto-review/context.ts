/**
 * What the auto reviewer is shown about one pending tool call, built from the live session.
 *
 * The reviewer may run on another provider. Mask named secrets before clipping.
 */
import * as path from "node:path";
import type { AgentMessage, ToolTier } from "@oh-my-pi/pi-agent-core";
import { analyzeBashApproval, type ApprovalSimpleCommand } from "@oh-my-pi/pi-natives";
import {
	escapeXmlAttribute,
	escapeXmlText,
	isRecord,
	prompt,
	sanitizeText,
	stableStringifyJson,
} from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import omittedTemplate from "../prompts/auto-review/omitted.md" with { type: "text" };
import reviewTemplate from "../prompts/auto-review/review.md" with { type: "text" };
import { deepWalkStrings } from "../secrets/placeholder-scan";
import type { SessionEntry } from "../session/session-entries";
import { titleTextFromSkillPrompt } from "../session/transcript/skill-title-input";
import { ASK_SUBMISSION } from "../tools/details/ask";
import { isReadableUrlPath, splitPathAndSel } from "../tools/details/read";
import type { FormAnswer, OptionNote } from "../tools/html-form/data";
import { autoReviewOperator } from "./settings";

/** One instruction file the session loaded (AGENTS.md, CLAUDE.md). */
export interface AutoReviewInstructionFile {
	path: string;
	content: string;
	imports?: readonly string[];
}

/**
 * The user's authority a subagent's reviewer inherits from the session that spawned it: the root user's
 * messages and instruction files as the root session's reviewer saw them, cut to its budget and with named
 * secrets masked.
 */
export interface AutoReviewDelegation {
	operatorInstructions?: string;
	/** Untrusted context for replies such as "yes", numbered against the inherited messages. */
	proposals?: Proposal[];
	userMessages: string[];
	/** Confirmed root submissions as redacted JSON lines, numbered against the inherited messages. */
	userAnswers?: string;
	omittedAnswers?: boolean;
	instructions: AutoReviewInstructionFile[];
}

/** The pending call as the approval gate resolved it. */
export interface AutoReviewAction {
	toolCallId: string;
	toolName: string;
	tier: ToolTier;
	cwd: string;
	/** The arguments that will execute, as an observer may see them (named secrets masked). */
	args: unknown;
	/** A masked argument cannot identify a later call for a cache hit or one-shot approval. */
	masked?: boolean;
	/** The approval prompt a person would be shown for this call. */
	details: string;
	/** Files the call reports writing; empty when it reports none. */
	targets: readonly string[];
	reason?: string;
}

export interface AutoReviewContextSources {
	/** The session's current branch, oldest first. */
	entries: readonly SessionEntry[];
	writes(toolName: string): boolean;
	instructionFiles: readonly AutoReviewInstructionFile[];
	operatorInstructions?: string;
	settings: Settings;
	/** A subagent's user-role messages are a parent agent's assignment, never the user's own words. */
	subagent: boolean;
	/** What a subagent inherited from the session that spawned it; `undefined` in a root session. */
	delegation: AutoReviewDelegation | undefined;
	/** Masks the session's named secrets in text bound for the reviewer model. */
	redact(text: string): string;
}

/** The reviewer's prompt for one action, or why it cannot be written. */
export type AutoReviewPrompt = { kind: "ready"; context: string } | { kind: "oversized"; chars: number };

export interface AutoReviewInput {
	/** Identifies this exact action for the verdict cache. */
	key: string;
	/** A new user message, form submission or operator instruction invalidates earlier verdicts. */
	epoch: string;
	/** A retry survives intervening reads and agent messages, but not a new write. */
	lastWrite: string;
	/** Evidence can change within a user turn without resetting the denial streak. */
	evidence: string;
	/** One sanitized line naming the action, for lists; named secrets masked. */
	summary: string;
	prompt: AutoReviewPrompt;
}

/** Largest serialized action the reviewer is shown; a larger one is never judged from a prefix. */
export const AUTO_REVIEW_MAX_ACTION_CHARS = 32_000;
const USER_MESSAGES_BUDGET_CHARS = 16_000;
const USER_ANSWERS_BUDGET_CHARS = 8_000;
const USER_MESSAGE_MAX_CHARS = 3_000;
const INSTRUCTIONS_BUDGET_CHARS = 24_000;
const INSTRUCTION_FILE_MAX_CHARS = 12_000;
const OPERATOR_MAX_CHARS = 8_000;
const HISTORY_BUDGET_CHARS = 24_000;
const UNREVIEWED_WRITES_BUDGET_CHARS = 96_000;
const PROPOSAL_BUDGET_CHARS = 8_000;
const SUMMARY_MAX_CHARS = 160;
const CLIP_MARKER = `\n${prompt.render(omittedTemplate).trim()}\n`;

/** `text` cut to `max` characters, keeping its head and its tail: a request often ends on its limits. */
function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	if (max <= CLIP_MARKER.length) return CLIP_MARKER.slice(0, max);
	const tail = Math.floor((max - CLIP_MARKER.length) / 4);
	return text.slice(0, max - CLIP_MARKER.length - tail) + CLIP_MARKER + text.slice(text.length - tail);
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!isRecord(block)) continue;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block.type === "image") parts.push("[image]");
	}
	return parts.join("\n");
}

interface Proposal {
	assistant: string;
	before_user_message?: number;
}

interface ToolEvidence {
	tool: string;
	args: Record<string, unknown>;
	write: boolean;
	unreviewed: boolean;
	result?: Extract<AgentMessage, { role: "toolResult" }>;
}

type HistoryEntry = Proposal | ToolEvidence | { user_message: number };

type SubmittedAnswer = Pick<FormAnswer, "question" | "answer"> & {
	notes?: Pick<OptionNote, "option" | "text" | "unchosen">[];
};

interface Transcript {
	userMessages: string[];
	userAnswers: { after_user_message: number; answers: SubmittedAnswer[] }[];
	history: HistoryEntry[];
	epoch: string;
	lastWrite: string;
}

function submittedAnswers(details: unknown): SubmittedAnswer[] | undefined {
	if (!isRecord(details) || !Array.isArray(details.answers)) return;
	const fields = new Map<string, SubmittedAnswer>();
	for (const field of details.answers) {
		if (!isRecord(field)) return;
		const { name, question, answer } = field;
		if (typeof name !== "string" || !name.trim() || fields.has(name)) return;
		if (typeof question !== "string" || !question.trim() || typeof answer !== "string") return;
		fields.set(name, { question, answer });
	}
	if (details.notes !== undefined) {
		if (!Array.isArray(details.notes)) return;
		for (const note of details.notes) {
			if (!isRecord(note)) return;
			const { name, question, option, text, unchosen } = note;
			if (typeof name !== "string" || typeof question !== "string" || typeof option !== "string") return;
			if (typeof text !== "string" || (unchosen !== undefined && typeof unchosen !== "boolean")) return;
			const field = fields.get(name);
			if (field?.question !== question || !text.trim()) continue;
			(field.notes ??= []).push({ option, text, unchosen });
		}
	}
	return [...fields.values()].filter(field => field.answer.trim() || field.notes);
}

function isReviewerAllow(entry: SessionEntry): boolean {
	if (entry.type !== "custom" || entry.customType !== "tool_approval_resolved" || !isRecord(entry.data)) return false;
	const { approved, by, review } = entry.data;
	return (
		approved === true &&
		by === "reviewer" &&
		isRecord(review) &&
		review.decision === "allow" &&
		review.via === "model"
	);
}

function readTranscript(
	{ entries, subagent, writes, operatorInstructions }: AutoReviewContextSources,
	pendingId?: string,
	deniedId?: string,
): Transcript {
	const reset = entries.findLastIndex(entry => entry.type === "reset_boundary");
	const reviewedThrough = entries.findLastIndex(isReviewerAllow);
	const userMessages: string[] = [];
	const userAnswers = new Map<string, Transcript["userAnswers"][number]>();
	const history: HistoryEntry[] = [];
	const calls = new Map<string, ToolEvidence>();
	let epoch = entries[reset]?.id ?? "";
	let lastWrite = "";
	let proposal: Proposal | undefined;
	let pending = false;
	for (let index = reset + 1; index < entries.length; index++) {
		const entry = entries[index];
		let userText: string | undefined;
		if (!subagent && entry.type === "custom" && entry.customType === ASK_SUBMISSION) {
			if (!isRecord(entry.data) || typeof entry.data.toolCallId !== "string") continue;
			const replaced = typeof entry.data.replaces === "string" && userAnswers.delete(entry.data.replaces);
			const answers = submittedAnswers(entry.data);
			if (answers?.length) userAnswers.set(entry.id, { after_user_message: userMessages.length, answers });
			else if (!replaced) continue;
			epoch = entry.id;
			proposal = undefined;
		} else if (entry.type === "custom_message") {
			userText = titleTextFromSkillPrompt({ role: "custom", ...entry });
		} else if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "user") {
				if (message.synthetic || (!subagent && (message.attribution === "agent" || message.parentIrc))) continue;
				userText = messageText(message.content);
			} else if (message.role === "assistant") {
				if (!pending) proposal = undefined;
				for (const block of message.content) {
					if (block.type === "toolCall") {
						if (block.id === pendingId) {
							pending = true;
							continue;
						}
						if (block.name === "think" || block.name === "ask" || block.id === deniedId) continue;
						const write = writes(block.name);
						if (write) lastWrite = entry.id;
						const unreviewed = index > reviewedThrough && write;
						if (pending && !unreviewed) continue;
						const call = { tool: block.name, args: block.arguments, write, unreviewed };
						calls.set(block.id, call);
						history.push(call);
					} else if (!pending && block.type === "text" && block.text.trim()) {
						if (proposal) proposal.assistant += `\n${block.text}`;
						else {
							proposal = { assistant: block.text };
							history.push(proposal);
						}
					}
				}
			} else if (message.role === "toolResult") {
				const call = calls.get(message.toolCallId);
				if (!call || call.tool !== message.toolName) continue;
				call.result = message;
				calls.delete(message.toolCallId);
				if (call.write) lastWrite = entry.id;
			}
		}
		if (!userText?.trim()) continue;
		userMessages.push(userText);
		if (!subagent) {
			epoch = entry.id;
			if (proposal) proposal.before_user_message = userMessages.length;
			history.push({ user_message: userMessages.length });
			proposal = undefined;
		}
	}
	if (!subagent && operatorInstructions) {
		epoch = new Bun.CryptoHasher("sha256").update(epoch).update(operatorInstructions).digest("hex");
	}
	return { userMessages, userAnswers: [...userAnswers.values()], history, epoch, lastWrite };
}

/** Neither the original blocked call nor its pending retry has performed a write. */
export function denialStillApplies(
	sources: AutoReviewContextSources,
	denial: { toolCallId: string; epoch: string; lastWrite: string },
	retryId?: string,
): boolean {
	const { epoch, lastWrite } = readTranscript(sources, retryId, denial.toolCallId);
	return epoch === denial.epoch && lastWrite === denial.lastWrite;
}

/**
 * Messages that fit the budget, in order with their 1-based position: always the first (the task) and the
 * latest (the freshest limits), then newest-first while room remains. Each is clipped to its own cap.
 */
function budgetMessages(messages: readonly string[], redact: (text: string) => string) {
	const kept: { index: number; text: string }[] = [];
	if (!messages.length) return kept;
	const first = clip(redact(messages[0]), USER_MESSAGE_MAX_CHARS);
	let room = USER_MESSAGES_BUDGET_CHARS - first.length;
	for (let index = messages.length - 1; index > 0; index--) {
		const text = clip(redact(messages[index]), USER_MESSAGE_MAX_CHARS);
		room -= text.length + 32;
		if (room < 0) break;
		kept.push({ index: index + 1, text });
	}
	kept.push({ index: 1, text: first });
	return kept.reverse();
}

/** Keep whole forms, newest first, so an omitted condition or later refusal cannot turn into approval. */
function budgetAnswers(
	submissions: Transcript["userAnswers"],
	redact: (text: string) => string,
	inheritedMessages?: readonly { index: number }[],
) {
	const lines: string[] = [];
	let room = USER_ANSWERS_BUDGET_CHARS;
	for (let i = submissions.length - 1; i >= 0; i--) {
		const { after_user_message, answers } = submissions[i];
		const line = JSON.stringify({
			after_user_message: inheritedMessages
				? inheritedMessages.findLastIndex(message => message.index <= after_user_message) + 1
				: after_user_message,
			answers: deepWalkStrings(answers, text => sanitizeText(redact(text))),
		});
		room -= line.length + 1;
		if (room < 0) break;
		lines.push(line);
	}
	return { userAnswers: lines.reverse().join("\n"), omittedAnswers: lines.length < submissions.length };
}

function budgetInstructions(files: readonly AutoReviewInstructionFile[], redact: (text: string) => string) {
	const kept: AutoReviewInstructionFile[] = [];
	let used = 0;
	for (const file of files) {
		const room = INSTRUCTIONS_BUDGET_CHARS - used;
		if (room <= 0) break;
		const content = clip(redact(file.content), Math.min(INSTRUCTION_FILE_MAX_CHARS, room));
		const path = clip(redact(file.path), 1_024);
		kept.push({ path, content });
		used += path.length + content.length;
	}
	return kept;
}

function operatorText(text: string | undefined, redact: (text: string) => string) {
	return text ? clip(redact(text), OPERATOR_MAX_CHARS) : undefined;
}

/**
 * What a subagent spawned from this session inherits: a root session's own user messages and instruction
 * files, or what a subagent itself inherited, handed on unchanged.
 */
export function autoReviewDelegation(sources: AutoReviewContextSources): AutoReviewDelegation {
	if (sources.subagent) return sources.delegation ?? { userMessages: [], instructions: [] };
	const { redact } = sources;
	const transcript = readTranscript(sources);
	const messages = budgetMessages(transcript.userMessages, redact);
	const proposals: Proposal[] = [];
	let room = PROPOSAL_BUDGET_CHARS;
	for (let i = transcript.history.length - 1; i >= 0; i--) {
		const item = transcript.history[i];
		if (!("before_user_message" in item)) continue;
		const index = messages.findIndex(message => message.index === item.before_user_message);
		if (index < 0) continue;
		const assistant = clip(redact(item.assistant), 1_600);
		room -= assistant.length + 64;
		if (room < 0) break;
		proposals.push({ assistant, before_user_message: index + 1 });
	}
	return {
		operatorInstructions: operatorText(sources.operatorInstructions, redact),
		userMessages: messages.map(message => message.text),
		...budgetAnswers(transcript.userAnswers, redact, messages),
		instructions: budgetInstructions(sources.instructionFiles, redact),
		proposals: proposals.reverse(),
	};
}

function gitInspection(argv: string[], index: number): boolean {
	const subcommand = argv[index];
	if (subcommand === "status" || subcommand === "rev-parse") return true;
	if (subcommand !== "remote" && subcommand !== "branch") return false;
	const next = argv[index + 1];
	if (next === undefined || (subcommand === "remote" && next === "get-url")) return true;
	if (index + 2 !== argv.length) return false;
	return subcommand === "remote"
		? next === "-v" || next === "--verbose"
		: ["--show-current", "--list", "-a", "-r", "-v", "-vv"].includes(next);
}

type ShellReference = { file: string } | { repo: string; inspection: boolean };

function shellReference(simple: ApprovalSimpleCommand | undefined, cwd: string): ShellReference | undefined {
	if (!simple?.strictlyLiteral || simple.assignNames.length) return;
	const { argv } = simple;
	let i = 0;
	while (i < argv.length) {
		const executable = argv[i++];
		const dir = path.dirname(executable);
		const name = dir === "/bin" || dir === "/usr/bin" ? path.basename(executable) : executable;
		if (name === "env") {
			if (argv[i] === "--") i++;
			while (argv[i]?.startsWith("CI=") || argv[i]?.startsWith("LANG=") || argv[i]?.startsWith("LC_ALL=")) i++;
		} else if (name === "timeout") {
			const duration = argv[i++];
			if (!duration || !(Number(duration.endsWith("s") ? duration.slice(0, -1) : duration) > 0)) return;
		} else if (name === "command") {
			if (argv[i] === "--") i++;
		} else if (name === "git") {
			while (argv[i] === "-C" && argv[i + 1] !== undefined) {
				cwd = path.resolve(cwd, argv[i + 1]);
				i += 2;
			}
			if (!argv[i] || argv[i].startsWith("-")) return;
			return { repo: cwd, inspection: gitInspection(argv, i) };
		} else {
			const script = ["sh", "bash", "zsh", "dash", "python", "python3", "node", "ruby", "perl"].includes(name)
				? argv[i]
				: executable.includes("/")
					? executable
					: undefined;
			if (!script || script.startsWith("-")) return;
			return { file: path.resolve(cwd, script) };
		}
	}
}

function shellReferences(args: unknown, cwd: string, single: boolean): ShellReference[] {
	if (!isRecord(args) || typeof args.command !== "string") return [];
	if (args.cwd !== undefined && typeof args.cwd !== "string") return [];
	if (args.cwd) cwd = path.resolve(cwd, args.cwd);
	const analysis = analyzeBashApproval(args.command);
	if (!analysis.valid || analysis.hasControlChars || analysis.hasComment || analysis.restrictionIncomplete) return [];
	if (analysis.single) {
		const ref = shellReference(analysis.single, cwd);
		return ref ? [ref] : [];
	}
	// A combined result cannot be attributed to one command. Only follow known pending clauses.
	const refs: ShellReference[] = [];
	if (!single && analysis.andChain) {
		for (const clause of analysis.andChain) {
			const ref = shellReference(clause.simple, cwd);
			if (!ref) break;
			refs.push(ref);
		}
	}
	return refs;
}

function resultExcerpt(
	call: ToolEvidence,
	action: AutoReviewAction,
	pending: () => ShellReference[],
	redact: (text: string) => string,
) {
	if (!call.result) return;
	if (call.tool === "read") {
		const file = call.args.path;
		if (typeof file !== "string" || !file || file.includes("://") || isReadableUrlPath(file)) return;
		const target = path.resolve(action.cwd, splitPathAndSel(file).path);
		const referenced =
			action.targets.some(name => path.resolve(action.cwd, name) === target) ||
			pending().some(ref => "file" in ref && ref.file === target);
		if (!referenced) return;
	} else if (call.tool === "bash") {
		if (!pending().some(ref => "repo" in ref)) return;
		const [prior] = shellReferences(call.args, action.cwd, true);
		if (!prior || !("repo" in prior) || !prior.inspection) return;
		if (!pending().some(ref => "repo" in ref && ref.repo === prior.repo)) return;
	} else return;
	const text = call.result.content
		.filter(block => block.type === "text")
		.map(block => block.text)
		.join("\n");
	return clip(sanitizeText(redact(text)), 800);
}

function historyLines(
	history: readonly HistoryEntry[],
	userMessages: readonly { index: number }[],
	action: AutoReviewAction,
	redact: (text: string) => string,
) {
	const turns = new Set(userMessages.map(message => message.index));
	let references: ShellReference[] | undefined;
	const pending = () =>
		(references ??= action.toolName === "bash" ? shellReferences(action.args, action.cwd, false) : []);
	const lines: string[] = [];
	let recent = HISTORY_BUDGET_CHARS;
	let paired = PROPOSAL_BUDGET_CHARS;
	let unreviewedChars = 0;
	for (let i = history.length - 1; i >= 0; i--) {
		const item = history[i];
		const unreviewed = "tool" in item && item.unreviewed;
		const turn =
			"user_message" in item
				? item.user_message
				: "before_user_message" in item
					? item.before_user_message
					: undefined;
		if (turn ? !turns.has(turn) || paired <= 0 : !unreviewed && recent <= 0) continue;
		let record: unknown;
		if ("tool" in item) {
			const args = deepWalkStrings(item.args, redact);
			const json = unreviewed ? "" : JSON.stringify(args);
			const max = item.write ? 8_000 : 2_000;
			record = {
				tool: clip(redact(item.tool), 160),
				arguments: json.length <= max ? args : clip(json, max),
				unreviewed: unreviewed || undefined,
				outcome: !item.result ? "unknown" : item.result.isError ? "error" : "success",
				result: resultExcerpt(item, action, pending, redact),
			};
		} else if ("assistant" in item) {
			record = {
				assistant: clip(sanitizeText(redact(item.assistant)), turn ? 1_600 : 800),
				before_user_message: turn,
			};
		} else record = item;
		const line = escapeXmlText(JSON.stringify(record));
		if (unreviewed) {
			unreviewedChars += line.length + 1;
			if (unreviewedChars > UNREVIEWED_WRITES_BUDGET_CHARS)
				return { kind: "oversized", chars: unreviewedChars } as const;
		} else if (turn) paired -= line.length + 1;
		else recent -= line.length + 1;
		if (unreviewed || (turn ? paired : recent) >= 0) lines.push(line);
	}
	return lines.reverse();
}

/** `bash: git push --force origin main`: the tool and the first line of its prompt, without that line's label. */
function actionSummary(action: AutoReviewAction, redact: (text: string) => string): string {
	const detail = redact(action.details)
		.split("\n")
		.map(line => line.trim())
		.find(line => line.length > 0 && !line.startsWith("Allow tool:") && !line.startsWith("Reason:"))
		?.replace(/^[A-Z][A-Za-z ]*:\s+(?=\S)/, "");
	const text = sanitizeText(`${redact(action.toolName)}${detail ? `: ${detail}` : ""}`).replace(/\s+/g, " ");
	return text.length <= SUMMARY_MAX_CHARS ? text : `${text.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
}

export function buildAutoReviewInput(sources: AutoReviewContextSources, action: AutoReviewAction): AutoReviewInput {
	const transcript = readTranscript(sources, action.toolCallId);
	const prompt = renderReviewPrompt(sources, transcript, action);
	return {
		key: stableStringifyJson([action.toolName, action.tier, action.cwd, action.args, action.targets, action.details]),
		epoch: transcript.epoch,
		lastWrite: transcript.lastWrite,
		// A rewrite can leave the visible excerpt unchanged once it ages out of recent history.
		evidence:
			prompt.kind === "ready"
				? new Bun.CryptoHasher("sha256").update(transcript.lastWrite).update(prompt.context).digest("hex")
				: "",
		summary: actionSummary(action, sources.redact),
		prompt,
	};
}

function renderReviewPrompt(
	sources: AutoReviewContextSources,
	transcript: Transcript,
	action: AutoReviewAction,
): AutoReviewPrompt {
	const { redact, subagent } = sources;
	const args = JSON.stringify(deepWalkStrings(action.args ?? null, redact), null, 2);
	if (args.length > AUTO_REVIEW_MAX_ACTION_CHARS) return { kind: "oversized", chars: args.length };
	// Escaped so no embedded text can close its section and pose as another.
	const escaped = (text: string): string => escapeXmlText(sanitizeText(text));
	// JSON on top: a value the agent controls cannot break out of its line and pose as another field.
	const encoded = (text: string): string => escapeXmlText(JSON.stringify(sanitizeText(redact(text))));
	// A root session's authority is its own; a subagent's is what it inherited, already cut to budget.
	const authority = subagent ? sources.delegation : sources;
	const messages = subagent ? (sources.delegation?.userMessages ?? []) : transcript.userMessages;
	const userMessages = budgetMessages(messages, redact).map(({ index, text }) => ({ index, text: escaped(text) }));
	const files = subagent ? (sources.delegation?.instructions ?? []) : sources.instructionFiles;
	const instructionFiles = budgetInstructions(files, redact).map(file => ({
		path: escapeXmlAttribute(sanitizeText(file.path)),
		content: escaped(file.content),
	}));
	const environment = autoReviewOperator.environment.get(sources.settings).map(encoded);
	const allow = autoReviewOperator.allow.get(sources.settings).map(encoded);
	const block = autoReviewOperator.block.get(sources.settings).map(encoded);
	const history = historyLines(
		subagent ? [...(sources.delegation?.proposals ?? []), ...transcript.history] : transcript.history,
		userMessages,
		action,
		redact,
	);
	if (!Array.isArray(history)) return history;
	const answers = subagent ? sources.delegation : budgetAnswers(transcript.userAnswers, redact);
	const context = prompt.render(reviewTemplate, {
		operatorInstructions: escaped(operatorText(authority?.operatorInstructions, redact) ?? ""),
		userMessages,
		omittedUserMessages: messages.length - userMessages.length,
		userAnswers: escaped(answers?.userAnswers ?? ""),
		omittedAnswers: answers?.omittedAnswers,
		noUserMessages: userMessages.length === 0,
		instructionFiles,
		noInstructionFiles: instructionFiles.length === 0,
		environment,
		allow,
		block,
		noUserRules: environment.length + allow.length + block.length === 0,
		subagent,
		delegation: subagent
			? budgetMessages(transcript.userMessages, redact).map(message => ({
					index: message.index,
					text: escaped(message.text),
				}))
			: [],
		history,
		noHistory: history.length === 0,
		tool: encoded(action.toolName),
		tier: action.tier,
		cwd: encoded(action.cwd),
		reason: action.reason ? encoded(action.reason) : "",
		targets: action.targets.map(encoded),
		args: escaped(args),
		details: encoded(action.details),
	});
	return { kind: "ready", context };
}
