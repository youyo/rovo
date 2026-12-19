/**
 * 使えるモデルと単価（D10）。gateway（models_list）と agent（費用の見積り・計算）が共有する。
 *
 * 単価は手書きしない。pi-ai のカタログから、下の許可リストに載った id だけを取り出す。カタログに無い・cost が無いモデルは
 * 「単価が分からない」ので使えない（fail-closed）。
 *
 * 出典（カタログ）は 2 つ。1 つの id の単価は、許可リストに書いた 1 つの出典からだけ取る（出典の間で優先順位を付けて解決しない）。
 * - cloudflare-ai-gateway: pi-ai の Cloudflare AI Gateway カタログ（providers/data/cloudflare-ai-gateway.json）。
 *   JSON は pi-ai の exports に無いので直接は import できない。同じ内容を平坦化した
 *   `@earendil-works/pi-ai/providers/cloudflare-ai-gateway.models`（agents/models/pi-ai が使う経路と同じ）を import する。
 * - google: pi-ai の Google（AI Studio）のカタログ（providers/google.models の GOOGLE_MODELS。api は google-generative-ai）。
 *   Gemini 4（決裁 04）。AI Gateway の Unified API では BYOK が効かないので、agent が provider-native（google-ai-studio）で送る。
 *   google-vertex のカタログ（GOOGLE_VERTEX_MODELS）は照合の試験だけに使う（単価の出典にはしない）。
 * どちらの .models も JSON と model-catalog.js しか読まないので、@google/genai はここ（gateway の bundle）に入らない。
 */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { CLOUDFLARE_AI_GATEWAY_MODELS } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway.models";
import { CLOUDFLARE_WORKERS_AI_MODELS } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";

/** 既定のモデル（AGENT_MODEL が未設定のとき）。 */
export const DEFAULT_MODEL = "anthropic/claude-sonnet-5-5";

/** 単価の出典（カタログ）。 */
export type CatalogSource = "cloudflare-ai-gateway" | "google";

/** 許可リストの 1 件: どの出典の、どの id か。 */
export interface CatalogRef {
  source: CatalogSource;
  catalogId: string;
}

const gw = (catalogId: string): CatalogRef => ({ source: "cloudflare-ai-gateway", catalogId });
const google = (catalogId: string): CatalogRef => ({ source: "google", catalogId });

/**
 * 許可リスト: rovo の id → 出典とカタログの id（ここ 1 か所）。
 * rovo の id は `<プロバイダー>/<カタログの id>`（AI Gateway の specifier と同じ形）。
 * 足すときは、出典のカタログに cost 付きで存在することを unit テストが確かめる。
 */
export const MODEL_CATALOG: Readonly<Record<string, CatalogRef>> = {
  "anthropic/claude-haiku-5-5": gw("claude-haiku-5-5"),
  "anthropic/claude-sonnet-5-5": gw("claude-sonnet-5-5"),
  "anthropic/claude-opus-5-5": gw("claude-opus-5-5"),
  "anthropic/claude-fable-5-1": gw("claude-fable-5-1"),
  // pi-ai 1.8.0 で足した 4 つ。単価・思考レベルはカタログから取る（手で書かない）。gpt-6.2-luna は入れない
  "anthropic/claude-fable-5-2": gw("claude-fable-5-2"),
  "openai/gpt-6-luna": gw("gpt-6-luna"),
  "openai/gpt-6-sol": gw("gpt-6-sol"),
  "openai/gpt-6.1-sol": gw("gpt-6.1-sol"),
  "openai/gpt-6.2-sol": gw("gpt-6.2-sol"),
  "openai/gpt-6-astra": gw("gpt-6-astra"),
  "openai/gpt-6.2-astra": gw("gpt-6.2-astra"),
  "openai/gpt-6.1-terra": gw("gpt-6.1-terra"),
  // 決裁 07: pi-ai 1.10.0 の gateway カタログには無く、pnpm の patchedDependencies（patches/。説明は patches/README.md）で
  // 1 項目を足している（単価は pi-ai 1.10.0 の openai.json の値）。カタログの例外はこの 1 モデルに限る（前例にしない）
  "openai/gpt-6.3-astra": gw("gpt-6.3-astra"),
  // Workers AI（D10b）。Workers の無料プランでも使えるものだけ（kimi-k2.7-code・glm-5.x・deepseek-v4 は有料プラン専用なので入れない）。
  // nemotron-3-120b-a12b は pi-ai 1.7.0 でカタログから消えたので外した。
  // カタログのキーは `workers-ai/@cf/...`（gateway カタログの "openai-completions"）。Pi（createAI）に渡す id は `@cf/...`（piModelId）。
  "workers-ai/@cf/openai/gpt-oss-120b": gw("workers-ai/@cf/openai/gpt-oss-120b"),
  "workers-ai/@cf/openai/gpt-oss-20b": gw("workers-ai/@cf/openai/gpt-oss-20b"),
  "workers-ai/@cf/qwen/qwen3.8-27b": gw("workers-ai/@cf/qwen/qwen3.8-27b"),
  "workers-ai/@cf/zai-org/glm-4.7-flash": gw("workers-ai/@cf/zai-org/glm-4.7-flash"),
  "workers-ai/@cf/google/gemma-4-26b-a4b-it": gw("workers-ai/@cf/google/gemma-4-26b-a4b-it"),
  // Gemini 4（決裁 04）。出典は google（AI Studio）のカタログ。argon は入れない
  "google/gemini-4-carbon": google("gemini-4-carbon"),
  "google/gemini-4-neon": google("gemini-4-neon"),
  "google/gemini-4-hydrogen": google("gemini-4-hydrogen"),
};

