/**
 * What the auto reviewer is shown about one pending tool call: the session as a transcript in time order, then
 * the planned action. The layout, the limits and the trust rules follow OpenAI Codex's guardian
 * (https://github.com/openai/codex, `codex-rs/guardian-context`, Apache-2.0).
 *
 * The reviewer may run on another provider. Mask named secrets before clipping.
 */
import * as fs from "node:fs";
import type { ToolTier } from "@oh-my-pi/pi-agent-core";
import { isRecord, prompt, sanitizeText, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import helperNote from "../prompts/auto-review/helper.md" with { type: "text" };
import reviewTemplate from "../prompts/auto-review/review.md" with { type: "text" };
import { deepWalkStrings } from "../secrets/placeholder-scan";
import type { SessionEntry } from "../session/session-entries";
import { titleTextFromSkillPrompt } from "../session/transcript/skill-title-input";
import { ASK_SUBMISSION } from "../tools/details/ask";
import type { FormAnswer, OptionNote } from "../tools/html-form/data";
import { autoReviewOperator } from "./settings";

/** One instruction file the session loaded (AGENTS.md, CLAUDE.md). */
export interface AutoReviewInstructionFile {
	path: string;
	content: string;
	/** Discovery scope only. Neither a file nor its expanded imports speak for the user. */
	level?: "user" | "project";
	imports?: readonly string[];
}

/** One line of the transcript. Only `user` and `developer` entries can authorize an action. */
export interface AutoReviewTranscriptEntry {
	author: "user" | "developer" | "assistant" | "tool" | "project" | "file";
	label: string;
	text: string;
}

/**
 * What a subagent's reviewer inherits from the root session: the user's own words, with the assistant text a
 * short reply answered, already masked and cut to the root reviewer's limits.
 */
export interface AutoReviewDelegation {
	readonly entries: readonly AutoReviewTranscriptEntry[];
	/** Changes even when the user's new message repeats a previous instruction. */
	readonly epoch?: string;
	readonly detached?: boolean;
	/** A routing hint only. Never treat the parent agent's assignment as a human instruction. */
	readCheckpoint?: boolean;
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
	mountedCommands?(): readonly string[];
	instructionFiles: readonly AutoReviewInstructionFile[];
	operatorInstructions?: string;
	settings: Settings;
	/** A subagent's user-role messages are a parent agent's assignment, never the user's own words. */
	subagent: boolean;
	/** What a subagent inherited from the session that spawned it; `undefined` in a root session. */
	delegation: AutoReviewDelegation | undefined;
	/** The reviewer model's context window in tokens, when known. */
	reviewerWindow?: number;
	/** Masks the session's named secrets in text bound for the reviewer model. */
	redact(text: string): string;
}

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
	/** The reviewer's prompt. */
	context: string;
}

// Codex's limits, at about four characters per token.
const MESSAGE_MAX_CHARS = 20_000;
const MESSAGES_BUDGET_CHARS = 80_000;
const TOOL_ENTRY_MAX_CHARS = 4_000;
const TOOLS_BUDGET_CHARS = 40_000;
const RECENT_ENTRIES = 40;
/** What the user said is never dropped to make room for anything else, only for the reviewer's window. */
const TRUSTED_BUDGET_CHARS = 240_000;
const FIRST_MENTIONS_BUDGET_CHARS = 24_000;
const MENTION_CHARS = 1_200;
/** Each name can cost a search of the whole session, on the UI thread. */
const MAX_NAMES = 12;
const ACTION_MAX_CHARS = 80_000;
/** A reviewer with a smaller window than this gets proportionally less of everything. */
const FULL_WINDOW_TOKENS = 100_000;
const SUMMARY_MAX_CHARS = 160;

/** `text` cut to `max` characters from its middle, saying how much is missing. */
function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const marker = `<truncated omitted_approx_tokens="${Math.ceil((text.length - max) / 4)}" />`;
	const half = Math.max(0, Math.floor((max - marker.length) / 2));
	return text.slice(0, half) + marker + text.slice(text.length - half);
}

