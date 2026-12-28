import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AutoReviewAction, AutoReviewTranscriptEntry } from "@oh-my-pi/pi-coding-agent/auto-review/context";
import { AutoReviewController, type AutoReviewHost } from "@oh-my-pi/pi-coding-agent/auto-review/controller";
import type { AutoReviewCompletionRequest, AutoReviewModel } from "@oh-my-pi/pi-coding-agent/auto-review/reviewer";
import { cfgAutoReviewExtension } from "@oh-my-pi/pi-coding-agent/auto-review/settings";
import type { AutoReviewEvent, AutoReviewModelStatus } from "@oh-my-pi/pi-coding-agent/auto-review/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	Extension,
	ExtensionApprovalReviewer,
	ExtensionFormDialogResult,
	ExtensionReviewResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";

type Reply = (request: AutoReviewCompletionRequest, signal: AbortSignal) => string | Promise<string>;

export interface ScriptedModel extends AutoReviewModel {
	/** Every completion the reviewer asked for, in order. */
	readonly requests: AutoReviewCompletionRequest[];
}

/** A reviewer model that answers each completion with `reply`; pass an `unavailable` status for no model. */
export function scriptedModel(
	reply: string | Reply,
	status: AutoReviewModelStatus = { kind: "ok", model: "test/reviewer" },
): ScriptedModel {
	const requests: AutoReviewCompletionRequest[] = [];
	return {
		requests,
		status: () => status,
		async completeRoute(route, request, signal) {
			requests.push(request);
			return { text: typeof reply === "string" ? reply : await reply(request, signal), model: route };
		},
	};
}

type ScriptedVerdict = Omit<Extract<ExtensionReviewResult, { source: "model" }>, "model">;

export function answer(fields: Partial<ScriptedVerdict> = {}): string {
	return JSON.stringify({
		outcome: "allow",
		source: "model",
		risk: "low",
		rationale: "Routine.",
		...fields,
	} satisfies ScriptedVerdict);
}

export function denial(rationale = "No."): string {
	return answer({ outcome: "deny", risk: "high", authorization: "unknown", rationale });
}

export const scriptedPolicyPath = import.meta.path;

/** One completion supplies the verdict verbatim. The host validates it against the answering route. */
export const scriptedReviewer: ExtensionApprovalReviewer = async ({ routes, complete, signal }) => {
	const model = routes[0]!;
	const verdict: ScriptedVerdict = JSON.parse(await complete(model, "", signal));
	return { ...verdict, model };
};

export function testExtension(path: string): Extension {
	return {
		path,
		resolvedPath: path,
		handlers: new Map(),
		tools: new Map(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

export function scriptedExtension(): Extension {
	const extension = testExtension(scriptedPolicyPath);
	extension.approvalReviewer = scriptedReviewer;
	return extension;
}

/** The conversation a reviewer was shown, one entry for each line between the markers. */
export function transcript(context: string): AutoReviewTranscriptEntry[] {
	const lines = context.split("\n");
	return lines
		.slice(lines.indexOf(">>> TRANSCRIPT START") + 1, lines.indexOf(">>> TRANSCRIPT END"))
		.filter(line => line.length > 0)
		.map(line => JSON.parse(line));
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
	const settings =
		options.host?.settings ?? Settings.isolated({ "tools.approvalMode": "auto-review", ...options.settings });
	if (!cfgAutoReviewExtension.isConfigured(settings)) {
		const selection = options.settings?.["autoReview.extension"];
		cfgAutoReviewExtension.override(settings, typeof selection === "string" ? selection : scriptedPolicyPath);
	}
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
		extensionReviewer: path => (path === scriptedPolicyPath ? scriptedReviewer : undefined),
		emit: event => void state.events.push(event),
		tellAgent: text => void state.told.push(text),
		...options.host,
	});
	return state;
}
