import { test } from "node:test";
import assert from "node:assert/strict";
import { createResultAccumulator, escalateKill, usageParts, type SingleResult } from "./blocking-protocol.ts";

function assistantEvent(text: string, overrides: Record<string, unknown> = {}) {
  return {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      ...overrides,
    },
  };
}

function usageEvent(text: string, usage: Record<string, unknown>) {
  return assistantEvent(text, { usage });
}

test("accumulator buffers a JSON line split across stdout chunks", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  const line = JSON.stringify(assistantEvent("hello"));
  acc.onStdout(line.slice(0, 12));
  acc.onStdout(line.slice(12));
  const r = acc.finish();
  assert.equal(r.messages.length, 1);
  const first = r.messages[0] as unknown as { content: Array<{ text: string }> };
  assert.equal(first.content[0].text, "hello");
});

test("accumulator handles multiple lines in one chunk and across chunks", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  const l1 = JSON.stringify(assistantEvent("one"));
  const l2 = JSON.stringify(assistantEvent("two"));
  acc.onStdout(`${l1}\n`);
  acc.onStdout(`${l2}\n`);
  const r = acc.finish();
  assert.equal(r.messages.length, 2);
});

test("accumulator accumulates usage across assistant message_ends (add fields, last-wins contextTokens)", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  acc.onStdout(
    JSON.stringify(
      usageEvent("a", { input: 10, output: 20, cacheRead: 1, cacheWrite: 2, cost: { total: 0.5, totalFromProvider: true }, totalTokens: 100 }),
    ) + "\n",
  );
  acc.onStdout(
    JSON.stringify(
      usageEvent("b", { input: 30, output: 40, cacheRead: 3, cacheWrite: 4, cost: { total: 0.7, totalFromProvider: true }, totalTokens: 300 }),
    ) + "\n",
  );
  const r = acc.finish();
  assert.equal(r.usage.turns, 2);
  assert.equal(r.usage.input, 40);
  assert.equal(r.usage.output, 60);
  assert.equal(r.usage.cacheRead, 4);
  assert.equal(r.usage.cacheWrite, 6);
  assert.equal(r.usage.cost, 1.2);
  assert.equal(r.usage.costFromProvider, true, "every part billed");
  assert.equal(r.usage.contextTokens, 300, "contextTokens is last-wins, not accumulated");
});

test("combined cost is an estimate when any part is one", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  acc.onStdout(
    JSON.stringify(usageEvent("a", { input: 1, output: 1, cost: { total: 0.5, totalFromProvider: true } })) + "\n",
  );
  acc.onStdout(JSON.stringify(usageEvent("b", { input: 1, output: 1, cost: { total: 0.7 } })) + "\n");
  const r = acc.finish();
  assert.equal(r.usage.cost, 1.2);
  assert.equal(r.usage.costFromProvider, false, "one estimate part marks the whole run as an estimate");
});

test("accumulator tolerates assistant messages without usage (no crash, no accounting)", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  acc.onStdout(JSON.stringify(assistantEvent("plain")));
  const r = acc.finish();
  assert.equal(r.usage.turns, 1);
  assert.equal(r.usage.input, 0);
  assert.equal(r.usage.costFromProvider, undefined, "no usage part leaves provenance unknown");
});

test("accumulator captures model, stopReason, and errorMessage from assistant messages", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  acc.onStdout(JSON.stringify(assistantEvent("m1", { model: "prov/m1", stopReason: "stop" })) + "\n");
  acc.onStdout(JSON.stringify(assistantEvent("m2", { model: "prov/m2", stopReason: "error", errorMessage: "boom" })) + "\n");
  const r = acc.finish();
  assert.equal(r.model, "prov/m1", "first model wins");
  assert.equal(r.stopReason, "error", "stopReason is last-wins");
  assert.equal(r.errorMessage, "boom");
});

test("accumulator pre-sets the dispatch model and thinking level, and message models cannot override the pin", () => {
  const acc = createResultAccumulator({
    agent: "a",
    agentSource: "embedded",
    task: "t",
    model: "sensenova/deepseek-flash",
    thinkingLevel: "medium",
  });
  acc.onStdout(JSON.stringify(assistantEvent("hi", { model: "other/model" })) + "\n");
  const r = acc.finish();
  assert.equal(r.model, "sensenova/deepseek-flash", "the dispatch pin wins over the child's reported model");
  assert.equal(r.thinkingLevel, "medium", "the adapter's resolved thinking level rides the result");
});

test("usageParts keeps one billable record per assistant message, in message order", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  const billable = (text: string, usage: Record<string, unknown>) =>
    JSON.stringify(assistantEvent(text, { provider: "openai", model: "gpt-x", usage })) + "\n";
  acc.onStdout(billable("a", { input: 10, output: 20, cost: { total: 0.5 } }));
  acc.onStdout(JSON.stringify({ type: "tool_result_end", message: { role: "tool", content: [] } }) + "\n");
  acc.onStdout(billable("b", { input: 1, output: 2, cost: { total: 0.1 } }));
  const parts = usageParts(acc.finish().messages);
  assert.deepEqual(
    parts.map((r) => `${r.provider}/${r.model}`),
    ["openai/gpt-x", "openai/gpt-x"],
    "the tool message is not billable, assistant messages keep their order",
  );
  assert.equal(parts[0].usage.input, 10, "the raw usage rides through uncollapsed");
  assert.equal(parts[0].usage.cost.total, 0.5);
});