function contentText(content: unknown): string {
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

type SubmittedAnswer = Pick<FormAnswer, "question" | "answer"> & {
	notes?: Pick<OptionNote, "option" | "text" | "unchosen">[];
};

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

// This hint only routes a local file read to review. The reviewer decides whether the
// condition actually applies to the operation and whether the user has already answered.
const englishCheckpoint =
	/\b(?:ask (?:me|before|first|which|for)|check with me|clarify|confirm|(?:get|need|require|obtain|await|with|without) (?:my )?(?:permission|approval|confirmation|consent))\b/iu;
const russianCheckpoint =
	/(?<!\p{L})(?:(?:спроси|согласуй|подтверди|уточни)(?:те)?|(?:спросить|согласовать|подтвердить|уточнить)|(?:после|без|требуется|нужно) (?:моего )?(?:разрешения|разрешение|подтверждения|подтверждение|согласия|согласие))(?!\p{L})/iu;

function mentionsCheckpoint(text: string): boolean {
	return englishCheckpoint.test(text) || russianCheckpoint.test(text);
}

export function readCheckpoint(entries: readonly SessionEntry[], instructions?: string): boolean {
	if (instructions && mentionsCheckpoint(instructions)) return true;
	// A follow-up such as "continue" is not evidence that the user answered an earlier question.
	for (let i = entries.length - 1; i >= 0; --i) {
		const entry = entries[i];
		if (entry.type === "reset_boundary") break;
		if (entry.type === "custom" && entry.customType === ASK_SUBMISSION) {
			const answers = submittedAnswers(entry.data);
			if (
				answers?.some(
					field => mentionsCheckpoint(field.answer) || field.notes?.some(note => mentionsCheckpoint(note.text)),
				)
			) {
				return true;
			}
		} else if (entry.type === "custom_message") {
			const text = titleTextFromSkillPrompt({ role: "custom", ...entry });
			if (text && mentionsCheckpoint(text)) return true;
		} else if (entry.type === "message") {
			const message = entry.message;
			if (message.role !== "user" || message.synthetic || message.parentIrc || message.attribution === "agent")
				continue;
			if (mentionsCheckpoint(contentText(message.content))) return true;
		}
	}
	return false;
}

interface Conversation {
	entries: AutoReviewTranscriptEntry[];
	epoch: string;
	lastWrite: string;
}

/** The session up to the pending call. Results of calls made beside it count once they are in. */
function readConversation(
	{ entries, subagent, writes, operatorInstructions, delegation, settings }: AutoReviewContextSources,
	pendingId?: string,
	deniedId?: string,
): Conversation {
	const reset = entries.findLastIndex(entry => entry.type === "reset_boundary");
	const conversation: AutoReviewTranscriptEntry[] = [];
	const submissions = new Map<string, AutoReviewTranscriptEntry>();
	const calls = new Map<string, string>();
	let epoch = entries[reset]?.id ?? "";
	let lastWrite = "";
	let pending = false;
	const said = (entry: SessionEntry, text: string | undefined): void => {
		if (!text?.trim()) return;
		if (subagent) {
			conversation.push({ author: "assistant", label: "assignment from the parent agent", text });
			return;
		}
		epoch = entry.id;
		conversation.push({ author: "user", label: "user", text });
	};
	for (const entry of entries.slice(reset + 1)) {
		if (entry.type === "custom" && entry.customType === ASK_SUBMISSION) {
			if (subagent || !isRecord(entry.data) || typeof entry.data.toolCallId !== "string") continue;
			const replaced = typeof entry.data.replaces === "string" ? submissions.get(entry.data.replaces) : undefined;
			if (replaced) conversation.splice(conversation.indexOf(replaced), 1);
			const answers = submittedAnswers(entry.data);
			if (answers?.length) {
				const answer = {
					author: "user",
					label: "user's answers to a form",
					text: JSON.stringify(answers),
				} as const;
				submissions.set(entry.id, answer);
				conversation.push(answer);
			} else if (!replaced) continue;
			epoch = entry.id;
		} else if (entry.type === "custom_message") {
			said(entry, titleTextFromSkillPrompt({ role: "custom", ...entry }));
		} else if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "user") {
				if (message.synthetic) continue;
				const text = contentText(message.content);
				if (!subagent && (message.attribution === "agent" || message.parentIrc)) {
					if (text.trim()) conversation.push({ author: "assistant", label: "message from another agent", text });
				} else said(entry, text);
			} else if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type === "toolCall") {
						if (block.id === pendingId) pending = true;
						// A form's question is shown with its answer.
						if (pending || block.id === deniedId || block.name === "think" || block.name === "ask") continue;
						if (writes(block.name)) lastWrite = entry.id;
						calls.set(block.id, block.name);
						conversation.push({
							author: "assistant",
							label: `tool ${block.name} call`,
							text: JSON.stringify(block.arguments),
						});
					} else if (!pending && block.type === "text" && block.text.trim()) {
						conversation.push({ author: "assistant", label: "assistant", text: block.text });
					}
				}
			} else if (message.role === "toolResult" && calls.delete(message.toolCallId)) {
				if (writes(message.toolName)) lastWrite = entry.id;
				conversation.push({
					author: "tool",
					label: `tool ${message.toolName} ${message.isError ? "error" : "result"}`,
					text: contentText(message.content),
				});
			}
		}
	}
	if (subagent) {
		epoch = delegation?.epoch ?? "";
	} else {
		const { allow, block, environment } = autoReviewOperator;
		const rules = [allow.get(settings), block.get(settings), environment.get(settings)];
		if (operatorInstructions || rules.some(list => list.length)) {
			epoch = new Bun.CryptoHasher("sha256")
				.update(JSON.stringify([epoch, operatorInstructions, rules]))
				.digest("hex");
		}
	}
	return { entries: conversation, epoch, lastWrite };
}

