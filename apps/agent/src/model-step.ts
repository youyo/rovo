import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Message,
  type Model,
  normalizeContext,
  type Provider,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import type { Schema } from "@earendil-works/pi-schema";
import { computeCostUsd, type ModelPrice } from "@rovo/models";
import {
  guardProvider,
  isProviderQuotaExhausted,
  isRequestRejection,
  upstreamStatus,
} from "./pi/guard-provider";

/**
 * Pi のセッションを使わない「モデルを 1 回呼ぶ」歩（レビューのモデルと consult が共有する）。
 * 会話を Pi の Context に組み、guardProvider（thinking の補正・maxTokens の上限・metadata）を通して呼び、
 * usage と実費（単価表とプロバイダーの報告の大きい方）・テキスト・道具の呼び出しを返す。
 * 失敗の分類と費用の計上の規則（予約額で数えるか・見積額で数えるか）は呼び出し側が決める。
 */

const finiteCount = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;

export interface StepToolDef {
  name: string;
  description: string;
  parameters: Schema;
}

export interface StepToolCall {
  id: string;
  name: string;
  arguments: JsonObject;
}

/**
 * 歩に渡すメッセージ。user の content は文字列（consult）か text ブロックの並び（レビュー）。
 * assistant の toolCalls は、その応答で呼んだ道具。toolResult はその結果（呼び出しごとに 1 件）
 */
export type StepMessage =
  | { role: "user"; content: string | string[] }
  | {
      role: "assistant";
      text: string;
      toolCalls?: StepToolCall[];
      /**
       * 前の歩でモデルが返した assistant の content そのもの（#135）。あればこれで組み立てる（text と toolCalls は使わない）。
       * 署名つきの thinking（Anthropic）や reasoning のアイテム（OpenAI。thinkingSignature の JSON）を落とすと、
       * thinking が有効なときに道具の結果を渡す歩がプロバイダーに拒否される
       */
      content?: AssistantMessage["content"];
    }
  | { role: "toolResult"; id: string; name: string; text: string; isError: boolean };

export interface ModelStepRequest {
  provider: Provider;
  model: Model<Api>;
  price: ModelPrice;
  system?: string;
  /** 渡したときだけ、モデルに道具の定義を見せ、呼んだ道具を toolCalls に返す */
  tools?: StepToolDef[];
  messages: StepMessage[];
  maxTokens: number;
  metadata: Record<string, unknown>;
  reasoning?: ThinkingLevel;
  onPayload?: (payload: unknown, model: Model<Api>) => unknown;
  /** 応答を待つ上限（ms）。無ければ待ち続ける（例外は呼び出し側に投げる）。watch を渡したときは使わない */
  timeoutMs?: number;
  /**
   * 進みの見張り（consult だけが使う opt-in。ADR-08）。渡すと provider に signal を渡し、進みが止まったか期限を過ぎたら
   * abort して上流も止める。渡さなければ今までどおり（signal を渡さない。timeoutMs の Promise.race だけ）
   */
  watch?: StepWatch;
  /** 上流を呼ぶ直前（guardProvider の中）に呼ぶ。レビューのモデル呼び出しの回数を数える */
  onCall?: () => void;
  /** 会話の時刻（Pi のメッセージの timestamp） */
  now: number;
}

/** 1 歩の見張りの設定。時間はすべて ms */
export interface StepWatch {
  /**
   * 最初のイベントのあと、イベント（pi-ai のストリームのイベント。種類を問わない）の間がこれだけあいたら止める。
   * 最初のイベントまでは数えない（全体の期限だけ）
   */
  idleMs: number;
  /** 呼んだ時点からの期限。無ければ期限なし */
  deadlineMs?: number;
  /** 止めたあと、届きかけの答えを待つ上限。既定 STEP_ABORT_GRACE_MS */
  graceMs?: number;
}