/** rovo の id → カタログの id（MODEL_CATALOG から作る。出典は MODEL_CATALOG を見る）。 */
export const MODEL_CATALOG_IDS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(MODEL_CATALOG).map(([id, ref]) => [id, ref.catalogId]),
);

const WORKERS_AI_PREFIX = "workers-ai/";

/**
 * モデルのプロバイダー。AI Gateway の BYOK が要るのは anthropic / openai / google で、workers-ai はキー不要。
 * google は鍵が無い・分からない環境では使えない側に倒す（gateway の models.ts）。
 */
export type ModelProvider = "anthropic" | "openai" | "workers-ai" | "google";

/** rovo の id のプロバイダー。許可リストに無ければ undefined。 */
export function providerOf(modelId: string): ModelProvider | undefined {
  if (!Object.hasOwn(MODEL_CATALOG_IDS, modelId)) return undefined;
  if (modelId.startsWith("anthropic/")) return "anthropic";
  if (modelId.startsWith("openai/")) return "openai";
  if (modelId.startsWith(WORKERS_AI_PREFIX)) return "workers-ai";
  if (modelId.startsWith("google/")) return "google";
  return undefined;
}

/**
 * Pi（agents の createAI）に渡す id。
 * - Workers AI は `@cf/...`（createAI は `workers-ai/...` の specifier を TypeError で拒否し、`@cf/` の id を env.AI.run に流す）
 * - Anthropic は AI Gateway のカタログ（env.AI.run の /run）の綴り。版の数字の間の `-` を `.` にする
 *   （`anthropic/claude-sonnet-5-5` → `anthropic/claude-sonnet-5.5`）。agents 0.35.0 の createAI はこの綴りで pi-ai のカタログを引き、
 *   ハイフンの綴りは TypeError で拒否する（agents の gatewayCatalogId と同じ規則。全モデルで解決できることを agent の unit テストが確かめる）
 * - それ以外（OpenAI・Google）は rovo の id のまま（`<プロバイダー>/<カタログの id>` の specifier）。Google は agent の層
 *   （google-ai-studio に送る薄い層）が、送る直前に Google の id（gemini-4-*）へ直す
 * rovo の公開の id は変えない（task_start の model・models_list はハイフンのまま）。
 */
export function piModelId(modelId: string): string {
  if (modelId.startsWith(WORKERS_AI_PREFIX)) return modelId.slice(WORKERS_AI_PREFIX.length);
  if (modelId.startsWith("anthropic/")) return modelId.replace(/(\d)-(\d)(?!\d)/g, "$1.$2");
  return modelId;
}

/**
 * Pi の id（piModelId の値）・カタログの id・rovo の id のどれかから、rovo の id を引く。許可リストに無ければ undefined。
 * Pi が返す Model.id は Pi の id なので、モデルごとの表（THINKING_OFF・PRICE_OVERRIDES）を引くときに使う。
 */
export function rovoModelIdOf(id: string): string | undefined {
  if (Object.hasOwn(MODEL_CATALOG_IDS, id)) return id;
  return Object.keys(MODEL_CATALOG_IDS).find(
    (k) => piModelId(k) === id || MODEL_CATALOG_IDS[k] === id,
  );
}