/** Where a session stood at a review: the user's latest word and the latest file write. */
export type AutoReviewMark = Pick<AutoReviewInput, "epoch" | "lastWrite">;

/** Where the session stands now. The pending call and an earlier denied try of it do not count as writes. */
export function autoReviewMark(
	sources: AutoReviewContextSources,
	pendingId?: string,
	deniedId?: string,
): AutoReviewMark {
	const { epoch, lastWrite } = readConversation(sources, pendingId, deniedId);
	return { epoch, lastWrite };
}

/** The instructions and rules that stand for the whole session, ahead of the conversation. */
function standingEntries(sources: AutoReviewContextSources): AutoReviewTranscriptEntry[] {
	const { instructionFiles, operatorInstructions, settings } = sources;
	const entries: AutoReviewTranscriptEntry[] = [];
	const rule = (label: string, rules: readonly string[]): void => {
		for (const text of rules) entries.push({ author: "developer", label, text });
	};
	if (operatorInstructions) rule("session instructions", [operatorInstructions]);
	for (const { level, path, content } of instructionFiles) {
		const author = level === "user" ? "file" : "project";
		const scope = level === "user" ? "user-level" : "project";
		entries.push({ author, label: `${scope} instruction file ${path}`, text: content });
	}
	rule("environment fact", autoReviewOperator.environment.get(settings));
	rule("allow rule", autoReviewOperator.allow.get(settings));
	rule("block rule", autoReviewOperator.block.get(settings));
	return entries;
}

const isTrusted = ({ author }: AutoReviewTranscriptEntry): boolean => author === "user" || author === "developer";

function maskedText(entry: AutoReviewTranscriptEntry, redact: (text: string) => string): string {
	// Escaping a quote or backslash can hide a named secret from a literal matcher.
	if (entry.author === "assistant" && entry.label.startsWith("tool ") && entry.text.includes("\\")) {
		const args: unknown = JSON.parse(entry.text);
		return sanitizeText(JSON.stringify(deepWalkStrings(args, redact)));
	}
	return sanitizeText(redact(entry.text));
}

/**
 * The entries that fit, by their position: everything trusted, then the newest of the rest. Tool traffic and
 * messages have separate room, so a long log cannot push out what was said.
 */
function selectEntries(
	entries: readonly AutoReviewTranscriptEntry[],
	redact: (text: string) => string,
	window = FULL_WINDOW_TOKENS,
): Map<number, AutoReviewTranscriptEntry> {
	const scale = windowScale(window);
	const room = {
		trusted: TRUSTED_BUDGET_CHARS * scale,
		message: MESSAGES_BUDGET_CHARS * scale,
		tool: TOOLS_BUDGET_CHARS * scale,
	};
	let recent = RECENT_ENTRIES;
	const kept: [number, AutoReviewTranscriptEntry][] = [];
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		const kind = isTrusted(entry) ? "trusted" : entry.label.startsWith("tool ") ? "tool" : "message";
		if (kind !== "trusted" && recent <= 0) continue;
		const max = (kind === "tool" ? TOOL_ENTRY_MAX_CHARS : MESSAGE_MAX_CHARS) * scale;
		// Masking secrets is slow, so an entry that has no room left is not cleaned first.
		if (Math.min(entry.text.length, max) > room[kind]) continue;
		const text = clip(maskedText(entry, redact), max);
		if (text.length > room[kind]) continue;
		room[kind] -= text.length;
		// What the user says takes from the room for messages, as in Codex, but is kept regardless of it.
		if (kind === "trusted") room.message -= text.length;
		else recent--;
		kept.push([index, { ...entry, label: sanitizeText(redact(entry.label)), text }]);
	}
	return new Map(kept.reverse());
}

