import type { Effort } from "@rovo/models";
import type { ConsultResult } from "./agent/contract";
import { type ToolsClosed, type ToolsUsed, wrapUntrustedConsult } from "./consult-tools";
import type { ErrorCode } from "./tasks/service";

/**
 * consult の答えの形と、AgentDO の応答（ConsultResult）の読み方。consult.ts（リクエスト側）と UserDO（裏の完了処理）が共有する。
 * 失敗の message は固定の文言にする（ワーカーの自由文を返さない。invalid_input の理由コードだけは従来どおり付ける）。
 */

/**
 * 成功の値（今の consult の応答と同じ形）。道具（tools。#135）を指定した consult だけ、tools_used（モデルが道具を呼んだとき）と
 * tools_closed（上限・予算・日ごとの上限で道具を閉じたとき）が付く。道具を使った答えの text は非信頼データとして囲む
 */
export type ConsultValue = {
  text: string;
  model: string;
  usage: { input: number; output: number; cache_read: number; cache_write: number };
  cost_usd: number;
  /** 使った思考レベル */
  effort?: Effort;
  /** モデルが呼んだ道具（web の回数と、呼び出しのクエリ・URL。長さは切り詰める） */
  tools_used?: ToolsUsed;
  /** 道具を途中で閉じた理由 */
  tools_closed?: ToolsClosed;
};

/** 道具つきの consult の往復で分かったこと（interpretConsult が答えに載せる） */
export type ConsultToolsExtras = { toolsUsed?: ToolsUsed; toolsClosed?: ToolsClosed };

/** 失敗の中身（50 秒以内の失敗のエラーと、consult_result の failed の error で共通） */
export type ConsultFailure = { code: ErrorCode; message: string; retry_after_seconds?: number };

export const UPSTREAM_RETRY_AFTER_SECONDS = 30;

export function isConsultResult(v: unknown): v is ConsultResult {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  const finiteCost = typeof r.costUsd === "number" && Number.isFinite(r.costUsd) && r.costUsd >= 0;
  if (r.ok === true) {
    const u = r.usage as Record<string, unknown> | undefined;
    // 道具の呼び出し（#135）は、あれば id・name・argumentsJson の文字列の並び
    const calls = r.toolCalls;
    const callsOk =
      calls === undefined ||
      (Array.isArray(calls) &&
        calls.every(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            typeof (c as Record<string, unknown>).id === "string" &&
            typeof (c as Record<string, unknown>).name === "string" &&
            typeof (c as Record<string, unknown>).argumentsJson === "string",
        ));
    return (
      callsOk &&
      (r.assistantJson === undefined || typeof r.assistantJson === "string") &&
      finiteCost &&
      typeof r.text === "string" &&
      typeof r.model === "string" &&
      typeof u === "object" &&
      u !== null &&
      ["input", "output", "cacheRead", "cacheWrite"].every(
        (k) => typeof u[k] === "number" && Number.isFinite(u[k]) && (u[k] as number) >= 0,
      )
    );
  }
  return r.ok === false && finiteCost && typeof r.code === "string";
}

/** AgentDO の応答を読んだ結果。精算の額（settleUsd）と、答え（done / failed）をまとめる。 */
export type ConsultOutcome =
  | {
      status: "done";
      value: ConsultValue;
      settleUsd: number;
      estimated: boolean;
      usageMissing: boolean;
    }
  | {
      status: "failed";
      error: ConsultFailure;
      /** null は実費が分からない（予約額で精算する） */
      settleUsd: number | null;
      estimated: boolean;
    };

/** rovo のモデル id（`<provider>/<id>`）のプロバイダー名。分からなければ unknown */
function providerOf(model: string | undefined): string {
  const head = model?.split("/")[0];
  return head !== undefined && head !== "" && head !== model ? head : "unknown";
}

/** provider_quota_exhausted の固定の message（provider 名だけを差し込む） */
export function providerQuotaMessage(model: string | undefined): string {
  return `the model provider (${providerOf(model)}) has no credit or quota left; retrying will not help until the provider account is topped up. Choose a model of another provider (models_list)`;
}

/**
 * 予約額で精算したことと、実費の直り方（予約額・見積もりで精算した失敗の文面に添える。ADR-08 結論 4）。
 * 道具つきの裏の上限切れ・期限切れなど、ログで確かめられない経路は予約額のままなので「確かめられれば」とする
 */
const ESTIMATED_COST_NOTE =
  "cost_usd is the reserved amount because the actual cost is not known yet; it is reconciled later from the AI Gateway logs when they allow it, and budget_status shows it under estimated_usd until then";

