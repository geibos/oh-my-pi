/**
 * Auto review on a tool card (`ui/transcript/auto-review`): the mark under a reviewed call's
 * card, and `auto-review-blocked`, the warning-ruled frame of a call the reviewer denied (what was
 * attempted, why it was blocked, and, expanded, how the verdict was reached).
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { AutoReviewBlockedTerm, AutoReviewMark } from "../../transcript/auto-review";
import { frameInner, frameRows, hangingWrap, statusIcon } from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";

/** Rows of a reviewed call's mark: the review under way, or `auto ✓` (with the rationale when expanded). */
export function autoReviewMarkRows(mark: AutoReviewMark, expanded: boolean, cx: PaintContext): string[] {
	const theme = cx.theme;
	if (mark.state === "reviewing") {
		const head = `${statusIcon(cx, "running")} ${theme.fg("accent", "auto")}`;
		return [truncate(`  ${head} ${theme.fg("dim", "reviewing")}`, cx.width)];
	}
	const head = `  ${theme.fg("dim", `auto ${theme.symbols.symbol("status.success")}`)}`;
	if (!expanded || !mark.rationale) return [truncate(head, cx.width)];
	const lead = `${head} `;
	// Continuation rows hang under the rationale's first word.
	return hangingWrap(lead, " ".repeat(visibleWidth(lead)), theme.fg("dim", mark.rationale), cx.width);
}

function paintBlocked(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as unknown as AutoReviewBlockedTerm;
	const theme = cx.theme;
	const expanded = isExpanded(props);
	const detail = term.action.detail ? ` ${theme.fg("muted", term.action.detail)}` : "";
	const action = `${theme.style("toolTitle strong", term.action.label)}${detail}`;
	const lines = [expanded ? action : truncate(action, frameInner(cx.width)), term.rationale];
	if (expanded && term.facts.length > 0) lines.push(theme.fg("dim", term.facts.join(theme.symbols.symbol("sep.dot"))));
	const head = `${statusIcon(cx, "warning")} ${theme.fg("warning", styledText(theme, props.title))}`;
	return { rows: frameRows(theme, cx.width, { head, sections: [{ lines }], border: "warning" }), heading: 1 };
}

defineToolLook("auto-review-blocked", { paint: paintBlocked, margin: true });
