// pnpm の歯止めの設定の検査（pnpm-guards-lib.mjs）の Unit テスト（node:test。外部 I/O なし）。
// 本物の pnpm-workspace.yaml と本物の pnpm での検査は pnpm-guards.test.mjs（mise run test:guards）。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findGuardProblems, requiredAgeMinutes, withoutSettings } from "./pnpm-guards-lib.mjs";

const GOOD = `packages:
  - apps/*
# 理由
strictPeerDependencies: true
minimumReleaseAge: 4320 # 3 日
patchedDependencies:
  'a@1.0.0': patches/a.patch
`;
const EXCLUDE = (...items) =>
  `${GOOD}minimumReleaseAgeExclude:\n${items.map((i) => `  - ${i}\n`).join("")}`;

describe("findGuardProblems: 2 つの設定", () => {
  it("正しい設定は問題なし", () => {
    assert.deepEqual(findGuardProblems(GOOD), []);
  });
  it("無い・値が違うと問題になる", () => {
    for (const bad of [
      GOOD.replace("strictPeerDependencies: true\n", ""),
      GOOD.replace("strictPeerDependencies: true", "strictPeerDependencies: false"),
      GOOD.replace("strictPeerDependencies: true", "# strictPeerDependencies: true"),
      GOOD.replace("minimumReleaseAge: 4320 # 3 日\n", ""),
      GOOD.replace("4320", "1440"),
      GOOD.replace("4320", "432"),
    ])
      assert.equal(findGuardProblems(bad).length, 1, bad);
  });
  it("値を長くするのは構わない", () => {
    assert.deepEqual(findGuardProblems(GOOD.replace("4320", "10080")), []);
  });
});

describe("findGuardProblems: 歯止めを弱める設定", () => {
  it("あるだけで問題になる", () => {
    for (const line of [
      "trustLockfile: true",
      '"trustLockfile": true',
      "'trustLockfile': true",
      "trustLockfile: false",
      "allowUnusedPatches: true",
      "minimumReleaseAgeStrict: false",
      "minimumReleaseAgeStrict: no",
      "peerDependencyRules:\n  ignoreMissing:\n    - react",
      'peerDependencyRules: { allowAny: ["*"] }',
    ])
      assert.equal(findGuardProblems(`${GOOD}${line}\n`).length, 1, line);
  });
  it("minimumReleaseAgeStrict: true は構わない", () => {
    assert.deepEqual(findGuardProblems(`${GOOD}minimumReleaseAgeStrict: true\n`), []);
  });
});

describe("findGuardProblems: minimumReleaseAgeExclude", () => {
  it("版まで書いたものは通る", () => {
    const text = EXCLUDE(
      "left-pad@1.3.0",
      '"@scope/name@1.2.3-beta.1"',
      "'a@1.0.0 || 1.0.1'",
      "b@2.0.0 # 急ぎの修正",
    );
    assert.deepEqual(findGuardProblems(text), []);
  });
  it("名前だけ・ワイルドカード・範囲は落とす", () => {
    for (const item of [
      "left-pad",
      "'@scope/name'",
      "'*'",
      "'@scope/*'",
      "'@scope/*@1.0.0'",
      "a@latest",
      "'a@^1.0.0'",
      "'a@1'",
      "'a@1.x'",
      "'a@*'",
      "'a@1.0.0 || *'",
      "'!a@1.0.0'",
    ])
      assert.equal(findGuardProblems(EXCLUDE(item)).length, 1, item);
  });
  it("良いものに混ざった 1 つも見つける", () => {
    assert.equal(findGuardProblems(EXCLUDE("a@1.0.0", "b", "c@1.0.0")).length, 1);
  });
  it("1 行で書いた一覧は読まずに落とす（読み違えて通さない）", () => {
    assert.equal(findGuardProblems(`${GOOD}minimumReleaseAgeExclude: ["a@1.0.0"]\n`).length, 1);
  });
});

describe("requiredAgeMinutes", () => {
  it("設定の値。3 日より短い・無い・数でないときは 3 日（縮めたときに、検査の境界まで一緒に縮まないように）", () => {
    assert.equal(requiredAgeMinutes(GOOD), 4320);
    assert.equal(requiredAgeMinutes(GOOD.replace("4320", "10080")), 10080);
    assert.equal(requiredAgeMinutes(GOOD.replace("4320", "1440")), 4320);
    assert.equal(requiredAgeMinutes(GOOD.replace("4320", "abc")), 4320);
    assert.equal(requiredAgeMinutes(withoutSettings(GOOD, ["minimumReleaseAge"])), 4320);
  });
});

describe("設定の読み取り", () => {
  it("同じ設定が 2 回ある・読めない行があるときは例外", () => {
    assert.throws(() => findGuardProblems(`${GOOD}minimumReleaseAge: 0\n`));
    assert.throws(() => findGuardProblems(`${GOOD}{ trustLockfile: true }\n`));
    assert.throws(() => findGuardProblems(`${GOOD}<<: *base\n`));
  });
  it("withoutSettings は、指定した設定を中身ごと外し、ほかを残す", () => {
    const text = withoutSettings(GOOD, ["packages", "patchedDependencies"]);
    assert.doesNotMatch(text, /packages|apps|patches/);
    assert.deepEqual(findGuardProblems(text), []);
    assert.equal(findGuardProblems(withoutSettings(text, ["minimumReleaseAge"])).length, 1);
  });
});
