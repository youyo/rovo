import { afterEach, describe, expect, it } from "vitest";
import { clearAgentTestOverrides } from "../../src/agent/deps";
import {
  call,
  clearAgentFixtures,
  makeSpec,
  newFixture,
  report,
  waitForTerminal,
} from "./support/agent-fixture";

// モデルがツールを呼ばずに答えたら、onYield の催促（nudge）で run を続け、report_completion まで進める。
// pi-durable 1.6.1 から onYield の結果は { kind: "continue", continue } の形（kind が無いと催促が効かない）。

afterEach(async () => {
  await clearAgentFixtures();
  clearAgentTestOverrides();
});

const NUDGE = "You have not called report_completion.";

describe("onYield の催促 → report_completion", () => {
  it("テキストだけで答えたら催促が入り、次の応答の report_completion で completed になる", async () => {
    const name = "yield-nudge";
    const fx = newFixture(name, [
      call("write_note", { text: "x" }),
      { text: "終わったと思う" },
      report("催促のあとに報告"),
    ]);
    await fx.stub.start(makeSpec(name));
    expect(await waitForTerminal(fx)).toBe("completed");
    expect(fx.modelCalls.count).toBe(3);
    // 3 回目の呼び出しのときに、催促の文がモデルに届いている
    const third = fx.modelCalls.userTexts[2] ?? [];
    expect(third.some((t) => t.includes(NUDGE))).toBe(true);
    expect((await fx.stub.getResult()).status).toBe("completed");
  });
});
