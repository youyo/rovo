// infra/main.tf の prevent_destroy を調べる純粋な関数。
// HCL のパーサーは依存に無いので、ブロックの入れ子が分かるだけの字句に分けて読む。
// コメント・文字列・ヒアドキュメントの中身は構造として扱わない。最後まで読めないときは例外にする。

/** 作り直すと戻せない資源。理由は infra/main.tf の冒頭 */
export const PROTECTED_RESOURCES = [
  "cloudflare_r2_bucket.archive",
  "cloudflare_r2_bucket.audit",
  "cloudflare_workers_kv_namespace.oauth",
  "cloudflare_ai_gateway.this",
  "cloudflare_ai_gateway.web",
  "cloudflare_api_token.ai_gateway_read",
];

// 中身を持つので、新しく増えた資源にも求める種類
const PROTECTED_TYPES = [
  "cloudflare_r2_bucket",
  "cloudflare_workers_kv_namespace",
  "cloudflare_ai_gateway",
];

/** text[start] の引用符から始まる文字列の、閉じた次の位置。${…} の中の文字列と波括弧もたどる */
function endOfString(text, start) {
  let i = start + 1;
  while (i < text.length && text[i] !== "\n") {
    if (text[i] === '"') return i + 1;
    if (text[i] === "\\") i += 2;
    else if (/^(\$\$|%%)\{/.test(text.slice(i, i + 3))) i += 3;
    else if (/^[$%]\{/.test(text.slice(i, i + 2))) i = endOfTemplate(text, i + 2);
    else i += 1;
  }
  throw new Error("閉じていない文字列がある");
}

function endOfTemplate(text, start) {
  let depth = 1;
  let i = start;
  while (i < text.length) {
    if (text[i] === '"') {
      i = endOfString(text, i);
      continue;
    }
    if (text[i] === "{") depth += 1;
    if (text[i] === "}") depth -= 1;
    i += 1;
    if (depth === 0) return i;
  }
  throw new Error("閉じていない ${ がある");
}

/** { type: "word" | "string" | "other", value } の配列。改行は value が "\n" の other */
function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    let m = /^(?:[^\S\n]+|#.*|\/\/.*)/.exec(rest);
    if (m) {
      i += m[0].length;
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new Error("閉じていないコメントがある");
      i = end + 2;
      continue;
    }
    if (text[i] === '"') {
      const end = endOfString(text, i);
      tokens.push({ type: "string", value: text.slice(i + 1, end - 1) });
      i = end;
      continue;
    }
    m = /^<<-?([\w-]+)[^\S\n]*\n/.exec(rest);
    if (m) {
      const end = new RegExp(`^[^\\S\\n]*${m[1]}[^\\S\\n]*$`, "m").exec(rest.slice(m[0].length));
      if (!end) throw new Error("閉じていないヒアドキュメントがある");
      tokens.push({ type: "string", value: "" });
      i += m[0].length + end.index + end[0].length;
      continue;
    }
    m = /^[A-Za-z_][\w-]*/.exec(rest);
    tokens.push(m ? { type: "word", value: m[0] } : { type: "other", value: text[i] });
    i += m ? m[0].length : 1;
  }
  return tokens;
}

/** 資源ごとに { address, type, guarded }。guarded は、直下の lifecycle の直下に prevent_destroy = true があること */
function parseResources(text) {
  const resources = [];
  // 開いている波括弧ごとの、直前に書かれた字句（ブロックなら種類とラベル、オブジェクトなら名前と =）
  const open = [];
  let line = [];
  for (const token of [...tokenize(text), { type: "other", value: "\n" }]) {
    const { type, value } = token;
    if (type !== "other" || !["{", "}", "\n"].includes(value)) {
      line.push(token);
      continue;
    }
    if (value === "{") {
      open.push(line);
      if (open.length === 1 && line[0]?.value === "resource" && line.length === 3)
        resources.push({
          address: `${line[1].value}.${line[2].value}`,
          type: line[1].value,
          guarded: false,
        });
    } else {
      // 改行か閉じ括弧で 1 つの設定が終わる
      if (
        open.length === 2 &&
        open[0][0]?.value === "resource" &&
        open[1].length === 1 &&
        open[1][0].value === "lifecycle" &&
        line.map((t) => (t.type === "string" ? '""' : t.value)).join(" ") ===
          "prevent_destroy = true"
      )
        resources.at(-1).guarded = true;
      if (value === "}" && !open.pop()) throw new Error("対応しない } がある");
    }
    line = [];
  }
  if (open.length > 0) throw new Error("閉じていない { がある");
  return resources;
}

/** prevent_destroy = true が付いていない（または見つからない）資源のアドレスを返す。空なら問題なし */
export function findUnprotectedResources(text) {
  const resources = parseResources(text);
  const missing = PROTECTED_RESOURCES.filter(
    (address) => !resources.some((r) => r.address === address),
  );
  const unguarded = resources
    .filter((r) => PROTECTED_RESOURCES.includes(r.address) || PROTECTED_TYPES.includes(r.type))
    .filter((r) => !r.guarded)
    .map((r) => r.address);
  return [...missing, ...unguarded];
}
