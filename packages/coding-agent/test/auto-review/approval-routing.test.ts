import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, ToolApproval, ToolTier } from "@oh-my-pi/pi-agent-core";
import { type ApprovalMode, resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { approvalTargetKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { isRecord } from "@oh-my-pi/pi-utils";

// Resolution never touches the disk. The directory sits outside the OS temp directory, which `auto` also trusts.
const cwd = path.join(os.homedir(), "pi-auto-review-routing", "work");

function tool(name: string, approval: ToolApproval): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: {} as never,
		approval,
		execute: async () => ({ content: [{ type: "text" as const, text: "executed" }] }),
	};
}

/** A tool that reports `args.paths` as the files it writes, as write and edit do. */
function pathTool(tier: ToolTier): AgentTool {
	return {
		...tool("write", tier),
		approvalCacheTargets: (args: unknown) =>
			isRecord(args) && Array.isArray(args.paths)
				? args.paths.map(target =>
						String(target).includes("://") ? String(target) : approvalTargetKey(cwd, target)!,
					)
				: undefined,
	};
}

const outside = () => path.join(os.homedir(), ".zshrc");

function resolve(
	subject: AgentTool,
	args: unknown = {},
	options: {
		mode?: ApprovalMode;
		policies?: Record<string, unknown>;
		restricted?: string[];
		cwd?: string | null;
	} = {},
) {
	const sessionCwd = options.cwd === null ? undefined : (options.cwd ?? cwd);
	const { policy, source } = resolveApproval(
		subject,
		args,
		options.mode ?? "auto-review",
		options.policies,
		undefined,
		sessionCwd === undefined ? undefined : { restrictedFolders: options.restricted ?? [], cwd: sessionCwd },
	);
	return { policy, source };
}

describe("auto review routing", () => {
	it.each([
		["read", { path: "src/a.ts:10-25" }],
		["read", { path: "local://notes.md;help://read" }],
		["grep", { pattern: "https://example.com", path: "src" }],
		["glob", { pattern: "*.ts" }],
		["ask", {}],
		["todo", {}],
		["bash", { command: "mounted_tool --help" }],
	] as const)("runs a local read-tier %s without review", (name, args) => {
		expect(resolve(tool(name, "read"), args)).toEqual({ policy: "allow", source: "mode" });
	});

	it.each([
		["read", { path: "https://example.com/doc:raw" }],
		["read", { path: "http://127.0.0.1:8123/" }],
		["read", { path: "README.md; www.example.com" }],
		["read", { path: "pr://12" }],
		["read", { path: "mcp://server/data" }],
		["read", { path: "custom://server/data" }],
		["grep", { path: '["src","https:\\/\\/example.com"]' }],
		["ast_grep", { paths: ["src", "https:/example.com"] }],
		["web_search", { query: "private query" }],
		["github", { op: "get_issue" }],
		["external_lookup", { path: "src/a.ts" }],
	] as const)("reviews a remote or unfamiliar read-tier %s", (name, args) => {
		expect(resolve(tool(name, "read"), args)).toEqual({ policy: "prompt", source: "mode" });
	});

	it.each([
		["inside the session directory", () => ["src/a.ts"]],
		["in the OS temp directory", () => [path.join(os.tmpdir(), "scratch", "out.txt")]],
		["at an internal URL", () => ["local://notes.md"]],
		["at several places, all inside", () => ["a.ts", path.join(os.tmpdir(), "b.txt"), "local://c.md"]],
	])("runs a write %s", (_name, paths) => {
		expect(resolve(pathTool("write"), { paths: paths() })).toEqual({ policy: "allow", source: "mode" });
	});

	it.each([
		["outside the session directory", () => [outside()]],
		["that leaves the session directory through ..", () => ["../sibling/a.ts"]],
		["with one target outside", () => ["a.ts", outside()]],
		["that reports no targets", () => undefined],
		["that reports an empty target list", () => []],
	])("sends a write %s to the reviewer", (_name, paths) => {
		expect(resolve(pathTool("write"), { paths: paths() })).toEqual({ policy: "prompt", source: "mode" });
	});

	it("sends a write to the reviewer when the session directory is unknown", () => {
		expect(resolve(pathTool("write"), { paths: ["a.ts"] }, { cwd: null })).toEqual({
			policy: "prompt",
			source: "mode",
		});
	});

	it("sends every exec call to the reviewer, wherever it writes", () => {
		expect(resolve(tool("bash", "exec"))).toEqual({ policy: "prompt", source: "mode" });
		expect(resolve(pathTool("exec"), { paths: ["a.ts"] })).toEqual({ policy: "prompt", source: "mode" });
	});

	it("treats a tool without a declared tier as exec", () => {
		const undeclared = { ...tool("custom", "exec"), approval: undefined };

		expect(resolve(undeclared)).toEqual({ policy: "prompt", source: "mode" });
	});
});

describe("explicit gates in auto review", () => {
	it.each([
		["a user deny", "deny", { policy: "deny", source: "user" }],
		["a user prompt", "prompt", { policy: "prompt", source: "user" }],
		["a user allow", "allow", { policy: "allow", source: "user" }],
	] as const)("keeps %s away from the reviewer", (_name, userPolicy, expected) => {
		expect(resolve(tool("bash", "exec"), {}, { policies: { bash: userPolicy } })).toEqual(expected);
	});

	it.each([
		["deny", { policy: "deny", source: "tool" }],
		["prompt", { policy: "prompt", source: "tool" }],
		["allow", { policy: "allow", source: "tool" }],
	] as const)("keeps a tool's own %s policy away from the reviewer", (policy, expected) => {
		const declared = tool("bash", () => ({ tier: "exec", policy, override: true, reason: "pattern rule" }));

		expect(resolve(declared)).toEqual(expected);
	});

	it("keeps an operator prompt on a read even when the tool would grant itself access", () => {
		const subject = tool("lookup", () => ({ tier: "read", policy: "allow" }));
		expect(resolve(subject, {}, { policies: { lookup: "prompt" } })).toEqual({ policy: "prompt", source: "user" });
	});

	it("asks a person for a write in a restricted folder inside the session directory", () => {
		const restricted = path.join(cwd, "secrets");

		expect(resolve(pathTool("write"), { paths: ["secrets/key.pem"] }, { restricted: [restricted] })).toEqual({
			policy: "prompt",
			source: "restriction",
		});
	});

	it("asks a person for an exec call run from a restricted folder", () => {
		expect(resolve(tool("bash", "exec"), {}, { restricted: [cwd] })).toEqual({
			policy: "prompt",
			source: "restriction",
		});
	});
});

describe("other approval modes", () => {
	it.each(["always-ask", "always-ask-cached", "write", "yolo"] as const)(
		"keeps read-tier web searches ungated in %s",
		mode => {
			expect(resolve(tool("web_search", "read"), { query: "news" }, { mode })).toEqual({
				policy: "allow",
				source: "mode",
			});
		},
	);

	it.each([
		["always-ask", "prompt"],
		["write", "allow"],
		["yolo", "allow"],
	] as const)("%s decides a write by tier alone, wherever it lands", (mode, policy) => {
		for (const paths of [["a.ts"], [outside()]]) {
			expect(resolve(pathTool("write"), { paths }, { mode })).toEqual({ policy, source: "mode" });
		}
	});
});