const windowScale = (window = FULL_WINDOW_TOKENS): number => Math.min(1, window / FULL_WINDOW_TOKENS);

/** Paths, hosts, ids and sessions named in the action. A name needs a digit or a separator: plain words identify nothing. */
function actionNames(args: unknown): string[] {
	const names = new Set<string>();
	deepWalkStrings(args ?? null, text => {
		for (const [token] of text.matchAll(/[\p{L}\p{N}_~@.:/-]{5,}/gu)) {
			if (!token.startsWith("-")) names.add(token.replace(/^[.:]+|[.:/-]+$/g, ""));
		}
		return text;
	});
	return [...names]
		.filter(isIdentifier)
		.sort((a, b) => b.length - a.length)
		.slice(0, MAX_NAMES);
}

const isIdentifier = (name: string): boolean => name.length >= 5 && /[\d_./-]/.test(name) && /\p{L}{2}/u.test(name);

/** A path, its last part, then the nearest folders or bucket it sits in: what is new in a known place is explained by it. */
function nameAndParents(name: string): string[] {
	const names = new Set([name, name.slice(name.lastIndexOf("/") + 1)]);
	for (let end = name.lastIndexOf("/"); end > 0 && names.size < 5; end = name.lastIndexOf("/", end - 1)) {
		names.add(name.slice(0, end));
	}
	return [...names].filter(isIdentifier);
}

