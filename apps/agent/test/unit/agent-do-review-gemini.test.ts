import { abortAllDurableObjects, env, runInDurableObject } from "cloudflare:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearAgentTestOverrides,
  getAgentTestOverrides,
  setAgentTestOverrides,
} from "../../src/agent/deps";
import type { TaskSpec } from "../../src/agent/types";
import type { ScriptStep } from "../../src/pi/scripted-provider";
import {
  allEvents,
  type Fixture,
  makeSpec,
  newFixture,
  waitForPhase,
  waitForTerminal,
} from "./support/agent-fixture";

afterEach(() => clearAgentTestOverrides());

// biome-ignore lint/suspicious/noExplicitAny: private メンバーの観測
type Inst = any;
const runInDO = runInDurableObject as unknown as <T>(
  stub: unknown,
  fn: (inst: Inst) => Promise<T> | T,
) => Promise<T>;

// Gemini のレビュー（task_review・worker_review の共通の段）: 道具を呼んだ応答の tool call に付く thought_signature を、
// 「結果 → レビューの会話 → 保存（予算の延長待ち）→ 次の呼び出し」まで落とさない。落とすと 2 回目で Google が 400 を返しうる。
// レビューの入口（start の kind: review）から通す。DO の中のモデルは台本で、応答を Gemini の形（署名つき）にする。

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const GEMINI = "google/gemini-4-hydrogen";
const SONNET = "anthropic/claude-sonnet-5-5";
const SIG = "cmV2aWV3LXNpZ25hdHVyZQ=="; // base64
const AS_GEMINI = { api: "google-generative-ai", provider: "cloudflare", model: GEMINI };
const DIFF = [
  "diff --git a/src/sum.ts b/src/sum.ts",
  "--- a/src/sum.ts",
  "+++ b/src/sum.ts",
  "@@ -1 +1 @@",
  "-export const sum = (a, b) => a - b;",
  "+export const sum = (a, b) => a + b;",
  "",
].join("\n");
const VALID = JSON.stringify({ summary: "ok", must_fix: [], suggestions: [] });

function reviewSpec(taskId: string, model: string, over: Partial<TaskSpec> = {}): TaskSpec {
  return makeSpec(taskId, {
    kind: "review",
    branch: "",
    baseSha: BASE,
    initialSha: HEAD,
    instructions: `Review pull request octo/repo#7 at ${HEAD}.`,
    acceptanceCriteria: [],
    verificationCommands: [],
    constraints: [],
    review: {
      pullNumber: 7,
      headSha: HEAD,
      baseSha: BASE,
      model,
      commands: [],
      title: "Fix sum",
      body: "",
      diff: DIFF,
      diffTruncated: false,
    },
    ...over,
  });
}

const signedRead = (path: string, usage?: ScriptStep["usage"]): ScriptStep => ({
  toolCall: { name: "read_file", arguments: { path }, thoughtSignature: SIG },
  thinking: { text: "I should read the file.", signature: SIG },
  as: AS_GEMINI,
  ...(usage ? { usage } : {}),
});

/** モデル呼び出しごとに、transcript の assistant のメッセージを記録する */
function observe(fx: Fixture): AssistantMessage[][] {
  const base = getAgentTestOverrides(env as never, fx.name);
  const seen: AssistantMessage[][] = [];
  setAgentTestOverrides(fx.name, {
    ...base,
    onModelCall: (ctx) => {
      base.onModelCall?.(ctx);
      seen.push(ctx?.assistantMessages ?? []);
    },
  });
  return seen;
}

const toolCallOf = (messages: AssistantMessage[] | undefined) =>
  messages?.flatMap((m) => m.content).find((c) => c.type === "toolCall");

