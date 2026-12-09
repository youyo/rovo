import { describe, expect, it } from "vitest";
import { harnessWrittenResult } from "../../src/pi/extension";

// pi-durable 1.5.0 から afterTool は、ツールが実行されなかった（または途中で切れた）呼び出しの、Harness が書いたエラーの結果でも
// 呼ばれる（CHANGELOG 1.5.0。tool.js の harnessError の code）。1.3.0 では呼ばれなかったので、tool_end の出方（クライアントの
// task_wait に流れるイベント）を変えないよう、これらの結果では tool_end を出さない。前に beforeTool を通っていない場合もある
// （拒否・解決できない・不正な引数・開始前の abort・開始前に捨てられた呼び出し）ので、tool_start と対にならない tool_end を作らない
describe("harnessWrittenResult（afterTool で tool_end を出さない結果）", () => {
  it("Harness が書いた結果の診断コードは真", () => {
    for (const code of [
      "blocked",
      "tool_unavailable",
      "invalid_arguments",
      "aborted",
      "interrupted",
      "abandoned",
      "restart_limit",
    ]) {
      expect(harnessWrittenResult([{ code }]), code).toBe(true);
    }
  });

  it("診断が無い・コードが無い・別のコード（実行した結果）は偽", () => {
    expect(harnessWrittenResult(undefined)).toBe(false);
    expect(harnessWrittenResult([])).toBe(false);
    expect(harnessWrittenResult([{}])).toBe(false);
    expect(harnessWrittenResult([{ code: "truncated" }])).toBe(false);
  });
});