/** 例外・裏の上限切れ・期限切れ（予約額で精算する）の固定の失敗 */
const UNAVAILABLE: ConsultFailure = {
  code: "upstream_unavailable",
  message: `the consult is temporarily unavailable; retry later. ${ESTIMATED_COST_NOTE}`,
  retry_after_seconds: UPSTREAM_RETRY_AFTER_SECONDS,
};

/** AgentDO が consult の歩を自分で止めたときの固定の message（ADR-08） */
const STOPPED_MESSAGES = {
  idle: `the model stopped making progress (no streamed output for too long), so the call was stopped; retry later. ${ESTIMATED_COST_NOTE}`,
  deadline: `the model call did not finish within the consult time limit, so it was stopped. Lower max_output_tokens or effort and retry. ${ESTIMATED_COST_NOTE}`,
} as const;

/** 例外・時間切れ・期限切れ。実費が分からないので予約額で精算する失敗 */
export function unavailableFailure(): ConsultFailure {
  return { ...UNAVAILABLE };
}

/** result が undefined のときは例外・時間切れ（実費不明）。壊れた応答は internal（これも実費不明）。 */
export function interpretConsult(
  result: ConsultResult | undefined,
  /** 依頼で渡した（または gateway が解決した）思考レベル。agent が effort を返さないときの値 */
  requestedEffort?: Effort,
  /** 道具つきの consult（#135）の往復の結果 */
  extras: ConsultToolsExtras = {},
  /** 依頼のモデルの id（`<provider>/<id>`）。provider_quota_exhausted の message に provider 名だけを入れる */
  model?: string,
): ConsultOutcome {
  if (result === undefined) {
    return { status: "failed", error: unavailableFailure(), settleUsd: null, estimated: true };
  }
  if (!isConsultResult(result)) {
    return {
      status: "failed",
      error: { code: "internal", message: "internal error" },
      settleUsd: null,
      estimated: true,
    };
  }
  const estimated = result.costEstimated === true;
  if (result.ok) {
    return {
      status: "done",
      value: {
        // 道具を使った答えは、道具の結果（第三者が書いた web の内容）を読んだモデルの出力なので、非信頼データとして囲む
        text: extras.toolsUsed ? wrapUntrustedConsult(result.text) : result.text,
        model: result.model,
        usage: {
          input: result.usage.input,
          output: result.usage.output,
          cache_read: result.usage.cacheRead,
          cache_write: result.usage.cacheWrite,
        },
        cost_usd: result.costUsd,
        ...((result.effort ?? requestedEffort) !== undefined
          ? { effort: (result.effort ?? requestedEffort) as Effort }
          : {}),
        ...(extras.toolsUsed ? { tools_used: extras.toolsUsed } : {}),
        ...(extras.toolsClosed ? { tools_closed: extras.toolsClosed } : {}),
      },
      settleUsd: result.costUsd,
      estimated,
      usageMissing: result.usageMissing === true,
    };
  }
  const failure = ((): ConsultFailure => {
    // モデルがリクエストの中身を拒否した（4xx）。待っても直らないので retry_after_seconds は付けない
    if (result.code === "model_rejected") {
      return {
        code: "model_rejected",
        message:
          "the model rejected the request (a 4xx response, e.g. invalid_request_error); retrying the same request will not help. Change the input or the model",
      };
    }
    // プロバイダーの残高切れ。入金されるまで直らないので retry_after_seconds は付けない。message は固定文と provider 名だけ
    // （AgentDO の message は使わない。プロバイダーの生の文面を返さない）
    if (result.code === "provider_quota_exhausted") {
      return {
        code: "provider_quota_exhausted",
        message: providerQuotaMessage(model),
      };
    }
    if (result.code === "model_error") {
      // AgentDO が自分で止めた歩（ADR-08）。費用は予約額（見積もり）。理由ごとの固定文（プロバイダーの生の文面は入れない）
      if (result.stopped === "idle" || result.stopped === "deadline") {
        return {
          code: "upstream_unavailable",
          message: STOPPED_MESSAGES[result.stopped],
          retry_after_seconds: UPSTREAM_RETRY_AFTER_SECONDS,
        };
      }
      return {
        code: "upstream_unavailable",
        // 実費が分からず予約額（の残り）で精算した失敗（gateway の待ちが切れた歩・usage の無い失敗）には、実費の直り方を添える
        message:
          result.costEstimated === true
            ? `the model call failed; retry later. ${ESTIMATED_COST_NOTE}`
            : "the model call failed; retry later",
        retry_after_seconds: UPSTREAM_RETRY_AFTER_SECONDS,
      };
    }
    return {
      code: "invalid_input",
      message: `consult was rejected: ${result.code}. ${result.message}`,
    };
  })();
  return { status: "failed", error: failure, settleUsd: result.costUsd, estimated };
}
