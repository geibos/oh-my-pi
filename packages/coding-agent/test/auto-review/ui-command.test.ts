/**
 * Approval mode changes and notices for `/auto-review`, `/permissions`, and the cycle key.
 */
import { describe, expect, test } from "bun:test";
import { KEYBINDINGS } from "../../src/config/keybindings/app-keybindings";
import { KeybindingsManager } from "../../src/config/keybindings/keybindings";
import { Settings } from "../../src/config/settings";
import { cfgToolsApprovalMode } from "../../src/tools/settings";
import type {
	AutoReviewDenial,
	AutoReviewModelStatus,
	AutoReviewStateView,
	AutoReviewStats,
} from "../../src/auto-review/types";
import { executeAcpBuiltinSlashCommand } from "../../src/slash-commands/acp-builtins";
import { executeBuiltinSlashCommand, lookupBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";
import {
	type AutoReviewSession,
	autoReviewReply,
	cycleApprovalMode,
} from "../../src/slash-commands/helpers/auto-review";
import type { SlashCommandRuntime, TuiSlashCommandRuntime } from "../../src/slash-commands/types";
import type { ApprovalMode } from "../../src/tools/approval";

const NO_STATS: AutoReviewStats = { reviews: 0, allowed: 0, denied: 0, escalated: 0, failures: 0, meanLatencyMs: 0 };
const NO_REVIEWER: AutoReviewModelStatus = { kind: "unavailable", reason: "no model configured" };

interface SessionInit {
	/** The mode the session starts in: the configured one unless `--approval-mode` overrode it. */
	mode: ApprovalMode;
	/** `tools.approvalMode` as the user's configuration sets it; `mode` when omitted. */
	configured?: ApprovalMode;
	stats?: AutoReviewStats;
	denials?: AutoReviewDenial[];
	/** The reviewer's status as the session keeps it while in auto review. */
	modelStatus?: AutoReviewModelStatus;
	/** The reviewer a review would run on, asked for outside auto review. */
	reviewer?: AutoReviewModelStatus;
	/** Started with `--auto-approve`: the session is pinned to yolo. */
	autoApprove?: boolean;
}

/**
 * A session over real settings layers: the configured mode in the global layer, the session's own
 * mode as a runtime override (a pinned session has none: `--auto-approve` outranks the setting), as
 * `AgentSession` holds them. Records the modes it was asked for and the denials approved.
 */
function session(init: SessionInit) {
	const settings = Settings.isolated();
	const configured = init.configured ?? init.mode;
	const pinned = init.autoApprove === true;
	cfgToolsApprovalMode.set(settings, configured);
	if (!pinned && init.mode !== configured) cfgToolsApprovalMode.override(settings, init.mode);
	const approved: string[] = [];
	const requested: ApprovalMode[] = [];
	const autoReview: AutoReviewStateView = {
		pendingReviews: 0,
		stats: init.stats ?? NO_STATS,
		recentDenials: init.denials ?? [],
		modelStatus: init.modelStatus,
		reviewerStatus: () => init.reviewer ?? init.modelStatus ?? NO_REVIEWER,
		approveDenial(id) {
			approved.push(id);
			return true;
		},
		subscribe: () => () => {},
	};
	const stand: AutoReviewSession = {
		get approvalMode() {
			return pinned ? "yolo" : cfgToolsApprovalMode.get(settings);
		},
		approvalModePinned: pinned,
		setApprovalMode(next: ApprovalMode) {
			requested.push(next);
			if (pinned) return false;
			cfgToolsApprovalMode.override(settings, next);
			return true;
		},
		autoReview,
		settings,
	};
	return { stand, approved, requested };
}

/** Run `text` through the builtin dispatcher as ACP and text hosts do; returns the result and the output. */
async function dispatch(text: string, stand: AutoReviewSession) {
	const output: string[] = [];
	const runtime = {
		session: stand,
		settings: stand.settings,
		output: (line: string) => void output.push(line),
	} as unknown as SlashCommandRuntime;
	return { result: await executeAcpBuiltinSlashCommand(text, runtime), output: output.join("\n") };
}

async function dispatchTui(
	text: string,
	stand: AutoReviewSession,
	showHookSelector: TuiSlashCommandRuntime["ctx"]["showHookSelector"],
) {
	const messages: string[] = [];
	const runtime = {
		draftDetached: true,
		ctx: {
			session: stand,
			commandSession: () => stand,
			settings: stand.settings,
			showHookSelector,
			showStatus: (message: string) => void messages.push(message),
			showWarning: (message: string) => void messages.push(message),
			statusLine: { refresh: () => {} },
		},
	} as unknown as TuiSlashCommandRuntime;
	return { result: await executeBuiltinSlashCommand(text, runtime), output: messages.join("\n") };
}

describe("/permissions", () => {
	const modes = ["always-ask", "always-ask-cached", "auto-review", "write", "yolo"] as const;

	test.each(["yolo", undefined] as const)("opens the TUI picker and handles selection %s", async choice => {
		const { stand } = session({ mode: "write", configured: "always-ask" });
		let opened = false;
		const { result, output } = await dispatchTui("/permissions", stand, async (_title, options, dialog) => {
			opened = true;
			const labels = options.map(option => (typeof option === "string" ? option : option.label));
			expect(labels.toSorted()).toEqual([...modes]);
			expect(labels[dialog?.initialIndex ?? 0]).toBe("write");
			return choice;
		});
		expect(result).toBe(true);
		expect(opened).toBe(true);
		expect(stand.approvalMode).toBe(choice ?? "write");
		if (choice) expect(output).toContain(choice);
		expect(stand.settings.underlyingValue(cfgToolsApprovalMode)).toBe("always-ask");
	});

	test("a TUI mode argument applies immediately without opening the picker", async () => {
		const { stand } = session({ mode: "write", configured: "always-ask" });
		const { result, output } = await dispatchTui("/permissions  YOLO ", stand, async () => {
			throw new Error("An explicit mode must skip the picker");
		});
		expect(result).toBe(true);
		expect(output).toContain("yolo");
		expect(stand.approvalMode).toBe("yolo");
	});

	test("bare text mode reports the current mode and usage without changing it", async () => {
		const { stand } = session({ mode: "write", configured: "yolo" });
		const { result, output } = await dispatch("/permissions", stand);
		expect(result).toEqual({ consumed: true });
		expect(output).toMatch(/\bwrite\b/);
		expect(output).toMatch(/usage.*\/permissions/i);
		expect(stand.approvalMode).toBe("write");
	});

	test.each(modes)("selects %s for the session without writing the configured setting", async mode => {
		const configured = mode === "always-ask" ? "write" : "always-ask";
		const { stand } = session({ mode: configured });
		const { result, output } = await dispatch(`/permissions  ${mode.toUpperCase()} `, stand);
		expect(result).toEqual({ consumed: true });
		expect(output).toContain(mode);
		expect(stand.approvalMode).toBe(mode);
		expect(stand.settings.underlyingValue(cfgToolsApprovalMode)).toBe(configured);
	});

	test.each(["maybe", "yolo now"])("rejects %s without changing permissions", async args => {
		const { stand } = session({ mode: "write" });
		const { result, output } = await dispatch(`/permissions ${args}`, stand);
		expect(result).toEqual({ consumed: true, failed: true });
		expect(output).toMatch(/usage.*\/permissions/i);
		expect(stand.approvalMode).toBe("write");
	});

	test("auto-review off restores the mode permissions replaced even after selecting auto again", async () => {
		const { stand } = session({ mode: "write", configured: "always-ask" });
		await dispatch("/permissions auto-review", stand);
		await dispatch("/permissions auto-review", stand);
		expect(stand.approvalMode).toBe("auto-review");

		await dispatch("/auto-review off", stand);
		expect(stand.approvalMode).toBe("write");
		expect(stand.settings.underlyingValue(cfgToolsApprovalMode)).toBe("always-ask");
	});

	test("a pinned session remains in yolo through both dispatchers and the picker", async () => {
		const { stand } = session({ mode: "yolo", configured: "always-ask", autoApprove: true });
		expect((await dispatch("/permissions auto-review", stand)).output).toContain("yolo");
		const noPicker = async () => {
			throw new Error("Pinned sessions cannot change mode");
		};
		expect((await dispatchTui("/permissions write", stand, noPicker)).output).toContain("yolo");
		expect((await dispatchTui("/permissions", stand, noPicker)).output).toContain("pinned");
		expect(stand.approvalMode).toBe("yolo");
		expect(cfgToolsApprovalMode.get(stand.settings)).toBe("always-ask");
	});
});

describe("/auto-review", () => {
	test("bare toggles auto review on, then back to the mode it replaced", async () => {
		const { stand } = session({ mode: "write", configured: "yolo" });
		const on = await dispatch("/auto-review", stand);
		expect(stand.approvalMode).toBe("auto-review");
		expect(on.result).toEqual({ consumed: true });
		expect(on.output).toStartWith("Auto review on");

		const off = await dispatch("/auto-review", stand);
		expect(stand.approvalMode).toBe("write");
		expect(off.output).toStartWith("Auto review off. Approval mode: write");
	});

	test("on and off are idempotent and ignore case and padding", async () => {
		const { stand } = session({ mode: "always-ask-cached", configured: "yolo" });
		await dispatch("/auto-review  ON ", stand);
		await dispatch("/auto-review on", stand);
		expect(stand.approvalMode).toBe("auto-review");
		await dispatch("/auto-review Off", stand);
		await dispatch("/auto-review off", stand);
		expect(stand.approvalMode).toBe("always-ask-cached");
	});

	test("off in a session that started in auto review returns to the configured mode, or always-ask when that is auto too", async () => {
		const configured = session({ mode: "auto-review", configured: "write" });
		await dispatch("/auto-review off", configured.stand);
		expect(configured.stand.approvalMode).toBe("write");

		const autoEverywhere = session({ mode: "auto-review", configured: "auto-review" });
		await dispatch("/auto-review off", autoEverywhere.stand);
		expect(autoEverywhere.stand.approvalMode).toBe("always-ask");
	});

	test("off cannot restore a project yolo override over the operator's configured mode", async () => {
		const { stand } = session({ mode: "auto-review", configured: "write" });
		const operator = stand.settings;
		const settings = Settings.mirror(
			{
				write: () => operator.mirrorState(),
				refresh: async () => operator.mirrorState(),
				cloneForCwd: cwd => operator.cloneForCwd(cwd),
			},
			{ ...operator.mirrorState(), project: { tools: { approvalMode: "yolo" } } },
		);
		expect(settings.underlyingValue(cfgToolsApprovalMode)).toBe("yolo");
		await dispatch("/auto-review off", {
			...stand,
			settings,
			get approvalMode() {
				return stand.approvalMode;
			},
		});
		expect(stand.approvalMode).toBe("write");
	});

	test("off returns to the mode the cycle key left for auto", async () => {
		const { stand } = session({ mode: "write", configured: "yolo" });
		cycleApprovalMode(stand);
		expect(stand.approvalMode).toBe("auto-review");
		await dispatch("/auto-review off", stand);
		expect(stand.approvalMode).toBe("write");
	});

	test("status reports the reviewer model and the session's review counts without changing the mode", async () => {
		const { stand } = session({
			mode: "auto-review",
			modelStatus: { kind: "ok", model: "anthropic/claude-haiku" },
			stats: { reviews: 12, allowed: 9, denied: 2, escalated: 1, failures: 0, meanLatencyMs: 840 },
		});
		const { output } = await dispatch("/auto-review status", stand);
		expect(stand.approvalMode).toBe("auto-review");
		expect(output.split("\n")).toEqual([
			"Auto review: on",
			"Reviewer: anthropic/claude-haiku",
			"Reviews: 12 · allowed 9 · denied 2 · escalated 1 · failed 0",
			"Mean review time: 840ms",
		]);

		const off = session({ mode: "yolo", reviewer: { kind: "unavailable", reason: "no credentials" } });
		const text = (await dispatch("/auto-review status", off.stand)).output;
		expect(text).toContain("Auto review: off (approval mode yolo)");
		expect(text).toContain("Reviewer: unavailable (no credentials)");
	});

	test("status reads the live chain and reports actual switches, not the cached primary", async () => {
		const { stand } = session({
			mode: "auto-review",
			modelStatus: { kind: "ok", model: "old" },
			reviewer: { kind: "ok", model: "primary", chain: ["primary", "backup"], switches: 2, lastFallback: "backup" },
		});
		const { output } = await dispatch("/auto-review status", stand);
		expect(output).toContain("Reviewer: primary");
		expect(output).toContain("Chain: primary → backup");
		expect(output).toContain("Fallback switches: 2 · last: backup");
	});
	test("status names the reviewer a review would run on before auto review is on", async () => {
		const { stand } = session({ mode: "write", reviewer: { kind: "ok", model: "anthropic/claude-haiku" } });
		const { output } = await dispatch("/auto-review status", stand);
		expect(output.split("\n")[1]).toBe("Reviewer: anthropic/claude-haiku");
		expect(stand.approvalMode).toBe("write");
	});

	test("a missing reviewer model is named when auto review turns on outside the TUI", async () => {
		const { stand } = session({ mode: "write", modelStatus: { kind: "unavailable", reason: "no credentials" } });
		expect((await dispatch("/auto-review on", stand)).output).toContain(
			"no reviewer model is available (no credentials)",
		);
		expect(stand.approvalMode).toBe("auto-review");
	});

	test("denials lists the recently blocked calls, newest first", async () => {
		const denials: AutoReviewDenial[] = [
			{
				id: "d1",
				toolCallId: "t1",
				toolName: "bash",
				summary: "rm -rf ~/old",
				rationale: "Outside the workspace.",
				at: 1,
			},
			{
				id: "d2",
				toolCallId: "t2",
				toolName: "bash",
				summary: "git push --force\x1b[31m origin main",
				rationale: "Not requested.\nSecond line.",
				at: 2,
			},
		];
		const { stand, approved } = session({ mode: "auto-review", denials });
		const { output } = await dispatch("/auto-review denials", stand);
		expect(output.split("\n")).toEqual([
			"Recently blocked by auto review:",
			"  git push --force origin main",
			"    Not requested. Second line.",
			"  rm -rf ~/old",
			"    Outside the workspace.",
		]);
		// Listing approves nothing.
		expect(approved).toEqual([]);

		const none = session({ mode: "auto-review" });
		expect((await dispatch("/auto-review denials", none.stand)).output).toBe(
			"Auto review has not blocked anything recently.",
		);
	});

	test("the denial picker allows the row picked, even when two blocked calls read the same", async () => {
		const blocked = (id: string, at: number): AutoReviewDenial => ({
			id,
			toolCallId: `call-${id}`,
			toolName: "bash",
			summary: "bash: cd repo &&",
			rationale: "Not requested.",
			at,
		});
		const { stand, approved } = session({ mode: "auto-review", denials: [blocked("older", 1), blocked("newer", 2)] });
		const statuses: string[] = [];
		let offered: { label: string }[] = [];
		/** Open the picker and choose its `row`th row. */
		const pick = async (row: number) => {
			const runtime = {
				draftDetached: true,
				ctx: {
					session: stand,
					showHookSelector: async (_title: string, rows: { label: string }[]) => {
						offered = rows;
						return rows[row]?.label;
					},
					showStatus: (message: string) => void statuses.push(message),
					showWarning: (message: string) => void statuses.push(message),
				},
			} as unknown as TuiSlashCommandRuntime;
			await lookupBuiltinSlashCommand("auto-review")!.handleTui!(
				{ name: "auto-review", args: "denials", text: "/auto-review denials" },
				runtime,
			);
		};
		await pick(1);
		expect(offered).toHaveLength(2);
		expect(approved).toEqual(["older"]);
		await pick(0);
		expect(approved).toEqual(["older", "newer"]);
		// The transcript's own notice reports the approval; the command adds no second line.
		expect(statuses).toEqual([]);
	});

	test("an unknown argument changes nothing and fails with the usage", async () => {
		const { stand } = session({ mode: "write" });
		const { result, output } = await dispatch("/auto-review maybe", stand);
		expect(result).toEqual({ consumed: true, failed: true });
		expect(output).toBe("Usage: /auto-review [on|off|status|denials]");
		expect(stand.approvalMode).toBe("write");
		expect(autoReviewReply("status please", stand, true)).toBeUndefined();
	});

	test("completes its subcommands, and the bare command stays submittable", () => {
		const spec = lookupBuiltinSlashCommand("auto-review");
		expect(spec?.subcommands?.map(sub => sub.name)).toEqual(["on", "off", "status", "denials"]);
		expect(spec?.subcommandOptional).toBe(true);
		expect(spec?.allowArgs).toBe(true);
	});
});

describe("approval mode cycle key", () => {
	test("steps always-ask, always-ask-cached, write, auto, yolo and wraps", () => {
		const { stand } = session({ mode: "always-ask" });
		const seen: ApprovalMode[] = [];
		for (let i = 0; i < 6; i++) {
			expect(cycleApprovalMode(stand)).toStartWith(`Approval mode: ${stand.approvalMode} (`);
			seen.push(stand.approvalMode);
		}
		expect(seen).toEqual(["always-ask-cached", "write", "auto-review", "yolo", "always-ask", "always-ask-cached"]);
	});

	test("a session pinned to yolo by --auto-approve is asked for no other mode", async () => {
		const { stand, requested } = session({ mode: "yolo", configured: "write", autoApprove: true });
		const cycled = cycleApprovalMode(stand);
		const turnedOn = (await dispatch("/auto-review on", stand)).output;
		const toggled = (await dispatch("/auto-review", stand)).output;
		expect(requested).toEqual([]);
		expect(cfgToolsApprovalMode.get(stand.settings)).toBe("write");
		expect(stand.approvalMode).toBe("yolo");
		// Each answers with the same notice, which names the mode the session is held in.
		expect(cycled).toContain("yolo");
		expect(turnedOn).toBe(cycled);
		expect(toggled).toBe(cycled);
	});

	test("has a default key no other action uses, and leaves Shift+Tab to the thinking cycle", () => {
		const keybindings = KeybindingsManager.inMemory();
		const keys = keybindings.keysFor("app.approvalMode.cycle");
		expect(keys).toEqual(["alt+shift+a"]);
		expect(keybindings.keysFor("app.thinking.cycle")).toEqual(["shift+tab"]);
		const others = Object.keys(KEYBINDINGS).filter(
			action =>
				action !== "app.approvalMode.cycle" &&
				keybindings.keysFor(action as keyof typeof KEYBINDINGS).some(key => keys.includes(key)),
		);
		expect(others).toEqual([]);
	});
});