/**
 * 既定のモデルを決める固定の順序（D10b）。Anthropic → gpt-oss-120b → 残りの Workers AI → OpenAI。
 * 許可リストの全モデルが載るわけではない。pi-ai 1.8.0 で足した gpt-6.2-sol・gpt-6.2-astra・gpt-6.1-terra と、パッチで足した
 * gpt-6.3-astra（決裁 07）は載せない
 * （model で指定すれば選べ、AGENT_MODEL に書けばそれが既定になる。AGENT_MODEL が使えないときの代わりの候補には選ばれない）。
 * claude-fable-5-2 は本番で実機を確かめたので、fable-5-1 の直前に入れた。
 * 希望のモデル（AGENT_MODEL）が使えなければ、使えるモデルのうち、この順で最初のものを選ぶ。
 * Anthropic のキーが無いとき、またはキーが 1 つも無いときの既定が gpt-oss-120b になる。
 */
export const DEFAULT_MODEL_ORDER: readonly string[] = [
  "anthropic/claude-sonnet-5-5",
  "anthropic/claude-haiku-5-5",
  "anthropic/claude-opus-5-5",
  "anthropic/claude-fable-5-2",
  "anthropic/claude-fable-5-1",
  "workers-ai/@cf/openai/gpt-oss-120b",
  "workers-ai/@cf/openai/gpt-oss-20b",
  "workers-ai/@cf/qwen/qwen3.8-27b",
  "workers-ai/@cf/zai-org/glm-4.7-flash",
  "workers-ai/@cf/google/gemma-4-26b-a4b-it",
  "openai/gpt-6.1-sol",
  "openai/gpt-6-sol",
  "openai/gpt-6-luna",
  "openai/gpt-6-astra",
];

/** 希望のモデルが available に含まれればそれ。なければ DEFAULT_MODEL_ORDER の順で最初の available なモデル。無ければ undefined。 */
export function pickDefaultModel(
  preferred: string | undefined,
  available: readonly string[],
): string | undefined {
  if (preferred !== undefined && available.includes(preferred)) return preferred;
  return DEFAULT_MODEL_ORDER.find((id) => available.includes(id));
}

/** 思考をオフにするときに Anthropic へ送る thinking.type の値。 */
export type ThinkingOff = "between_tools" | "disabled";

/**
 * モデルごとの「思考をオフにするときの値」（rovo の id → 値）。Pi は思考を使わないとき（reasoning 未指定）に、カタログの
 * thinkingLevelMap.off が null でないモデルへ thinking: {type:"disabled"} を送るが、モデルによって受け付ける値が違う
 * （本番の AI Gateway のログで確認）:
 * - haiku-5-5: between_tools を 400 で拒否する（"thinking.type.between_tools" is not supported）ので disabled のまま
 * - sonnet-5-5・opus-5-5・fable-5-1: pi-ai 1.8.0 のカタログでは off が null で、Pi は disabled を送らない（thinking を付けない）
 *   ので対象外。pi-ai 1.3.0 の時代は off が null でなく、sonnet-5-5 は disabled を 400 で拒否して between_tools を要求し、
 *   opus-5-5 は between_tools を拒否した（本番で確認済み 2026-10-20）。off が null でなくなったら、その値で表に戻す
 *   （unit テストが、表とカタログの off の食い違いを知らせる）
 * OpenAI は対象外。表に無いモデルは置き換えない（Pi の値のまま）。
 */
export const THINKING_OFF: Readonly<Record<string, ThinkingOff>> = {
  "anthropic/claude-haiku-5-5": "disabled",
};

/** rovo の id・カタログの id・Pi の id から、思考オフの値を引く。表に無ければ undefined（置き換えない）。 */
export function thinkingOffFor(modelId: string): ThinkingOff | undefined {
  const rovoId = rovoModelIdOf(modelId);
  if (rovoId === undefined || !Object.hasOwn(THINKING_OFF, rovoId)) return undefined;
  return THINKING_OFF[rovoId];
}

export const ALLOWED_MODEL_IDS: readonly string[] = Object.keys(MODEL_CATALOG_IDS);

/** 入力トークンがしきい値を超える呼び出しに適用する上位の単価（キャッシュの単価まで持つ）。 */
export interface PriceTier {
  inputTokensAbove: number;
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
}

/** モデルの単価（USD / 100 万トークン）。 */
export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
  tiers: readonly PriceTier[];
}

export type ModelApi =
  | "anthropic-messages"
  | "openai-responses"
  | "openai-completions"
  | "google-generative-ai";

