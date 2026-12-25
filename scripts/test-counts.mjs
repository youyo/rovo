// テストの件数の下限の検査（mise run test:counts:unit / test:counts:e2e / test:counts:docker / test:counts:full）。
// vitest・@cloudflare/vitest-plugin・Playwright の更新で、テストが黙って走らなくなっても CI は緑のままになる。
// 各テストのタスクが書き出した結果から合格した件数を数え、test-counts.json の下限を下回ったら落とす。
// 読んだ結果は、判定に関わらず消す。テストを流し直さずに、古い結果でもう一度通ることが無いようにするため。
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { judgeCounts, resultFileName } from "./test-counts-lib.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    dir: {
      type: "string",
      default: fileURLToPath(new URL("../test-results/counts", import.meta.url)),
    },
  },
});
const table = JSON.parse(readFileSync(new URL("./test-counts.json", import.meta.url), "utf8"));
const [group] = positionals;
if (positionals.length !== 1 || !Object.hasOwn(table, group)) {
  console.error(`使い方: node scripts/test-counts.mjs <${Object.keys(table).join("|")}>`);
  process.exit(2);
}

const results = judgeCounts(table[group], (task) => {
  const path = join(values.dir, resultFileName(task));
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return undefined;
    throw e;
  } finally {
    rmSync(path, { force: true });
  }
});
for (const r of results)
  console.log(
    `${r.ok ? "ok" : "NG"} ${r.task}: 合格 ${r.passed ?? "?"} 件 / 下限 ${r.min} 件${r.reason ? `（${r.reason}）` : ""}`,
  );
if (results.some((r) => !r.ok)) {
  console.error(
    [
      "テストが走っていないか、一部のファイルだけを流した結果を数えている。対象のタスクを引数なしで流してから数え直す。",
      "意図してテストを減らしたときだけ、scripts/test-counts.json の下限を直す（いまの件数の 9 割、切り捨て）。",
    ].join("\n"),
  );
  process.exitCode = 1;
}
