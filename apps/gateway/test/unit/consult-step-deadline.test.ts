import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConsultRequest, ConsultResult } from "../../src/agent/contract";
import {
  CONSULT_MIN_STEP_MS,
  type ConsultToolsDeps,
  consultStepTimes,
  runConsultTools,
} from "../../src/consult-tools";
import { okResult } from "../support/consult-agent";

// consult の 1 歩の期限の受け渡し（ADR-08）。gateway は残り時間から AgentDO に渡す期限と自分の待ちを決める。
// 不変条件: AgentDO に渡す期限 < gateway の待ち < 残り時間（裏の上限の Promise.race より先に、歩の待ちが切れる）

describe("consultStepTimes（残り時間 → 渡す期限と gateway の待ち）", () => {
  it("どの残り時間でも、0 < 渡す期限 < 待ち < 残り時間", () => {
    for (const remaining of [1, 10, 40, 50, 300, 1_000, 60_000, 120_000, 300_000, 600_000]) {
      const t = consultStepTimes(remaining);
      expect(t.deadlineMs, String(remaining)).toBeGreaterThan(0);
      expect(t.deadlineMs, String(remaining)).toBeLessThan(t.waitMs);
      expect(t.waitMs, String(remaining)).toBeLessThan(remaining);
    }
  });

  it("歩を始める残り時間（30 秒以上）では、余裕は固定の 10 秒（期限）と 5 秒（待ち）", () => {
    expect(CONSULT_MIN_STEP_MS).toBe(30_000);
    expect(consultStepTimes(30_000)).toEqual({ deadlineMs: 20_000, waitMs: 25_000 });
    expect(consultStepTimes(31_000)).toEqual({ deadlineMs: 21_000, waitMs: 26_000 });
    expect(consultStepTimes(300_000)).toEqual({ deadlineMs: 290_000, waitMs: 295_000 });
    expect(consultStepTimes(600_000)).toEqual({ deadlineMs: 590_000, waitMs: 595_000 });
  });
});

describe("runConsultTools の 1 歩の待ち（120 秒で切らない）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const request: ConsultRequest = {
    consultId: "consult-01J00000000000000000000000",
    userId: "1",
    model: "anthropic/claude-sonnet-5-5",
    messages: [{ role: "user", content: "q" }],
    budgetUsd: 2.5,
  };

  function deps(step: ConsultToolsDeps["step"], remainingMs: () => number): ConsultToolsDeps {
    return {
      step,
      consumeQuota: () => ({ ok: true }) as never,
      web: undefined,
      webPrices: { searchUsdPer1k: 0, fetchUsdPer1k: 0 },
      remainingMs,
      stopped: () => false,
    };
  }

  it("進み続けて 200 秒かかる歩も、裏の上限（10 分）の内なら答えを使う。依頼には残り時間から決めた期限が載る", async () => {
    const startedAt = Date.now();
    const seen: ConsultRequest[] = [];
    const step = (req: ConsultRequest) =>
      new Promise<ConsultResult>((resolve) => {
        seen.push(req);
        setTimeout(() => resolve(okResult({ text: "slow but fine" })), 200_000);
      });
    const running = runConsultTools(
      request,
      ["web_search"],
      deps(step, () => 600_000 - (Date.now() - startedAt)),
    );
    await vi.advanceTimersByTimeAsync(200_000);
    const out = await running;
    expect(out.result).toMatchObject({ ok: true, text: "slow but fine" });
    expect(seen[0]?.deadlineMs).toBe(consultStepTimes(600_000).deadlineMs);
  });

  it("残り時間が 30 秒未満なら新しい歩を始めない（AgentDO を呼ばない）。時間切れの既存の終わり方（実費不明）にする", async () => {
    const seen: ConsultRequest[] = [];
    const step = async (req: ConsultRequest) => {
      seen.push(req);
      return okResult();
    };
    const out = await runConsultTools(
      request,
      ["web_search"],
      deps(step, () => 10_000),
    );
    expect(seen).toHaveLength(0);
    expect(out.result).toBeUndefined();
    expect(out.modelCalls).toBe(0);
  });

  it("AgentDO が返らなければ、待ち（期限より長く、残り時間より短い）で切って実費不明の失敗にする", async () => {
    const step = () => new Promise<ConsultResult>(() => {});
    let settled = false;
    // 短い残り時間でも歩を始める（テスト用に下限を 0 にする）
    const running = runConsultTools(request, ["web_search"], {
      ...deps(step, () => 1_000),
      minStepMs: 0,
    }).then((o) => {
      settled = true;
      return o;
    });
    const { deadlineMs, waitMs } = consultStepTimes(1_000);
    await vi.advanceTimersByTimeAsync(deadlineMs);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(waitMs - deadlineMs);
    expect(settled).toBe(true);
    const out = await running;
    expect(out.result).toMatchObject({ ok: false, code: "model_error", costEstimated: true });
    expect(out.result?.costUsd).toBeCloseTo(2.5, 9);
  });
});