export interface ModelInfo {
  /** rovo の id（"anthropic/claude-sonnet-5-5"） */
  id: string;
  /** 単価の出典 */
  source: CatalogSource;
  provider: ModelProvider;
  api: ModelApi;
  price: ModelPrice;
  contextWindow: number;
  /** カタログの reasoning（思考に対応するか） */
  reasoning: boolean;
  /** カタログの thinkingLevelMap（null は「そのレベルを受け付けない」）。無ければ空 */
  thinkingLevelMap: Readonly<Record<string, string | null>>;
  /** カタログの compat.forceAdaptiveThinking（Anthropic の adaptive thinking。思考が max_tokens の中に収まる） */
  forceAdaptiveThinking: boolean;
  /**
   * モデルに道具（tool calling）を渡せるか（consult の tools。#135）。カタログに対応の項目が無いので、api から決める
   * （TOOL_CALLING_APIS）。分からないものは false（fail closed）。Google は id ごと（GOOGLE_TOOL_CALLING）
   */
  toolCalling: boolean;
  /**
   * AI Gateway のログの cost で費用を確定してよいか（出典ごとの印。SOURCE_INFO）。false のモデルを使ったタスク・consult は、
   * ログで確定せず見積もりのまま閉じる
   */
  gatewayLogCostTrusted: boolean;
}

/**
 * 道具の呼び出しに対応すると扱う api。根拠:
 * - anthropic-messages: ワーカー（Pi のツール）・review_model の読み取りの道具が、この api の Anthropic のモデルで動いている
 * - openai-responses: task_start の model と review_model に OpenAI のモデル（gpt-6-*）を許していて、ワーカーは道具なしでは
 *   作業できない（同じ Pi の道具の経路を通る）
 * Workers AI（openai-completions。agents の createAI が env.AI.run に流す経路）は、tool_calls の経路を fake の AI バインディングの
 * unit でしか確かめていない（design.md の D10b）ので、実機で確かめるまで非対応にする。
 */
const TOOL_CALLING_APIS: ReadonlySet<ModelApi> = new Set([
  "anthropic-messages",
  "openai-responses",
]);

/**
 * Gemini で道具の呼び出しを渡せるモデル（rovo の id）。native（google-ai-studio）で tools の往復（thinking → tool call →
 * tool result → 最終応答。thought_signature を返す）を実機で確かめたものだけ載せる（決裁 04）。載っていなければ false。
 * 2026-12-09 に 3 つとも、rovo の層（apps/agent の google-gateway.ts）と guardProvider 越しに tools の往復（署名つき）を確かめた（carbon はこの呼び出しでは思考のトークンが 0）
 */
const GOOGLE_TOOL_CALLING: ReadonlySet<string> = new Set<string>([
  "google/gemini-4-carbon",
  "google/gemini-4-neon",
  "google/gemini-4-hydrogen",
]);

/** 出典ごとの扱い。読める api と、AI Gateway のログの cost で費用を確定してよいか。 */
interface CatalogSourceInfo {
  apis: ReadonlySet<string>;
  /**
   * ログでの確定を信頼するか。gateway カタログ（Unified Billing・BYOK の /run）は従来どおり true。
   * google（provider-native）は false（決裁 04。実機でログの cost と見積もりの一致を確かめてから true にする）
   */
  gatewayLogCostTrusted: boolean;
}

const SOURCE_INFO: Readonly<Record<CatalogSource, CatalogSourceInfo>> = {
  "cloudflare-ai-gateway": {
    apis: new Set(["anthropic-messages", "openai-responses", "openai-completions"]),
    gatewayLogCostTrusted: true,
  },
  google: { apis: new Set(["google-generative-ai"]), gatewayLogCostTrusted: false },
};

/** 出典のカタログ（実体）。 */
const CATALOGS: Readonly<Record<CatalogSource, Readonly<Record<string, unknown>>>> = {
  "cloudflare-ai-gateway": CLOUDFLARE_AI_GATEWAY_MODELS as unknown as Record<string, unknown>,
  google: GOOGLE_MODELS as unknown as Record<string, unknown>,
};

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

function readTier(raw: unknown): PriceTier | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const t = raw as Record<string, unknown>;
  if (
    !isNum(t.inputTokensAbove) ||
    !isNum(t.input) ||
    !isNum(t.output) ||
    !isNum(t.cacheRead) ||
    !isNum(t.cacheWrite)
  ) {
    return undefined;
  }
  return {
    inputTokensAbove: t.inputTokensAbove,
    inputPerMTok: t.input,
    outputPerMTok: t.output,
    cacheReadPerMTok: t.cacheRead,
    cacheWritePerMTok: t.cacheWrite,
  };
}