describe("Gemini のレビュー: 道具の往復で thought_signature を落とさない", () => {
  it("2 回目のモデル呼び出しに、署名つきの tool call（と思考のブロック）が届く", async () => {
    const fx = newFixture("rv-gem-sig", [signedRead("src/sum.ts"), { text: VALID }]);
    fx.sandbox.files.set("/workspace/src/sum.ts", "export const sum = (a, b) => a + b;\n");
    const seen = observe(fx);
    await fx.stub.start(reviewSpec("rv-gem-sig", GEMINI));
    expect(await waitForTerminal(fx)).toBe("completed");
    expect(seen).toHaveLength(2);
    expect(toolCallOf(seen[1])).toMatchObject({ name: "read_file", thoughtSignature: SIG });
    expect(seen[1]?.[0]?.content.map((c) => c.type)).toEqual(["thinking", "toolCall"]);
  });

  it("予算の延長待ち → 再起動 → 承認のあとも、保存した会話から署名が戻る", async () => {
    const fx = newFixture("rv-gem-wait", [
      signedRead("src/a.ts", { input: 20_000 }),
      { text: VALID },
    ]);
    fx.sandbox.files.set("/workspace/src/a.ts", "export const a = 1;\n");
    const seen = observe(fx);
    await fx.stub.start(
      reviewSpec("rv-gem-wait", GEMINI, { budgetUsd: 0.025, budgetPolicy: "ask" }),
    );
    await waitForPhase(fx, "input_required");
    const q = (await allEvents(fx)).find((e) => e.type === "question");
    expect(q?.data).toMatchObject({ kind: "budget_extension" });
    await abortAllDurableObjects();
    fx.stub = env.AGENT_DO.getByName(fx.name);
    expect(await fx.stub.answer("q-1", "extend")).toEqual({ ok: true });
    expect(await waitForTerminal(fx)).toBe("completed");
    expect(seen).toHaveLength(2);
    expect(toolCallOf(seen[1])).toMatchObject({ name: "read_file", thoughtSignature: SIG });
  });

  it("古い形の保存データ（assistant に content が無い会話）も読めて、続きから完了する", async () => {
    const fx = newFixture("rv-gem-old", [
      signedRead("src/a.ts", { input: 20_000 }),
      { text: VALID },
    ]);
    fx.sandbox.files.set("/workspace/src/a.ts", "export const a = 1;\n");
    const seen = observe(fx);
    await fx.stub.start(
      reviewSpec("rv-gem-old", GEMINI, { budgetUsd: 0.025, budgetPolicy: "ask" }),
    );
    await waitForPhase(fx, "input_required");
    // この変更より前に保存された会話の形にする（assistant は text と toolCalls だけ）
    await runInDO(fx.stub, (inst) => {
      const saved = inst.store.meta("review_convo");
      expect(saved?.transcript.messages.some((m: { content?: unknown }) => m.content)).toBe(true);
      const messages = saved.transcript.messages.map((m: Record<string, unknown>) => {
        const { content: _content, ...rest } = m;
        return rest;
      });
      inst.store.setMeta("review_convo", {
        ...saved,
        transcript: { ...saved.transcript, messages },
      });
    });
    expect(await fx.stub.answer("q-1", "extend")).toEqual({ ok: true });
    expect(await waitForTerminal(fx)).toBe("completed");
    expect(seen).toHaveLength(2);
    // 古い形には署名が無い（id・name・arguments から組み直す。これまでどおり）
    const call = toolCallOf(seen[1]);
    expect(call).toMatchObject({ name: "read_file", arguments: { path: "src/a.ts" } });
    expect(call).not.toHaveProperty("thoughtSignature");
  });

  it("Anthropic のレビューは変えない: 前の応答の content（思考のブロック）は戻さず、text と tool call だけを組み直す", async () => {
    const fx = newFixture("rv-sonnet-same", [
      {
        toolCall: { name: "read_file", arguments: { path: "src/sum.ts" } },
        thinking: { text: "t", signature: "sig-anthropic" },
      },
      { text: VALID },
    ]);
    fx.sandbox.files.set("/workspace/src/sum.ts", "x\n");
    const seen = observe(fx);
    await fx.stub.start(reviewSpec("rv-sonnet-same", SONNET));
    expect(await waitForTerminal(fx)).toBe("completed");
    expect(seen[1]?.[0]?.content.map((c) => c.type)).not.toContain("thinking");
    expect(toolCallOf(seen[1])).toMatchObject({ name: "read_file" });
  });
});