/** 見張った歩の記録（ログ用。数値だけ） */
export interface StepTiming {
  /** 呼んでから最初のイベントまで。イベントが来なければ undefined */
  firstEventMs?: number;
  /** イベントの間の最大値（最初のイベントより後だけ。止めたときは最後のイベントから止めるまでも含む。間が無ければ 0） */
  maxGapMs: number;
}

/** 止めたあと、届きかけの答えを待つ既定の上限 */
export const STEP_ABORT_GRACE_MS = 1_000;

export interface StepUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type ModelStepOutcome =
  /** timeoutMs を過ぎた・呼び出しが例外で終わった（呼んだかどうかも実費も分からない） */
  | { kind: "timeout" }
  | {
      kind: "error";
      /** 4xx（リクエストの中身の問題。生成の前に拒否されたので課金されない） */
      rejected: boolean;
      /** プロバイダーの残高切れ（isProviderQuotaExhausted。入金されるまで直らないので再試行しない） */
      quotaExhausted: boolean;
      stopReason: "error" | "aborted";
      /** 上流の HTTP ステータス（分かるときだけ。記録用） */
      status?: number;
      usage: StepUsage;
      costUsd: number;
      /** usage が返った（トークンが 1 以上） */
      reported: boolean;
      /**
       * 見張り（watch）が自分で止めた歩。idle = 進みが止まった、deadline = 期限を過ぎた。usage は部分的なので、
       * 呼び出し側は実費として確定しない（予約額・見積もりで数える）
       */
      stopped?: "idle" | "deadline";
      /** watch を渡したときだけ */
      timing?: StepTiming;
    }
  | {
      kind: "ok";
      text: string;
      /** モデルが返した assistant の content（thinking・署名を含む。次の歩で戻す） */
      content: AssistantMessage["content"];
      toolCalls: StepToolCall[];
      /** 出力の上限で切れた */
      truncated: boolean;
      usage: StepUsage;
      costUsd: number;
      reported: boolean;
      /**
       * 見張りが止めたのと同時に完成した答えが届いた（答えは使う）。自分で止めた歩なので、呼び出し側は実費として確定しない
       */
      stopped?: "idle" | "deadline";
      /** watch を渡したときだけ */
      timing?: StepTiming;
    };