function readThinkingLevelMap(raw: unknown): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (typeof raw !== "object" || raw === null) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" || v === null) out[k] = v;
  }
  return out;
}

/**
 * Workers AI のモデルの thinkingLevelMap。gateway カタログのエントリには無く、Pi が実際に使う Workers AI のレジストリ
 * （cloudflare-workers-ai.models。agents の buildWorkersAIModel と同じ）にある。無ければ undefined（全レベル可）。
 */
function workersAiThinkingLevelMap(rovoId: string): unknown {
  const wire = piModelId(rovoId);
  const entry = Object.values(CLOUDFLARE_WORKERS_AI_MODELS as unknown as Record<string, unknown>)
    .map((v) => v as { id?: unknown; thinkingLevelMap?: unknown })
    .find((v) => v.id === wire);
  return entry?.thinkingLevelMap;
}

/**
 * カタログの 1 エントリから ModelInfo を作る。形が合わない（cost が無い・出典の知らない api など）なら undefined。
 * 検査はここ 1 か所（全出典に同じ規則を掛ける）。
 */
function readEntry(id: string, raw: unknown, source: CatalogSource): ModelInfo | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const e = raw as Record<string, unknown>;
  const cost = e.cost as Record<string, unknown> | undefined;
  if (typeof cost !== "object" || cost === null) return undefined;
  if (
    !isNum(cost.input) ||
    !isNum(cost.output) ||
    !isNum(cost.cacheRead) ||
    !isNum(cost.cacheWrite)
  ) {
    return undefined;
  }
  const sourceInfo = SOURCE_INFO[source];
  if (typeof e.api !== "string" || !sourceInfo.apis.has(e.api)) return undefined;
  const api = e.api as ModelApi;
  const provider = providerOf(id);
  if (provider === undefined || !isNum(e.contextWindow)) return undefined;
  const tiers: PriceTier[] = [];
  if (cost.tiers !== undefined) {
    if (!Array.isArray(cost.tiers)) return undefined;
    for (const raw of cost.tiers) {
      const tier = readTier(raw);
      if (!tier) return undefined; // 読めない tier があれば単価が分からない扱い（過少見積もりを避ける）
      tiers.push(tier);
    }
  }
  return {
    id,
    source,
    provider,
    api,
    contextWindow: e.contextWindow,
    reasoning: e.reasoning === true,
    thinkingLevelMap: readThinkingLevelMap(
      provider === "workers-ai" ? workersAiThinkingLevelMap(id) : e.thinkingLevelMap,
    ),
    forceAdaptiveThinking:
      typeof e.compat === "object" &&
      e.compat !== null &&
      (e.compat as Record<string, unknown>).forceAdaptiveThinking === true,
    toolCalling:
      provider === "google"
        ? GOOGLE_TOOL_CALLING.has(id)
        : provider !== "workers-ai" && TOOL_CALLING_APIS.has(api),
    gatewayLogCostTrusted: sourceInfo.gatewayLogCostTrusted,
    price: {
      inputPerMTok: cost.input,
      outputPerMTok: cost.output,
      cacheReadPerMTok: cost.cacheRead,
      cacheWritePerMTok: cost.cacheWrite,
      tiers,
    },
  };
}

/**
 * 単価の上書き（rovo の id → 上書きする項目。USD / 100 万トークン）。カタログより優先する。
 *
 * カタログの単価に誤りが見つかったときに使う（公式の価格ページと AI Gateway のログで照合してから載せる）。
 * カタログが正しい値になったら、この表から外す（unit テストが、上書きとカタログが同じ値になったら失敗して知らせる）。
 * 履歴: pi-ai 1.3.0 の claude-sonnet-5-5 の cacheRead 0.2（正しくは 0.1）を上書きしていた。1.5.2 で直ったので外した。
 */
export const PRICE_OVERRIDES: Readonly<
  Record<
    string,
    Readonly<Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number }>>
  >
> = {};

/**
 * そのモデルの単価の上書き（Pi の Model.cost に重ねる項目）。rovo の id でも Pi の id でも引ける。上書きが無ければ undefined。
 * agent が Pi のモデル呼び出しの直前に model.cost へ重ね、Pi が計算する cost.total も上書き後の単価にする。
 */
export function priceOverrideFor(
  modelId: string,
):
  | Readonly<Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number }>>
  | undefined {
  const rovoId = rovoModelIdOf(modelId);
  return rovoId !== undefined && Object.hasOwn(PRICE_OVERRIDES, rovoId)
    ? PRICE_OVERRIDES[rovoId]
    : undefined;
}

