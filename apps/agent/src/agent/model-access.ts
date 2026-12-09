import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { piModelId } from "@rovo/models";
import { createAI } from "agents/models/pi-ai";
import { withResponsesSseFix } from "./responses-sse";

/**
 * 本番のモデルを呼ぶ口（AI バインディング経由の AI Gateway。agents の createAI）。
 *
 * Workers AI のモデル（"workers-ai/@cf/openai/gpt-oss-120b" など。D10b）は、createAI に `@cf/...` の id で渡す
 * （`workers-ai/...` の specifier は createAI が TypeError で拒否する）。api は cloudflare-ai で、env.AI.run に
 * tools / reasoning_effort / max_tokens 付きの chat completions として流れる。Anthropic / OpenAI も agents 0.35.0 からは
 * env.AI.run（/run）で AI Gateway のカタログのモデルとして送る（BYOK のキー）。createAI は Anthropic をカタログのドット表記
 * （"anthropic/claude-sonnet-5.5"）で引くので、rovo の id（ハイフン表記）は piModelId で直して渡す。公開する rovo の id は変えない。
 * OpenAI の Responses の SSE は、response.failed の直前の error イベントを落としてから pi-ai に渡す（withResponsesSseFix。
 * 残高切れを response.failed の error.code で判定するため）。
 */
export function createModelAccess(env: { AI?: Ai; AI_GATEWAY_ID?: string }): {
  provider: Provider;
  model: (rovoModelId: string) => Model<Api>;
} {
  if (!env.AI) throw new Error("AI binding is not configured");
  const ai = createAI({ binding: withResponsesSseFix(env.AI), id: env.AI_GATEWAY_ID || undefined });
  return { provider: ai.provider, model: (id) => ai(piModelId(id)) as Model<Api> };
}

/** Pi のセッションに設定するモデルの参照（rovo の id → Pi の registry の id）。 */
export function sessionModelRef(rovoModelId: string): { provider: string; id: string } {
  return { provider: "cloudflare", id: piModelId(rovoModelId) };
}