const ZERO = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function toPiMessages(model: Model<Api>, messages: StepMessage[], now: number): Message[] {
  return messages.flatMap((m): Message[] => {
    if (m.role === "user") {
      return [
        {
          role: "user" as const,
          content:
            typeof m.content === "string"
              ? m.content
              : m.content.map((text) => ({ type: "text" as const, text })),
          timestamp: now,
        },
      ];
    }
    if (m.role === "toolResult") {
      return [
        {
          role: "toolResult" as const,
          toolCallId: m.id,
          toolName: m.name,
          content: [{ type: "text" as const, text: m.text }],
          isError: m.isError,
          timestamp: now,
        },
      ];
    }
    const calls = m.toolCalls ?? [];
    const stopReason = calls.length > 0 ? ("toolUse" as const) : ("stop" as const);
    if (m.content) {
      return [
        {
          role: "assistant" as const,
          content: m.content,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: ZERO,
          stopReason,
          timestamp: now,
        },
      ];
    }
    return [
      {
        role: "assistant" as const,
        content: [
          ...(m.text !== "" || calls.length === 0 ? [{ type: "text" as const, text: m.text }] : []),
          ...calls.map((c) => ({
            type: "toolCall" as const,
            id: c.id,
            name: c.name,
            arguments: c.arguments,
          })),
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: ZERO,
        stopReason: calls.length > 0 ? ("toolUse" as const) : ("stop" as const),
        timestamp: now,
      },
    ];
  });
}

export async function runModelStep(req: ModelStepRequest): Promise<ModelStepOutcome> {
  const context = normalizeContext({
    ...(req.system ? { systemPrompt: req.system } : {}),
    ...(req.tools
      ? {
          tools: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        }
      : {}),
    messages: toPiMessages(req.model, req.messages, req.now),
  });
  const guarded = guardProvider(req.provider, async () => {
    req.onCall?.();
    return {
      maxTokens: req.maxTokens,
      metadata: req.metadata,
      ...(req.reasoning !== undefined ? { reasoning: req.reasoning } : {}),
    };
  });
  const call = () =>
    guarded
      .streamSimple(req.model, context, {
        maxTokens: req.maxTokens,
        ...(req.onPayload ? { onPayload: req.onPayload } : {}),
      })
      .result();
  let message: AssistantMessage;
  let stopped: "idle" | "deadline" | undefined;
  let timing: StepTiming | undefined;
  if (req.watch !== undefined) {
    const controller = new AbortController();
    const stream = guarded.streamSimple(req.model, context, {
      maxTokens: req.maxTokens,
      ...(req.onPayload ? { onPayload: req.onPayload } : {}),
      signal: controller.signal,
    });
    const watched = await watchStream(stream, controller, req.watch);
    timing = watched.timing;
    if (watched.message === undefined) {
      // 止めたあと、grace の間に何も届かなかった（上流が signal に応えない）。usage も分からない
      return {
        kind: "error",
        rejected: false,
        quotaExhausted: false,
        stopReason: "aborted",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        costUsd: 0,
        reported: false,
        stopped: watched.stopped ?? "deadline",
        timing,
      };
    }
    message = watched.message;
    stopped = watched.stopped;
  } else if (req.timeoutMs === undefined) {
    message = await call();
  } else {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      message = await Promise.race([
        call(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("model step timeout")), req.timeoutMs);
        }),
      ]);
    } catch {
      return { kind: "timeout" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  const usage: StepUsage = {
    input: finiteCount(message.usage?.input),
    output: finiteCount(message.usage?.output),
    cacheRead: finiteCount(message.usage?.cacheRead),
    cacheWrite: finiteCount(message.usage?.cacheWrite),
  };
  // 実費は単価表（カタログ由来）から計算し、プロバイダー側の報告がそれより大きければそちらを採る（少なく数えない）
  const costUsd = Math.max(
    computeCostUsd(req.price, usage),
    finiteCount(message.usage?.cost?.total),
  );
  const reported = usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0;
  if (stopped !== undefined && !isFinalAnswer(message)) {
    // 自分で止めた歩で、本文の最終の答えが届かなかった（中断・失敗・道具の呼び出し）。中断として返す。
    // 道具の呼び出し（toolUse）で完成した応答は答えとみなさない（道具を実行させない。予約を使い切ったあとに web を呼ばない）
    return {
      kind: "error",
      rejected: false,
      quotaExhausted: false,
      stopReason: "aborted",
      usage,
      costUsd,
      reported,
      stopped,
      ...(timing ? { timing } : {}),
    };
  }
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    const status = message.stopReason === "error" ? upstreamStatus(message) : undefined;
    return {
      kind: "error",
      rejected: isRequestRejection(status),
      quotaExhausted: isProviderQuotaExhausted(message),
      stopReason: message.stopReason,
      ...(status !== undefined ? { status } : {}),
      usage,
      costUsd,
      reported,
      ...(timing ? { timing } : {}),
    };
  }
  const text = message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
  const toolCalls = req.tools
    ? message.content.flatMap((c) =>
        c.type === "toolCall" ? [{ id: c.id, name: c.name, arguments: c.arguments }] : [],
      )
    : [];
  return {
    kind: "ok",
    text,
    content: message.content,
    toolCalls,
    truncated: message.stopReason === "length",
    usage,
    costUsd,
    reported,
    ...(stopped !== undefined ? { stopped } : {}),
    ...(timing ? { timing } : {}),
  };
}