/**
 * 許可リストとカタログから、使えるモデルの情報を作る。各 id は宣言した出典だけを引く（別の出典に同じ id があっても見ない）。
 * 出典に無い・readEntry が落とした id は入らない（使えない）。PRICE_OVERRIDES だけは上に重ねる。
 * 試験のため、許可リストとカタログを引数に取る（本番は MODEL_CATALOG と CATALOGS）。
 */
export function buildModelInfos(
  table: Readonly<Record<string, CatalogRef>>,
  catalogs: Readonly<Partial<Record<CatalogSource, Readonly<Record<string, unknown>>>>>,
): Map<string, ModelInfo> {
  const map = new Map<string, ModelInfo>();
  for (const [id, ref] of Object.entries(table)) {
    if (!Object.hasOwn(SOURCE_INFO, ref.source)) continue;
    const catalog = catalogs[ref.source];
    if (!catalog || !Object.hasOwn(catalog, ref.catalogId)) continue;
    const info = readEntry(id, catalog[ref.catalogId], ref.source);
    if (!info) continue;
    const o = priceOverrideFor(id);
    if (o) {
      info.price.inputPerMTok = o.input ?? info.price.inputPerMTok;
      info.price.outputPerMTok = o.output ?? info.price.outputPerMTok;
      info.price.cacheReadPerMTok = o.cacheRead ?? info.price.cacheReadPerMTok;
      info.price.cacheWritePerMTok = o.cacheWrite ?? info.price.cacheWritePerMTok;
    }
    map.set(id, info);
  }
  return map;
}

const INFOS: ReadonlyMap<string, ModelInfo> = buildModelInfos(MODEL_CATALOG, CATALOGS);

/** 許可リストにあり、カタログに cost 付きで存在するモデルの情報。それ以外は undefined。 */
export function modelInfo(id: string): ModelInfo | undefined {
  return INFOS.get(id);
}

/**
 * AI Gateway のログの cost で費用を確定してよいモデルか（出典ごとの印）。許可リストの外・単価の分からないモデルは false
 * （信頼しない側に倒す）。タスクは使ったモデル（ワーカーと review）の 1 つでも false なら確定しない。
 */
export function gatewayLogCostTrusted(id: string): boolean {
  return modelInfo(id)?.gatewayLogCostTrusted === true;
}

/**
 * Pi の Model を rovo の側で組むモデル（google の出典）の材料。cost はここに持たない（Pi の Model.cost は modelInfo の price から
 * 作る。単価の出典を 1 つにする）。
 */
export interface PiModelSpec {
  /** 上流（Google）の id（"gemini-4-hydrogen"） */
  wireId: string;
  name: string;
  baseUrl: string;
  input: readonly string[];
  maxTokens: number;
}

/** google の出典で使えるモデルの、Pi の Model の材料。それ以外・使えないモデルは undefined。 */
export function piModelSpecOf(id: string): PiModelSpec | undefined {
  const info = modelInfo(id);
  if (info?.source !== "google") return undefined;
  const ref = MODEL_CATALOG[id] as CatalogRef;
  const e = CATALOGS.google[ref.catalogId] as Record<string, unknown>;
  if (
    typeof e.id !== "string" ||
    typeof e.name !== "string" ||
    typeof e.baseUrl !== "string" ||
    !Array.isArray(e.input) ||
    !isNum(e.maxTokens)
  ) {
    return undefined;
  }
  return {
    wireId: e.id,
    name: e.name,
    baseUrl: e.baseUrl,
    input: e.input as string[],
    maxTokens: e.maxTokens,
  };
}

/** consult の道具（web_search / web_fetch）を渡せるモデルか。許可リストの外・単価の分からないモデルは false（fail closed）。 */
export function supportsToolCalling(id: string): boolean {
  return modelInfo(id)?.toolCalling === true;
}

/**
 * AGENT_MODELS（カンマ区切り）を解釈する。未設定・空なら既定のモデルだけ（fail-closed）。
 * 空白を取り、重複を除き、順序を保つ。既定のモデルは（許可リストにあれば）常に含める。
 * 許可リストに無い id は無視して ignored に返す（呼び出し側が記録する。起動はエラーにしない）。
 */
export function parseAgentModels(
  raw: string | undefined,
  defaultModel: string,
): { models: string[]; ignored: string[] } {
  const requested = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const models: string[] = [];
  const ignored: string[] = [];
  for (const id of requested) {
    if (INFOS.has(id)) {
      if (!models.includes(id)) models.push(id);
    } else if (!ignored.includes(id)) {
      ignored.push(id);
    }
  }
  if (INFOS.has(defaultModel) && !models.includes(defaultModel)) models.push(defaultModel);
  return { models, ignored };
}

