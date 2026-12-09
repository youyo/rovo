import { abortAllDurableObjects, env } from "cloudflare:test";
import { type AssistantMessage, normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearAgentTestOverrides,
  getAgentTestOverrides,
  setAgentTestOverrides,
} from "../../src/agent/deps";
import { createModelAccess } from "../../src/agent/model-access";
import { guardProvider } from "../../src/pi/guard-provider";
import type { ScriptStep } from "../../src/pi/scripted-provider";
import {
  boot,
  makeSpec,
  newFixture,
  report,
  waitForPhase,
  waitForTerminal,
} from "./support/agent-fixture";

afterEach(() => clearAgentTestOverrides());

// 決裁 04 のゲート: Gemini の thought_signature（tool call に付く）が、待機 → 再起動 → answer のあとも Pi の transcript から
// 復元され、次の往復で Google に返る。DO の中のモデルは台本（本物の transport は呼べない）なので、
// 1) 台本の応答を Gemini の応答の形（api・provider・model・tool call の thoughtSignature）にして DO を通し、
// 2) 再起動のあとのモデル呼び出しで見えた transcript を、本物の Gemini の層（偽の AI バインディング）に通して body を確かめる。

const HYDROGEN = "google/gemini-4-hydrogen";
const SIG = "Z2VtaW5pLXNpZ25hdHVyZS0x"; // base64
const AS_GEMINI = { api: "google-generative-ai", provider: "cloudflare", model: HYDROGEN };

const askAsGemini = (question: string): ScriptStep => ({
  toolCall: { name: "ask_parent", arguments: { question }, thoughtSignature: SIG },
  as: AS_GEMINI,
});

describe("Gemini の thought_signature: 待機 → 再起動 → answer のあとも transcript から復元される", () => {
  it("再起動後のモデル呼び出しに、署名つきの tool call（同じ api・provider・model）が残り、Gemini の層がそれを functionCall の thoughtSignature として返す", async () => {
    const fx = newFixture("gemini-sig-1", [boot(), askAsGemini("どちら?"), report("done")]);
    const base = getAgentTestOverrides(env as never, fx.name);
    const seen: AssistantMessage[][] = [];
    setAgentTestOverrides(fx.name, {
      ...base,
      onModelCall: (ctx) => {
        base.onModelCall?.(ctx);
        seen.push(ctx?.assistantMessages ?? []);
      },
    });

    await fx.stub.start(makeSpec("gemini-sig-1"));
    await waitForPhase(fx, "input_required");
    // 再起動（メモリの状態が消える）。Pi の transcript は DO の SQLite から戻る
    await abortAllDurableObjects();
    fx.stub = env.AGENT_DO.getByName(fx.name);
    expect((await fx.stub.getEvents(0, 1)).phase).toBe("input_required");
    expect(await fx.stub.answer("q-1", "A")).toEqual({ ok: true });
    expect(await waitForTerminal(fx)).toBe("completed");

    // 3 回目（回答のあと）のモデル呼び出しで見えた transcript
    const after = seen[2] ?? [];
    const asked = after.find((m) =>
      m.content.some((c) => c.type === "toolCall" && c.name === "ask_parent"),
    );
    expect(asked).toMatchObject(AS_GEMINI);
    const call = asked?.content.find((c) => c.type === "toolCall");
    expect(call).toMatchObject({ name: "ask_parent", thoughtSignature: SIG });

    // その transcript を本物の Gemini の層に通すと、2 回目の往復の body の functionCall に署名が載る
    const sent: { query: { contents: { role: string; parts: Record<string, unknown>[] }[] } }[] =
      [];
    const binding = {
      run: async () => new Response("{}", { status: 500 }),
      aiGatewayLogId: null,
      gateway: () => ({
        run: async (data: (typeof sent)[number]) => {
          sent.push(data);
          return new Response("{}", { status: 500 });
        },
      }),
    };
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const guarded = guardProvider(access.provider, async () => ({ maxTokens: 300, metadata: {} }));
    const replay = normalizeContext({
      systemPrompt: "agent",
      messages: [
        { role: "user", content: "task", timestamp: 1 },
        asked as AssistantMessage,
        {
          role: "toolResult",
          toolCallId: call?.type === "toolCall" ? call.id : "",
          toolName: "ask_parent",
          content: [{ type: "text", text: "answered: A" }],
          isError: false,
          timestamp: 2,
        },
      ],
    });
    await guarded.streamSimple(access.model(HYDROGEN), replay, {}).result();
    const modelTurn = sent[0]?.query.contents.find((c) => c.role === "model");
    expect(modelTurn?.parts.find((p) => p.functionCall !== undefined)).toMatchObject({
      functionCall: { name: "ask_parent" },
      thoughtSignature: SIG,
    });
  });
});
