import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AutoReviewAction } from "@oh-my-pi/pi-coding-agent/auto-review/context";
import { AutoReviewController, type AutoReviewHost } from "@oh-my-pi/pi-coding-agent/auto-review/controller";
import type {
	AutoReviewAssessment,
	AutoReviewCompletionRequest,
	AutoReviewModel,
} from "@oh-my-pi/pi-coding-agent/auto-review/reviewer";
import type { AutoReviewEvent, AutoReviewModelStatus } from "@oh-my-pi/pi-coding-agent/auto-review/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFormDialogResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";

type Reply = (request: AutoReviewCompletionRequest, signal: AbortSignal) => string | Promise<string>;

export interface ScriptedModel extends AutoReviewModel {
	/** Every completion the reviewer asked for, in order. */
	readonly requests: AutoReviewCompletionRequest[];
}

/** A reviewer model that answers each completion with `reply`; pass an `unavailable` status for no model. */
export function scriptedModel(
	reply: Reply,
	status: AutoReviewModelStatus = { kind: "ok", model: "test/reviewer" },
): ScriptedModel {
	const requests: AutoReviewCompletionRequest[] = [];
	return {
		requests,
		status: () => status,
		async complete(request, signal) {
			requests.push(request);
			return { text: await reply(request, signal), model: "test/reviewer" };
		},
	};
}

/** The reasoned stage's assessment of a routine call, with selected fields overridden. */
export function answer(fields: Partial<AutoReviewAssessment> = {}) {
	return JSON.stringify({
		risk: "low",
		authorization: "low",
		scope: "narrow",
		block: "none",
		rationale: "Routine.",
		...fields,
	} satisfies AutoReviewAssessment);
}

/** Sends every call past the fast pass and answers the reasoned stage with `reasoned`. */
export function reasoning(reasoned: string | (() => string)): Reply {
	return request => (request.stage === "fast" ? "BLOCK" : typeof reasoned === "string" ? reasoned : reasoned());
}

export function userSays(session: SessionManager, text: string): void {
	session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

export function submitForm(
	sessionManager: SessionManager | undefined,
	id: string,
	html: string,
	submission: ExtensionFormDialogResult,
	obfuscate?: (text: string) => string,
) {
	const ask = new AskTool({
		cwd: "/work",
		hasUI: true,
		sessionManager,
		settings: Settings.isolated({ "tools.approvalMode": "auto-review", "ask.notify": "off" }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		obfuscate,
	});
	return ask.execute(id, { html }, undefined, undefined, {
		hasUI: true,
		ui: { formDialog: async () => submission },
	} as unknown as AgentToolContext);
}

/** A pending bash call as the approval gate hands it to the reviewer; `command` fills the arguments and the prompt. */
export function action(overrides: Partial<AutoReviewAction> & { command?: string } = {}): AutoReviewAction {
	const { command = "make deploy", ...rest } = overrides;
	return {
		toolCallId: "call-1",
		toolName: "bash",
		tier: "exec",
		cwd: "/work",
		args: { command },
		details: `Allow tool: bash\nCommand: ${command}`,
		targets: [],
		...rest,
	};
}

export interface TestAutoReview {
	controller: AutoReviewController;
	settings: Settings;
	/** The session the controller's host currently reports; assign another to switch sessions. */
	session: SessionManager;
	events: AutoReviewEvent[];
	/** Notes the controller queued for the agent. */
	told: string[];
}

/** A controller over an in-memory session in auto review. */
export function autoReview(
	model: AutoReviewModel,
	options: { settings?: Record<string, unknown>; host?: Partial<AutoReviewHost> } = {},
): TestAutoReview {
	const settings = Settings.isolated({ "tools.approvalMode": "auto-review", ...options.settings });
	const state: TestAutoReview = {
		controller: undefined as never,
		settings,
		session: SessionManager.inMemory("/work"),
		events: [],
		told: [],
	};
	state.controller = new AutoReviewController({
		settings,
		sessionId: () => state.session.getHeader(),
		approvalMode: () => "auto-review",
		entries: () => state.session.getBranchView(),
		writes: name => ["write", "edit", "ast_edit"].includes(name),
		instructionFiles: () => [],
		subagent: () => false,
		delegation: () => undefined,
		redact: text => text,
		model,
		emit: event => void state.events.push(event),
		tellAgent: text => void state.told.push(text),
		...options.host,
	});
	return state;
}