test("usageParts skips assistant messages without usage or without a provider", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  acc.onStdout(JSON.stringify(assistantEvent("no provider", { model: "gpt-x", usage: { input: 1, output: 1 } })) + "\n");
  acc.onStdout(JSON.stringify(assistantEvent("no usage", { provider: "openai", model: "gpt-x" })) + "\n");
  assert.deepEqual(usageParts(acc.finish().messages), []);
});

test("accumulator leaves thinkingLevel undefined when the run never pinned a level", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  assert.equal(acc.finish().thinkingLevel, undefined, "undefined is the honest value; the display layer labels it default");
});

test("accumulator appends tool_result_end messages to the transcript", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  acc.onStdout(JSON.stringify(assistantEvent("ask")) + "\n");
  acc.onStdout(JSON.stringify({ type: "tool_result_end", message: { role: "tool", content: [{ type: "text", text: "42" }] } }) + "\n");
  const r = acc.finish();
  assert.equal(r.messages.length, 2);
  const tool = r.messages[1] as unknown as { role: string };
  assert.equal(tool.role, "tool");
});

test("accumulator collects stderr chunks into the result's stderr", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  acc.onStderr("warn one\n");
  acc.onStderr("warn two");
  assert.equal(acc.finish().stderr, "warn one\nwarn two");
});

test("finish processes a trailing pending line without a newline", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  const full = JSON.stringify(assistantEvent("x"));
  acc.onStdout(`${full}\n`);
  acc.onStdout(JSON.stringify(assistantEvent("y")));
  const r = acc.finish();
  assert.equal(r.messages.length, 2);
});

test("accumulator ignores non-JSON stdout lines", () => {
  const acc = createResultAccumulator({ agent: "a", agentSource: "embedded", task: "t" });
  acc.onStdout("not json at all\n");
  acc.onStdout("[brackets]\n");
  const r = acc.finish();
  assert.equal(r.messages.length, 0);
});

test("onProgress fires once per dispatched event with the partial result", () => {
  const seen: SingleResult[] = [];
  const acc = createResultAccumulator({
    agent: "a",
    agentSource: "embedded",
    task: "t",
    onProgress: (partial) => seen.push(partial),
  });
  acc.onStdout(`${JSON.stringify(assistantEvent("a"))}\n${JSON.stringify({ type: "tool_result_end", message: { role: "tool", content: [] } })}\n`);
  assert.equal(seen.length, 2);
  // Progress carries the live accumulating result (same reference as today's
  // emitUpdate), not a per-event snapshot.
  assert.equal(seen[0].messages.length, 2);
  assert.equal(seen[0].usage.turns, 1, "only the one assistant message counted");
  assert.equal(seen[1].messages.length, 2);
});

test("finish returns the assembled result with identity fields and a default exitCode", () => {
  const acc = createResultAccumulator({ agent: "r1", agentSource: "project", task: "the task", step: 3 });
  const r = acc.finish();
  assert.equal(r.agent, "r1");
  assert.equal(r.agentSource, "project");
  assert.equal(r.task, "the task");
  assert.equal(r.step, 3);
  assert.equal(r.exitCode, 0, "exitCode is patched by the caller after close");
});

interface FakeTimer {
  fired?: () => void;
}

function fakeTimerDeps(): {
  setTimer: (fn: () => void) => { unref: () => void };
  clearTimer: (id: unknown) => void;
  timer: FakeTimer;
} {
  const timer: FakeTimer = {};
  const setTimer = (fn: () => void) => {
    timer.fired = fn;
    return { unref: () => {} };
  };
  const clearTimer = () => {
    timer.fired = undefined;
  };
  return { setTimer, clearTimer, timer };
}

test("escalateKill sends SIGTERM on send and fires the SIGKILL backstop at grace", () => {
  const calls: string[] = [];
  const target = { kill: (s: string) => (calls.push(s), true) };
  const { setTimer, timer } = fakeTimerDeps();
  const esc = escalateKill(target, { graceMs: 50, setTimeout: setTimer });
  assert.deepEqual(calls, [], "creation does not kill");
  esc.send();
  assert.deepEqual(calls, ["SIGTERM"]);
  timer.fired?.();
  assert.deepEqual(calls, ["SIGTERM", "SIGKILL"], "a live child that ignores SIGTERM is SIGKILLed after grace");
});

test("dispose cancels the SIGKILL backstop (the process exited within grace)", () => {
  const calls: string[] = [];
  const target = { kill: (s: string) => (calls.push(s), true) };
  const { setTimer, clearTimer, timer } = fakeTimerDeps();
  const esc = escalateKill(target, { graceMs: 50, setTimeout: setTimer, clearTimeout: clearTimer });
  esc.send();
  esc.dispose();
  timer.fired?.();
  assert.deepEqual(calls, ["SIGTERM"], "no SIGKILL after dispose");
});

test("send is idempotent", () => {
  const calls: string[] = [];
  const target = { kill: (s: string) => (calls.push(s), true) };
  const { setTimer } = fakeTimerDeps();
  const esc = escalateKill(target, { graceMs: 50, setTimeout: setTimer });
  esc.send();
  esc.send();
  assert.deepEqual(calls, ["SIGTERM"]);
});

test("escalateKill defaults to a 5000ms grace window with the real timer", () => {
  const calls: string[] = [];
  const target = { kill: (s: string) => (calls.push(s), true) };
  const esc = escalateKill(target);
  esc.send();
  assert.deepEqual(calls, ["SIGTERM"], "real-timer path fires SIGTERM immediately");
});