// ---- モデルごとの思考レベル（effort）----

/** 思考レベル。pi-ai の ModelThinkingLevel（off / minimal / low / medium / high / xhigh / max）。 */
export type Effort = ModelThinkingLevel;

/**
 * 思考レベルの全部（弱い順）。task_start の effort に指定できる値と、agent が spec.effort として受け付ける値の出どころ。
 * Effort の型と食い違わないよう、下の型検査で全部が載っていることを確かめる。
 */
export const EFFORT_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly Effort[];

// Effort に値が増えて EFFORT_LEVELS に足し忘れたら、右辺が never になって型エラーになる
const _allEffortsListed: [Exclude<Effort, (typeof EFFORT_LEVELS)[number]>] extends [never]
  ? true
  : never = true;

const EFFORT_ORDER: readonly Effort[] = EFFORT_LEVELS;

/** 知らない値（未知のレベル・文字列以外）を弾く。 */
export function isEffort(value: unknown): value is Effort {
  return typeof value === "string" && (EFFORT_ORDER as readonly string[]).includes(value);
}

/**
 * 思考レベルの初期値（upstream の既定。モデルごと）。
 * デプロイごとに env MODEL_EFFORTS で上書きできる（resolveEfforts）。さらにタスクごとに、task_start の effort で上書きできる
 * （そのモデルが受け付けるレベルだけ。supportedEfforts）。
 * 思考のトークンは出力として課金されるので、考える量が多いほど費用が増える。
 */
export const EFFORTS: Readonly<Record<string, Effort>> = {
  "anthropic/claude-haiku-5-5": "low",
  "anthropic/claude-sonnet-5-5": "high",
  "anthropic/claude-opus-5-5": "medium",
  "anthropic/claude-fable-5-1": "low",
  // 新しい版は同系統の既存のモデルと同じ（fable-5-2 = fable-5-1、gpt-6.2-sol = gpt-6.1-sol、gpt-6.2-astra・gpt-6.3-astra = gpt-6-astra）。
  // gpt-6.1-terra は sol の半額の中位のモデルなので sol と同じ medium（luna は最安なので low）
  "anthropic/claude-fable-5-2": "low",
  "openai/gpt-6-luna": "low",
  "openai/gpt-6-sol": "medium",
  "openai/gpt-6.1-sol": "medium",
  "openai/gpt-6.2-sol": "medium",
  "openai/gpt-6-astra": "low",
  "openai/gpt-6.2-astra": "low",
  "openai/gpt-6.3-astra": "low",
  "openai/gpt-6.1-terra": "medium",
  // Gemini 4（決裁 04）: 思考はオフにできない（カタログの off が null）。3 つとも low
  "google/gemini-4-carbon": "low",
  "google/gemini-4-neon": "low",
  "google/gemini-4-hydrogen": "low",
  // Workers AI: low から。gemma は high（pi-ai 1.3.0 の Workers AI のレジストリでは off / high だけで、low を受け付けなかった）
  "workers-ai/@cf/openai/gpt-oss-120b": "low",
  "workers-ai/@cf/openai/gpt-oss-20b": "low",
  "workers-ai/@cf/qwen/qwen3.8-27b": "low",
  "workers-ai/@cf/zai-org/glm-4.7-flash": "low",
  "workers-ai/@cf/google/gemma-4-26b-a4b-it": "high",
};

/**
 * そのモデルが受け付ける思考レベル（pi-ai の getSupportedThinkingLevels と同じ規則）。
 * thinkingLevelMap が null のレベルは不可（fable・astra の off、luna / sol の minimal）。xhigh / max は map に載っているものだけ。
 * 許可リストに無い・カタログに無いモデルは空。
 */