/** 止めたのと同時に届いても答えとして使う、本文の最終の答えの終わり方（stop・length。toolUse は含めない） */
const isFinalAnswer = (m: AssistantMessage): boolean =>
  m.stopReason === "stop" || m.stopReason === "length";

/**
 * ストリームのイベントを見張り、進みが止まった（最初のイベントのあと idleMs）か期限（deadlineMs）を過ぎたら
 * controller を abort して上流を止める。止めたあとは graceMs だけ結果を待つ。止めたときは、届いたのが完成した答えでも
 * 中断・失敗でも stopped を付けて返す（答えを使うかは呼び出し側。精算は予約額）。何も届かなければ message は undefined。
 * 上流が signal に応えなくても、期限 + graceMs で必ず返る。
 */
async function watchStream(
  stream: AssistantMessageEventStream,
  controller: AbortController,
  watch: StepWatch,
): Promise<{ message?: AssistantMessage; stopped?: "idle" | "deadline"; timing: StepTiming }> {
  const startedAt = Date.now();
  let firstAt: number | undefined;
  let lastAt: number | undefined;
  let maxGapMs = 0;
  let stopped: "idle" | "deadline" | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let onStop: () => void = () => {};
  const stoppedSignal = new Promise<void>((resolve) => {
    onStop = resolve;
  });
  const clearTimers = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    idleTimer = undefined;
    deadlineTimer = undefined;
  };
  const stop = (reason: "idle" | "deadline") => {
    if (stopped !== undefined) return;
    stopped = reason;
    // 止めたときの最後の沈黙も、イベントの間の最大値に入れる（idle の値を実測で見直すため）
    if (lastAt !== undefined) maxGapMs = Math.max(maxGapMs, Date.now() - lastAt);
    clearTimers();
    controller.abort(new Error(`model step stopped (${reason})`));
    onStop();
  };
  /** 結果が確定した時刻を、最後の進みとして数える（最後のイベントがイテレーターに読まれる前に結果が解決する場合がある） */
  const settle = () => {
    if (stopped !== undefined) return;
    const at = Date.now();
    if (firstAt === undefined) firstAt = at;
    else if (lastAt !== undefined) maxGapMs = Math.max(maxGapMs, at - lastAt);
    lastAt = at;
  };
  const timing = (): StepTiming => ({
    ...(firstAt !== undefined ? { firstEventMs: firstAt - startedAt } : {}),
    maxGapMs,
  });
  if (watch.deadlineMs !== undefined) {
    deadlineTimer = setTimeout(() => stop("deadline"), Math.max(0, watch.deadlineMs));
  }
  const result = stream.result();
  let finished = false;
  void (async () => {
    try {
      for await (const _event of stream) {
        if (finished || stopped !== undefined) continue;
        const at = Date.now();
        if (firstAt === undefined) firstAt = at;
        else if (lastAt !== undefined) maxGapMs = Math.max(maxGapMs, at - lastAt);
        lastAt = at;
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => stop("idle"), watch.idleMs);
      }
    } catch {
      // ストリームの失敗は result() の側で受ける
    }
  })();
  try {
    const first = await Promise.race([
      result.then((message) => ({ message })),
      stoppedSignal.then(() => undefined),
    ]);
    if (first !== undefined) {
      settle();
      finished = true;
      return { message: first.message, timing: timing() };
    }
    // 止めた。届きかけの答えを grace の間だけ待つ（上流が signal に応えなくても返る）
    const late = await Promise.race([
      result,
      new Promise<undefined>((resolve) => {
        graceTimer = setTimeout(() => resolve(undefined), watch.graceMs ?? STEP_ABORT_GRACE_MS);
      }),
    ]);
    finished = true;
    return {
      ...(late !== undefined ? { message: late } : {}),
      ...(stopped !== undefined ? { stopped } : {}),
      timing: timing(),
    };
  } finally {
    finished = true;
    clearTimers();
    if (graceTimer !== undefined) clearTimeout(graceTimer);
  }
}
