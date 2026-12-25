// pnpm-workspace.yaml の歯止めの設定を調べる純粋な関数。
// YAML のパーサーは依存に無く、ここで要るのは一番上の階層の設定だけなので、行で読む。
// 読めない書き方は例外か問題として扱う（読み違えて、緩んだ設定を通さないため）。

const KEY = /^(?:"([\w-]+)"|'([\w-]+)'|([\w-]+)):(?:\s+(.*))?$/;

const stripComment = (s) => s.replace(/(^|\s)#.*$/, "").trim();
const unquote = (s) => s.replace(/^(["'])(.*)\1$/, "$2");

/** 一番上の階層の設定ごとに { key, value（同じ行の値）, lines（中身も含む元の行） } を返す */
function parseSettings(text) {
  const settings = [];
  for (const line of text.split("\n")) {
    if (/^(\s|#|-(\s|$)|$)/.test(line)) {
      settings.at(-1)?.lines.push(line);
      continue;
    }
    const m = KEY.exec(line);
    if (!m) throw new Error(`pnpm-workspace.yaml に読めない行がある: ${line}`);
    const key = m[1] ?? m[2] ?? m[3];
    if (settings.some((s) => s.key === key))
      throw new Error(`pnpm-workspace.yaml に ${key} が 2 回ある`);
    settings.push({ key, value: stripComment(m[4] ?? ""), lines: [line] });
  }
  return settings;
}

/** 指定した設定を、中身ごと外した文字列を返す */
export function withoutSettings(text, keys) {
  return parseSettings(text)
    .filter((s) => !keys.includes(s.key))
    .map((s) => `${s.lines.join("\n").trimEnd()}\n`)
    .join("");
}

const MIN_RELEASE_AGE_MINUTES = 3 * 24 * 60;

/**
 * 効いているかを確かめる境界（分）。設定の値を使い、3 日より短い・無いときは 3 日にする。
 * 縮めた値に境界を合わせると、「3 日未満の版を止める」ことを確かめられなくなるため。
 */
export function requiredAgeMinutes(text) {
  const value = parseSettings(text).find((s) => s.key === "minimumReleaseAge")?.value ?? "";
  return Math.max(MIN_RELEASE_AGE_MINUTES, /^\d+$/.test(value) ? Number(value) : 0);
}

// あるだけで歯止めが弱まる設定
const FORBIDDEN = {
  trustLockfile: "true だと、lockfile に入った公開直後の版を調べずに入れる",
  allowUnusedPatches: "true だと、版が合わなくなったパッチを当てないまま install が通る",
  peerDependencyRules: "peer の崩れを、指定したものだけ見逃す",
};

const EXACT = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?`;
/** 「名前@版」。版は複数を || でつなげる（pnpm の書き方）。名前だけ・*・範囲は通さない */
const EXACT_PACKAGE = new RegExp(
  String.raw`^(?:@[\w.-]+/)?[\w.-]+@${EXACT}(?:\s*\|\|\s*${EXACT})*$`,
);

/** 歯止めの設定の問題を文字列の配列で返す（空なら問題なし） */
export function findGuardProblems(text) {
  const settings = new Map(parseSettings(text).map((s) => [s.key, s]));
  const problems = [];

  if (settings.get("strictPeerDependencies")?.value !== "true")
    problems.push("strictPeerDependencies: true が無い");

  const age = settings.get("minimumReleaseAge")?.value ?? "";
  if (!/^\d+$/.test(age) || Number(age) < MIN_RELEASE_AGE_MINUTES)
    problems.push(`minimumReleaseAge が ${MIN_RELEASE_AGE_MINUTES}（3 日）以上でない`);

  for (const [key, why] of Object.entries(FORBIDDEN))
    if (settings.has(key)) problems.push(`${key} は書かない（${why}）`);

  // minimumReleaseAge を書けば既定で true。false だと、条件に合う版が無いときに公開直後の版を入れる
  const strict = settings.get("minimumReleaseAgeStrict");
  if (strict && strict.value !== "true")
    problems.push("minimumReleaseAgeStrict を true 以外にしない");

  const exclude = settings.get("minimumReleaseAgeExclude");
  if (exclude?.value)
    problems.push("minimumReleaseAgeExclude は、1 行に 1 つずつ「- 名前@版」で書く");
  for (const line of exclude?.lines.slice(1) ?? []) {
    const item = stripComment(line);
    if (item === "") continue;
    const name = unquote(item.replace(/^-\s+/, ""));
    if (!item.startsWith("-") || !EXACT_PACKAGE.test(name))
      problems.push(`minimumReleaseAgeExclude は「名前@版」で書く（名前だけや * は不可）: ${item}`);
  }
  return problems;
}
