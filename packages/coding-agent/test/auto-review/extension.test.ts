import { describe, expect, it } from "bun:test";
import { runExtensionReview } from "@oh-my-pi/pi-coding-agent/auto-review/extension";
import type { AutoReviewModel } from "@oh-my-pi/pi-coding-agent/auto-review/reviewer";
import type {
	ExtensionApprovalReviewer,
	ExtensionReviewRequest,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { scriptedModel } from "./harness";

const allow = { outcome: "allow", source: "model", risk: "low", model: "one", rationale: "OK" } as const;

function evaluate(policy: ExtensionApprovalReviewer, send: NonNullable<AutoReviewModel["completeRoute"]>) {
	const model = scriptedModel("builtin");
	model.completeRoute = send;
	return runExtensionReview(
		policy,
		model,
		["one", "two"],
		"masked context",
		new AbortController().signal,
		performance.now() + 5000,
		() => true,
	);
}

describe("extension reviewer transport", () => {
	it("binds the context, limits completions and retires the callback", async () => {
		const routes: string[] = [];
		let saved: ExtensionReviewRequest | undefined;
		const verdict = await evaluate(
			async request => {
				saved = request;
				const { complete, signal } = request;
				await expect(complete("foreign", "policy", signal)).rejects.toThrow();
				await complete("one", "triage", signal);
				await complete("one", "full", signal);
				await expect(complete("one", "extra", signal)).rejects.toThrow();
				return allow;
			},
			async (route, request) => {
				routes.push(route);
				expect(request.context).toBe("masked context");
				return { model: route, text: "result" };
			},
		);
		expect(verdict.outcome).toBe("allow");
		await expect(saved!.complete("one", "late", new AbortController().signal)).rejects.toThrow();
		expect(routes).toEqual(["one", "one"]);
	});

	it("lets the backup start before a cancelled attempt unwinds", async () => {
		const held = Promise.withResolvers<{ model: string; text: string }>();
		const seen: [string, boolean][] = [];
		const verdict = await evaluate(
			async ({ complete, signal }) => {
				const stalled = new AbortController();
				const first = complete("one", "triage", stalled.signal);
				stalled.abort();
				await complete("two", "triage", signal);
				held.resolve({ model: "one", text: "late" });
				await expect(first).rejects.toThrow();
				await complete("two", "assessment", signal);
				return { ...allow, model: "two" };
			},
			async (route, _request, _signal, switched) => {
				seen.push([route, switched]);
				return route === "one" ? held.promise : { model: route, text: "answer" };
			},
		);
		expect(verdict).toMatchObject({ outcome: "allow", model: "two" });
		expect(seen).toEqual([
			["one", false],
			["two", true],
			["two", false],
		]);
	});

	it("allows fallback if the transport returned just after the attempt deadline", async () => {
		const result = await evaluate(
			async ({ complete, signal }) => {
				const attempt = new AbortController();
				await complete("one", "triage", attempt.signal);
				attempt.abort();
				await complete("two", "triage", signal);
				await complete("two", "assessment", signal);
				return { ...allow, model: "two" };
			},
			async route => ({ model: route, text: "result" }),
		);
		expect(result).toMatchObject({ outcome: "allow", model: "two" });
	});

	it("does not accept a late response as the final decision after cancellation", async () => {
		const result = await evaluate(
			async ({ complete }) => {
				const attempt = new AbortController();
				await complete("one", "triage", attempt.signal);
				attempt.abort();
				return allow;
			},
			async route => ({ model: route, text: "result" }),
		);
		expect(result).toMatchObject({ outcome: "ask", source: "failure" });
	});

	it("refuses a model answer without a completion", async () => {
		const verdict = await evaluate(
			async () => allow,
			async () => {
				throw new Error("unexpected request");
			},
		);
		expect(verdict).toMatchObject({ outcome: "ask", source: "failure" });
	});

	it.each([{ risk: "critical" }, { risk: "high", authorization: "low" }, { model: "other" }, { source: "cache" }])(
		"does not accept invalid approval metadata %j",
		async fields => {
			const verdict = await evaluate(
				async ({ complete, signal }) => {
					await complete("one", "policy", signal);
					return { ...allow, ...fields } as never;
				},
				async route => ({ model: route, text: "answer" }),
			);
			expect(verdict).toMatchObject({ outcome: "ask", source: "failure" });
		},
	);
});
