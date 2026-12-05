# Blocking spend counts in the parent session: one `pi.appendUsage` entry per settled run

> [ZH] blocking 子进程跑在自己的会话里（`pi --mode json -p --no-session`），它的 token 与成本从不进入父会话：footer 成本、`/session` 统计与 per-model 分解都把它当 0，于是「全部委派」的会话看起来几乎没花钱。pi 1.8.0 的 `pi.appendUsage(record)` 正是为「会话自身消息不携带的用量」而加。本 ADR 定的是**记账接缝**与**哪些开销仍然不计**。

A blocking child is a separate pi process with `--no-session`: its tokens bill against the configured provider, but the parent session's messages never see them. Before pi 1.8.0 the extension had no channel to report spend it did not itself carry, so the parent's footer cost, session stats and the per-model breakdown in `/session` counted a delegated session as if it had spent nothing.

`pi.appendUsage(record)` (pi 1.8.0, `docs/extensions.md`) records usage the session's own messages do not carry: entries stay out of the transcript and out of LLM context, while the footer cost, session stats and the `/session` per-model breakdown count them. `kind` names the source, `note` optionally qualifies it.

## Decision

The accounting seam is **the run**, not the tool call: `runBlockingPlan`'s `onRunUsage(parts, agent)` fires once per settled run — success, tool error, or abort — and the extension turns each part into `pi.appendUsage({ kind: "subagent", ...part, note: agent })`.

- **Parts come from the child's messages, not from the aggregate.** `SingleResult.usage` (`UsageStats`) is folded per run: a single assistant message's `Usage` (input/output/cache/reasoning breakdown, `cost.totalFromProvider`) cannot be reconstructed from it. `usageParts()` therefore selects the assistant messages that carry `provider`, `model` and `usage`, in message order.
- **`provider`/`model` are the child's own, not the dispatch pin.** They name what actually billed; `result.model` stays a display value (it carries the dispatch intent, including the pre-clamp level context).
- **Failed and aborted runs count.** A tool-error run has already billed; an aborted run reports what it already spent. Reporting at the tool boundary (reading `details.results` after the plan settles) would silently drop both.
- **`note` is the role name**, matching the documented example in `docs/extensions.md`, and the only per-run attribution the `/session` breakdown can show.
- **`kind` is always `subagent`**, so both channels share one source label when the research channel adopts the same seam.
- **Accounting never fails a run.** The extension swallows a throw from `pi.appendUsage`, the same stance the run registry already takes for its own bookkeeping: a session that tore down mid-run must not turn a finished run into a tool error.

## Considered options

- **Report at the tool boundary from `details.results`.** Simplest, but tool-error and aborted runs lose their spend exactly when a user most wants to know it, and a failing chain step would drop the spend of every earlier step.
- **Reconstruct `Usage` from `UsageStats`.** Impossible without inventing the per-message split and the provider-cost provenance flag.
- **Correct the parent's own totals by patching the footer.** No pi API allows it, and it would diverge from `/session` and the persisted session file.

## Consequences

- Footer cost, session stats and the `/session` per-model totals now include blocking subagent spend. This is a behavior change by design: the numbers grow.
- Usage entries do not enter the transcript and are not part of LLM context; nothing about a run's rendering or status semantics changes, and the registry's `UsageStats` aggregate stays the display value.
- **Research runs stay uncounted**: the research channel's child sessions expose no per-message usage to this extension. Wiring the same seam there is a separate change.
- pi versions before 1.8.0 have no `pi.appendUsage`. The extension's pi requirement moves with the pinned devDependency (1.8.0); no runtime fallback branch.
- Tests: `src/blocking-protocol.test.ts` pins `usageParts` (one part per billable assistant message, message order preserved, non-billable messages skipped); `src/blocking-runner.test.ts` pins the seam (one report per settled run rather than per progress event, a report per parallel task, and a thrown run still reporting what it billed). The `pi.appendUsage` call itself lives in `extensions/subagent.ts`, which has no test harness — `src/ext-check.test.ts` guards only that the file parses.
