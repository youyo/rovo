// テストの件数の下限（test:counts:*）の Unit テスト（node:test）。
// 判定は純粋な関数（test-counts-lib.mjs）、読み込みと終了コードは一時ディレクトリで本物の CLI を動かして確かめる。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { countPassed, judgeCounts, resultFileName } from "./test-counts-lib.mjs";

const vitestReport = (...statuses) =>
  JSON.stringify({ testResults: [{ assertionResults: statuses.map((status) => ({ status })) }] });

const playwrightReport = (...tests) =>
  JSON.stringify({
    suites: [
      {
        specs: [],
        suites: [
          {
            specs: tests.map(([status, ...results]) => ({
              tests: [{ status, results: results.map((r) => ({ status: r })) }],
            })),
          },
        ],
      },
    ],
  });

describe("countPassed", () => {
  it("vitest: 合格だけを数える（skip・todo・失敗は数えない）", () => {
    const text = vitestReport("passed", "passed", "skipped", "pending", "todo", "failed");
    assert.equal(countPassed(text), 2);
  });
  it("vitest: 複数のファイルを合計する", () => {
    const text = JSON.stringify({
      testResults: [
        { assertionResults: [{ status: "passed" }] },
        { assertionResults: [{ status: "passed" }, { status: "passed" }] },
      ],
    });
    assert.equal(countPassed(text), 3);
  });
  it("playwright: 入れ子の suite の合格だけを数える（skip・失敗は数えない）", () => {
    const text = playwrightReport(
      ["expected", "passed"],
      ["flaky", "failed", "passed"],
      ["skipped", "skipped"],
      ["unexpected", "failed"],
      // test.fail() の付いたテスト。期待どおり失敗しても、逆に通ってしまっても、合格ではない
      ["expected", "failed"],
      ["unexpected", "passed"],
      ["skipped"],
    );
    assert.equal(countPassed(text), 2);
  });
  it("JSON として読めない・知らない形は例外（0 件とは区別する）", () => {
    for (const text of ["", "{", "null", "[]", "{}", '{"testResults":{}}', '{"testResults":[{}]}'])
      assert.throws(() => countPassed(text), undefined, text);
  });
});

describe("judgeCounts", () => {
  const read = (texts) => (task) => texts[task];

  it("下限ちょうどは通り、1 件でも下回れば落ちる", () => {
    const min = { a: 2, b: 3 };
    const two = vitestReport("passed", "passed");
    const results = judgeCounts(min, read({ a: two, b: two }));
    assert.deepEqual(
      results.map((r) => [r.task, r.ok, r.passed]),
      [
        ["a", true, 2],
        ["b", false, 2],
      ],
    );
  });
  it("結果が無い・壊れているときは落ちる", () => {
    const results = judgeCounts({ a: 1, b: 1 }, read({ b: "{" }));
    assert.deepEqual(
      results.map((r) => r.ok),
      [false, false],
    );
    assert.match(results[0].reason, /結果のファイルが無い/);
    assert.match(results[1].reason, /読めない/);
  });
  it("0 件は落ちる", () => {
    const [r] = judgeCounts({ a: 1 }, read({ a: '{"testResults":[]}' }));
    assert.equal(r.ok, false);
  });
  it("表が空・下限が 1 未満や整数でないときは例外（何も確かめずに通さない）", () => {
    for (const min of [undefined, {}, { a: 0 }, { a: -1 }, { a: 1.5 }, { a: "10" }, { a: null }])
      assert.throws(() => judgeCounts(min, read({ a: vitestReport("passed") })));
  });
});

describe("CLI", () => {
  const cli = fileURLToPath(new URL("./test-counts.mjs", import.meta.url));
  const table = JSON.parse(readFileSync(new URL("./test-counts.json", import.meta.url), "utf8"));
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rovo-counts-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args, "--dir", dir], { encoding: "utf8" });
  const write = (task, passed) =>
    writeFileSync(
      join(dir, resultFileName(task)),
      vitestReport(...Array.from({ length: passed }, () => "passed")),
    );
  const writeAll = (group) => {
    for (const [task, min] of Object.entries(table[group])) write(task, min);
  };

  it("表は、数える対象のタスクをすべて持つ", () => {
    assert.deepEqual(Object.keys(table.unit), [
      "test:unit:gateway",
      "test:unit:agent",
      "test:unit:web",
      "test:unit:dashboard",
    ]);
    assert.deepEqual(Object.keys(table.e2e), ["test:e2e:gateway", "test:e2e:dashboard"]);
    assert.deepEqual(Object.keys(table.docker), ["test:e2e:docker"]);
    assert.deepEqual(Object.keys(table.full), ["test:e2e:full"]);
  });
  it("Docker の E2E の 2 つは、別々の job で流すので片方の結果だけで判定できる", () => {
    writeAll("docker");
    const docker = run("docker");
    assert.equal(docker.status, 0, docker.stdout + docker.stderr);
    assert.equal(run("full").status, 1);
    writeAll("full");
    const full = run("full");
    assert.equal(full.status, 0, full.stdout + full.stderr);
  });
  it("全部が下限以上なら 0。読んだ結果は消すので、続けてもう一度数えると落ちる", () => {
    writeAll("unit");
    const first = run("unit");
    assert.equal(first.status, 0, first.stdout + first.stderr);
    for (const task of Object.keys(table.unit))
      assert.equal(existsSync(join(dir, resultFileName(task))), false);
    assert.equal(run("unit").status, 1);
  });
  it("1 つでも下回れば 1 で、足りないタスクと件数を出す", () => {
    writeAll("unit");
    const min = table.unit["test:unit:web"];
    write("test:unit:web", min - 1);
    const r = run("unit");
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, new RegExp(`test:unit:web.*${min - 1}.*${min}`));
  });
  it("知らない組の名前・引数なしは落ちる", () => {
    assert.notEqual(run("nope").status, 0);
    assert.notEqual(run().status, 0);
  });
});
