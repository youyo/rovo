// テストの件数の下限の判定（純粋な関数だけ。読み込みと終了コードは test-counts.mjs）。
// 数えるのは実際に合格したテスト。skip・todo・失敗は数えない。

/** 結果のファイル名。mise.toml の各テストのタスクが、同じ名前で書き出す */
export const resultFileName = (task) => `${task.replaceAll(":", "-")}.json`;

const list = (value, name) => {
  if (!Array.isArray(value)) throw new Error(`${name} が配列でない`);
  return value;
};

const countVitest = (report) =>
  list(report.testResults, "testResults")
    .flatMap((file) => list(file.assertionResults, "assertionResults"))
    .filter((t) => t.status === "passed").length;

/** test.fail() の付いたテストは、期待どおり失敗しても合格に数えない（最後の結果が passed のものだけ） */
const countPlaywrightSuite = (suite) => {
  const own = list(suite.specs, "specs")
    .flatMap((spec) => list(spec.tests, "tests"))
    .filter(
      (t) => t.status !== "unexpected" && list(t.results, "results").at(-1)?.status === "passed",
    );
  return (suite.suites ?? []).reduce((n, s) => n + countPlaywrightSuite(s), own.length);
};

/** vitest か Playwright の JSON の結果（文字列）から、合格した件数を返す。知らない形は例外 */
export function countPassed(text) {
  const report = JSON.parse(text);
  if (report?.testResults !== undefined) return countVitest(report);
  if (report?.suites !== undefined)
    return list(report.suites, "suites").reduce((n, s) => n + countPlaywrightSuite(s), 0);
  throw new Error("vitest でも Playwright でもない形");
}

/**
 * 下限の表（タスク名 → 下限）と、結果の文字列を返す関数（無ければ undefined）を比べる。
 * 返すのは { task, min, ok, passed?, reason? } の配列。
 */
export function judgeCounts(minimums, readResult) {
  const entries = Object.entries(minimums ?? {});
  if (entries.length === 0) throw new Error("下限の表が空");
  return entries.map(([task, min]) => {
    if (!Number.isInteger(min) || min < 1) throw new Error(`${task} の下限が 1 以上の整数でない`);
    const text = readResult(task);
    if (text === undefined) return { task, min, ok: false, reason: "結果のファイルが無い" };
    let passed;
    try {
      passed = countPassed(text);
    } catch (e) {
      return { task, min, ok: false, reason: `結果のファイルが読めない: ${e.message}` };
    }
    if (passed < min)
      return { task, min, ok: false, passed, reason: "合格した件数が下限より少ない" };
    return { task, min, ok: true, passed };
  });
}