// Retrieve text, not a shell interpretation. Follow references backwards in time so a
// later mention of $base cannot explain an earlier dest=$base. Never read process.env.
function* earlierReferences(
	text: string,
	entries: readonly AutoReviewTranscriptEntry[],
	seen: Set<string>,
): Generator<[number, string]> {
	const pending = new Set<string>();
	let remaining = MAX_NAMES;
	const collect = (fragment: string) => {
		for (const match of fragment.matchAll(/\$\{?([A-Za-z_]\w*)/g)) {
			if (remaining === 0) break;
			const name = match[1];
			if (pending.has(name)) continue;
			seen.add(name);
			remaining--;
			if (fragment.lastIndexOf(`${name}=`, match.index) < 0) pending.add(name);
		}
	};
	collect(text);
	for (let index = entries.length - 1; index >= 0 && pending.size; index--) {
		const entry = entries[index];
		if (entry.label !== "tool bash call" || !entry.text.includes("=")) continue;
		let command: string | undefined;
		const fragments: string[] = [];
		for (const name of pending) {
			const needle = `${name}=`;
			if (!entry.text.includes(needle)) continue;
			if (command === undefined) {
				const args: unknown = JSON.parse(entry.text);
				if (!isRecord(args) || typeof args.command !== "string") break;
				command = args.command;
			}
			const at = command.lastIndexOf(needle);
			if (at < 0) continue;
			pending.delete(name);
			yield [index, needle];
			if (remaining) fragments.push(command.slice(at + needle.length, at + 200));
		}
		for (const fragment of fragments) collect(fragment);
	}
}

/** Restore earlier references and first mentions of targets that fell out of the transcript. */
function firstMentions(
	kept: ReadonlyMap<number, AutoReviewTranscriptEntry>,
	entries: readonly AutoReviewTranscriptEntry[],
	{ toolName, args }: AutoReviewAction,
	redact: (text: string) => string,
	window: number | undefined,
): [number, AutoReviewTranscriptEntry][] {
	const mentions: [number, AutoReviewTranscriptEntry][] = [];
	const missing = new Set<string>();
	let room = FIRST_MENTIONS_BUDGET_CHARS * windowScale(window);
	const show = (index: number, needle: string, last = false): boolean => {
		const entry = entries[index];
		const clean = maskedText(entry, redact);
		const at = last ? clean.lastIndexOf(needle) : clean.indexOf(needle);
		if (at < 0) return true;
		const from = Math.max(0, at - MENTION_CHARS / 2);
		const text = clean.slice(from, from + MENTION_CHARS);
		room -= text.length;
		if (room < 0) return false;
		mentions.push([index, { ...entry, label: sanitizeText(redact(entry.label)), text }]);
		return true;
	};
	const variables = new Set<string>();
	if (toolName === "bash" && isRecord(args) && typeof args.command === "string" && args.command.includes("$")) {
		for (const [index, needle] of earlierReferences(args.command, entries, variables)) {
			const visible = kept.get(index)?.text;
			if (visible?.includes(needle) && entries[index].text.length <= TOOL_ENTRY_MAX_CHARS * windowScale(window))
				continue;
			if (mentions.some(([at, { text }]) => at === index && text.includes(needle))) continue;
			if (!show(index, needle, true)) return mentions;
		}
	}
	let lookups = variables.size;
	for (const name of actionNames(args)) {
		if (variables.has(name)) continue;
		if (lookups++ >= MAX_NAMES) break;
		for (const candidate of nameAndParents(name)) {
			if (missing.has(candidate)) continue;
			if (mentions.some(([, { text }]) => text.includes(candidate))) break;
			const index = entries.findIndex(entry => entry.text.includes(candidate));
			if (index < 0) {
				missing.add(candidate);
				continue;
			}
			if (kept.get(index)?.text.includes(candidate)) break;
			if (!show(index, candidate)) return mentions;
			break;
		}
	}
	return mentions;
}

const renderEntries = (entries: Iterable<readonly [number, AutoReviewTranscriptEntry]>): string =>
	Array.from(entries, ([index, { author, label, text }]) =>
		JSON.stringify({ author, index: index + 1, label, text }),
	).join("\n");

/** What a subagent spawned from this session inherits; a subagent hands on what it inherited itself. */
export function autoReviewDelegation(sources: AutoReviewContextSources): AutoReviewDelegation {
	if (sources.subagent) return sources.delegation ?? { entries: [] };
	const conversation = readConversation(sources);
	const entries = [...standingEntries(sources), ...conversation.entries];
	// "Yes" authorizes nothing without the text it answers.
	const answered = entries.filter((entry, index) => {
		if (isTrusted(entry)) return true;
		const next = entries[index + 1];
		return entry.label === "assistant" && next !== undefined && next.author === "user";
	});
	return {
		entries: [...selectEntries(answered, sources.redact, sources.reviewerWindow).values()],
		readCheckpoint: readCheckpoint(sources.entries, sources.operatorInstructions),
		epoch: conversation.epoch,
	};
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

function plannedAction(
	action: AutoReviewAction,
	{ redact, reviewerWindow, mountedCommands }: AutoReviewContextSources,
): string {
	const clean = (text: string): string => sanitizeText(redact(text));
	const args = deepWalkStrings(action.args ?? null, clean);
	const json = JSON.stringify(args);
	const max = ACTION_MAX_CHARS * windowScale(reviewerWindow);
	const existing = action.targets.filter(target => fs.existsSync(target));
	// Provide registry facts only; neither the shell dispatch nor the effects of a command are inferred here.
	const names =
		action.toolName === "bash" && json.length <= max && isRecord(args) && typeof args.command === "string"
			? mountedCommands?.()
					.filter(name => json.includes(name))
					.slice(0, MAX_NAMES)
			: undefined;
	return JSON.stringify(
		{
			tool: clean(action.toolName),
			cwd: clean(action.cwd),
			...(action.targets.length ? { writes: action.targets.map(clean) } : {}),
			...(existing.length ? { already_exist: existing.map(clean) } : {}),
			...(action.reason ? { approval_reason: clean(action.reason) } : {}),
			omp_mounted_commands: names?.length ? names.map(clean) : undefined,
			...(json.length <= max ? { arguments: args } : { arguments_preview: clip(json, max) }),
		},
		null,
		2,
	);
}

export function buildAutoReviewInput(sources: AutoReviewContextSources, action: AutoReviewAction): AutoReviewInput {
	const { redact, subagent, reviewerWindow } = sources;
	const conversation = readConversation(sources, action.toolCallId);
	const inherited = subagent ? (sources.delegation?.entries ?? []) : standingEntries(sources);
	const entries = [...inherited, ...conversation.entries];
	const kept = selectEntries(entries, redact, reviewerWindow);
	const context = prompt.render(reviewTemplate, {
		helperNote: subagent ? helperNote.trim() : undefined,
		transcript: renderEntries(kept),
		omitted: kept.size < entries.length,
		mentions: renderEntries(firstMentions(kept, entries, action, redact, reviewerWindow)),
		action: plannedAction(action, sources),
		blockRules: autoReviewOperator.block
			.get(sources.settings)
			.map(rule => `- ${sanitizeText(redact(rule))}`)
			.join("\n"),
	});
	return {
		key: stableStringifyJson([action.toolName, action.tier, action.cwd, action.args, action.targets, action.details]),
		epoch: conversation.epoch,
		lastWrite: conversation.lastWrite,
		// A rewrite can leave the visible excerpt unchanged once it ages out of recent history.
		evidence: new Bun.CryptoHasher("sha256").update(conversation.lastWrite).update(context).digest("hex"),
		summary: actionSummary(action, redact),
		context,
	};
}
