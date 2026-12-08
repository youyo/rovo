import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAgentTestOverrides } from "../../src/agent/deps";
import {
  call,
  clearAgentFixtures,
  makeSpec,
  newFixture,
  report,
  waitForTerminal,
} from "./support/agent-fixture";

// agents 0.30 から PiHarness は Harness.open に onWake を渡すよう求める（渡さないと Pi のタイマーが DO をメモリに留め、
// 開くたびに警告を出す）。AgentDO は instrument で options を包んで onWake を渡す。

afterEach(async () => {
  await clearAgentFixtures();
  clearAgentTestOverrides();
  vi.restoreAllMocks();
});

describe("Pi の Harness に onWake を渡す", () => {
  it("タスクを通しで動かしても、PiHarness の「onWake を渡していない」警告が出ない", async () => {
    const warn = vi.spyOn(console, "warn");
    const name = "pi-wake-wired";
    const fx = newFixture(name, [call("write_note", { text: "x" }), report()]);
    await fx.stub.start(makeSpec(name));
    expect(await waitForTerminal(fx)).toBe("completed");
    const messages = warn.mock.calls.map((c) => String(c[0]));
    expect(messages.filter((m) => m.includes("did not pass onWake"))).toEqual([]);
  });
});