export function supportedEfforts(modelId: string): Effort[] {
  const info = INFOS.get(modelId);
  if (!info) return [];
  if (!info.reasoning) return ["off"];
  return EFFORT_ORDER.filter((level) => {
    const mapped = info.thinkingLevelMap[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/**
 * env MODEL_EFFORTS（`<モデルの id>=<レベル>` のカンマ区切り。例 `anthropic/claude-sonnet-5-5=medium,anthropic/claude-haiku-5-5=off`）を
 * 初期値に重ねた最終の値を返す。同じモデルを複数回書いたら後が勝つ。
 * 不正な項目（書式の誤り・許可リストに無いモデル・知らないレベル・そのモデルが受け付けないレベル）は無視して初期値のままにし、
 * 無視した項目を ignored に返す（起動はエラーにしない。AGENT_MODELS と同じ流儀。呼び出し側がログに出す）。
 */
export function resolveEfforts(raw: string | undefined): {
  efforts: Readonly<Record<string, Effort>>;
  ignored: string[];
} {
  const efforts: Record<string, Effort> = { ...EFFORTS };
  const ignored: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    const item = part.trim();
    if (item === "") continue;
    const pieces = item.split("=");
    const id = pieces[0]?.trim() ?? "";
    const level = pieces[1]?.trim() ?? "";
    if (
      pieces.length !== 2 ||
      !INFOS.has(id) ||
      !(EFFORT_ORDER as readonly string[]).includes(level) ||
      !supportedEfforts(id).includes(level as Effort)
    ) {
      ignored.push(item);
      continue;
    }
    efforts[id] = level as Effort;
  }
  return { efforts, ignored };
}

/** モデルの最終の思考レベル（MODEL_EFFORTS の上書き込み）。許可リストに無いモデルは undefined。 */
export function effortFor(modelId: string, raw: string | undefined): Effort | undefined {
  if (!Object.hasOwn(EFFORTS, modelId)) return undefined;
  return resolveEfforts(raw).efforts[modelId];
}

/**
 * env CONSULT_EFFORT（consult の既定の思考レベル）。未設定・空は medium。不正な値は medium にして invalid: true を返す
 * （起動はエラーにしない。呼び出し側が警告のログを出す）。
 */
export function parseConsultEffort(raw: string | undefined): { effort: Effort; invalid: boolean } {
  const v = raw?.trim();
  if (v === undefined || v === "") return { effort: "medium", invalid: false };
  if (isEffort(v)) return { effort: v, invalid: false };
  return { effort: "medium", invalid: true };
}

const finite = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

/**
 * 実費（USD）。pi-ai の calculateCost と同じ規則: 入力側の合計（input + cacheRead + cacheWrite）が
 * tier の inputTokensAbove を超えたら、いちばん高いしきい値の tier の単価を全体に使う。
 */
export function computeCostUsd(price: ModelPrice, usage: TokenUsage): number {
  const input = finite(usage.input);
  const output = finite(usage.output);
  const cacheRead = finite(usage.cacheRead);
  const cacheWrite = finite(usage.cacheWrite);
  const total = input + cacheRead + cacheWrite;
  let rates = {
    input: price.inputPerMTok,
    output: price.outputPerMTok,
    cacheRead: price.cacheReadPerMTok,
    cacheWrite: price.cacheWritePerMTok,
  };
  let matched = -1;
  for (const t of price.tiers) {
    if (total > t.inputTokensAbove && t.inputTokensAbove > matched) {
      matched = t.inputTokensAbove;
      rates = {
        input: t.inputPerMTok,
        output: t.outputPerMTok,
        cacheRead: t.cacheReadPerMTok,
        cacheWrite: t.cacheWritePerMTok,
      };
    }
  }
  return (
    (input * rates.input +
      output * rates.output +
      cacheRead * rates.cacheRead +
      cacheWrite * rates.cacheWrite) /
    1_000_000
  );
}

export {
  estimateCallCostUsd,
  estimateTokens,
  maxOutputTokensWithin,
  REQUEST_OVERHEAD_TOKENS,
} from "./estimate";
// Sandbox コンテナの大きさと単価（D13）。deploy:config（scripts/*.mjs）も同じ表を読むので、依存のない別ファイルに置く。
export {
  DEFAULT_MAX_SANDBOX_INSTANCE,
  DEFAULT_SANDBOX_INSTANCE,
  isSandboxPromotionReason,
  isSandboxPromotionTrigger,
  isSelectableSandboxInstance,
  listSandboxInstances,
  resolveMaxSandboxInstance,
  resolveSandboxInstance,
  SANDBOX_INSTANCES,
  SANDBOX_PRICE,
  SANDBOX_PROMOTION_REASONS,
  SANDBOX_PROMOTION_TRIGGERS,
  type SandboxInstance,
  type SandboxInstanceInfo,
  type SandboxPromotionReason,
  type SandboxPromotionTrigger,
  SELECTABLE_SANDBOX_INSTANCES,
  type SelectableSandboxInstance,
  sandboxInstanceSpec,
  sandboxUsdPerHour,
  selectableSandboxInstancesUpTo,
} from "./sandbox";
