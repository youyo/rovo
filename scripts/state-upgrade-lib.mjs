// 直前の版の状態を開く検査（state-upgrade.mjs）の判断。純粋な関数だけ（git も pnpm もファイルも触らない）。
// どの判断も、分からないときは失敗する。黙って飛ばすと、確かめていないのに緑になる。

/** コマンドライン引数の解析（--base <ref> / --base=<ref>）。 */
export function parseArgs(argv) {
  const out = { base: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error("--base には ref が要ります");
      out.base = v;
    } else if (a.startsWith("--base=")) {
      out.base = a.slice("--base=".length);
      if (!out.base) throw new Error("--base には ref が要ります");
    } else throw new Error(`未知のオプション: ${a}`);
  }
  return out;
}

/**
 * 状態を作る側の版（base）の ref を決める。
 * CI では HEAD^1（PR の checkout は merge commit なので第 1 親が base、main への push では直前の main）。
 * 手元では origin/main との merge-base、それが HEAD と同じなら HEAD^1。
 * @param {{ explicit?: string, ci: boolean, head: string, mergeBase?: string }} input
 */
export function chooseBase({ explicit, ci, head, mergeBase }) {
  if (explicit) return explicit;
  if (ci) return "HEAD^1";
  if (!mergeBase) {
    throw new Error("origin/main との merge-base が分かりません。--base <ref> で指定してください");
  }
  return mergeBase === head ? "HEAD^1" : mergeBase;
}

/**
 * 状態を書き出すテストをどちらの木から使うか。base に有れば base のもの（支えの helper と版が揃う）。
 * base にまだ無いときだけ、いまのツリーのものを base に写す。
 * @param {{ tests: boolean, config: boolean }} base base の木に test/upgrade/ と vitest.upgrade.config.ts があるか
 */
export function chooseWriter({ tests, config }) {
  if (tests && config) return "base";
  if (!tests && !config) return "current";
  throw new Error("base に test/upgrade/ と vitest.upgrade.config.ts の片方だけがあります");
}

const STATES = [
  { name: "waiting", phase: "input_required" },
  { name: "completed", phase: "completed" },
];

/**
 * base が書き出した JSON が足りているか（問題の一覧。空なら足りている）。
 * 形式の版が読む側に合うかは、開くテストが確かめる（版の値を持つのはテスト側だけ）。
 * @param {string | undefined} text ファイルの中身。ファイルが無ければ undefined
 */
export function findStateProblems(text) {
  if (text === undefined) return ["書き出しの JSON がありません"];
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return [`書き出しの JSON が読めません: ${e.message}`];
  }
  const problems = [];
  if (typeof data?.format !== "number") problems.push("形式の版（format）がありません");
  for (const { name, phase } of STATES) {
    const state = data?.states?.[name];
    if (!state) {
      problems.push(`${name} の状態がありません`);
      continue;
    }
    const tables = state.db?.tables ?? [];
    if (!tables.some((t) => t.name.startsWith("pi_") && t.rows.length > 0)) {
      problems.push(`${name}: pi_ の表に行がありません`);
    }
    if (state.events?.phase !== phase) {
      problems.push(`${name}: phase が ${phase} ではありません（${state.events?.phase}）`);
    }
  }
  return problems;
}

const describeSide = ({ label, versions }) =>
  `${label}（${Object.entries(versions)
    .map(([name, v]) => `${name} ${v}`)
    .join("・")}）`;

/** どの版で作り、どの版で開いたかの 1 行。 */
export function formatVersions(made, opened) {
  return `作った版: ${describeSide(made)} → 開いた版: ${describeSide(opened)}`;
}
