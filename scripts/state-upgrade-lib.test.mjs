// 直前の版の状態を開く検査（state-upgrade.mjs）の判断の Unit テスト（node:test。git も pnpm も呼ばない）。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  chooseBase,
  chooseWriter,
  findStateProblems,
  formatVersions,
  parseArgs,
} from "./state-upgrade-lib.mjs";

describe("parseArgs", () => {
  it("--base <ref> と --base=<ref> を受け付け、無ければ undefined", () => {
    assert.deepEqual(parseArgs([]), { base: undefined });
    assert.deepEqual(parseArgs(["--base", "abc^"]), { base: "abc^" });
    assert.deepEqual(parseArgs(["--base=abc^"]), { base: "abc^" });
  });
  it("値の無い --base と未知のオプションは失敗する（黙って既定の base にしない）", () => {
    for (const argv of [["--base"], ["--base="], ["--base", "--x"], ["--bsae", "a"], ["a"]]) {
      assert.throws(() => parseArgs(argv), argv.join(" "));
    }
  });
});

describe("chooseBase: 比べる相手", () => {
  const head = "h".repeat(40);
  const other = "m".repeat(40);

  it("明示の --base が最優先", () => {
    assert.equal(chooseBase({ explicit: "v1", ci: true, head, mergeBase: other }), "v1");
    assert.equal(chooseBase({ explicit: "v1", ci: false, head, mergeBase: undefined }), "v1");
  });
  it("CI では HEAD^1（PR の merge commit の第 1 親 = base、main への push では直前の main）", () => {
    assert.equal(chooseBase({ ci: true, head, mergeBase: other }), "HEAD^1");
  });
  it("手元では origin/main との merge-base", () => {
    assert.equal(chooseBase({ ci: false, head, mergeBase: other }), other);
  });
  it("merge-base が HEAD と同じ（main の上）なら HEAD^1", () => {
    assert.equal(chooseBase({ ci: false, head, mergeBase: head }), "HEAD^1");
  });
  it("手元で merge-base が分からなければ失敗する（黙って飛ばさない）", () => {
    assert.throws(() => chooseBase({ ci: false, head, mergeBase: undefined }), /--base/);
  });
});

describe("chooseWriter: 状態を書き出すテストをどちらの木から使うか", () => {
  it("base にテストと設定があれば base のもの", () => {
    assert.equal(chooseWriter({ tests: true, config: true }), "base");
  });
  it("base にどちらも無いときだけ、いまのツリーのものを写す", () => {
    assert.equal(chooseWriter({ tests: false, config: false }), "current");
  });
  it("base に片方だけあるのは想定外なので失敗する", () => {
    assert.throws(() => chooseWriter({ tests: true, config: false }), /片方/);
    assert.throws(() => chooseWriter({ tests: false, config: true }), /片方/);
  });
});

const state = (extra = {}) => ({
  db: {
    tables: [
      { name: "agent_events", rows: [[1]] },
      { name: "pi_documents", rows: [[1]] },
    ],
    indexes: [],
    kv: [],
  },
  ...extra,
});
const good = () => ({
  format: 1,
  states: {
    waiting: state({ events: { phase: "input_required" } }),
    completed: state({ events: { phase: "completed" }, result: { status: "completed" } }),
  },
});

describe("findStateProblems: 書き出された JSON が足りているか", () => {
  const problems = (v) => findStateProblems(JSON.stringify(v)).join("\n");

  it("2 つの状態がそろっていれば問題なし", () => {
    assert.deepEqual(findStateProblems(JSON.stringify(good())), []);
  });
  it("JSON が無い・壊れている", () => {
    assert.match(findStateProblems(undefined).join(), /JSON がありません/);
    assert.match(findStateProblems("{").join(), /読めません/);
  });
  it("形式の版（format）が無い", () => {
    const v = good();
    delete v.format;
    assert.match(problems(v), /format/);
  });
  it("状態が欠けている", () => {
    for (const name of ["waiting", "completed"]) {
      const v = good();
      delete v.states[name];
      assert.match(problems(v), new RegExp(`${name} の状態がありません`));
    }
  });
  it("Pi の表が無い・空なら、状態が足りない", () => {
    const none = good();
    none.states.waiting.db.tables = [{ name: "agent_events", rows: [[1]] }];
    assert.match(problems(none), /waiting: pi_ の表に行がありません/);
    const empty = good();
    empty.states.completed.db.tables[1].rows = [];
    assert.match(problems(empty), /completed: pi_ の表に行がありません/);
  });
  it("phase が狙いと違う（回答待ち・完了まで進んでいない）", () => {
    const v = good();
    v.states.waiting.events.phase = "running";
    v.states.completed.events.phase = "failed";
    assert.match(problems(v), /waiting: phase が input_required ではありません（running）/);
    assert.match(problems(v), /completed: phase が completed ではありません（failed）/);
  });
});

describe("formatVersions", () => {
  it("作った版と開いた版を 1 行で出す", () => {
    const line = formatVersions(
      { label: "abc1234", versions: { "pi-durable": "1.0.0", agents: "0.1.0" } },
      { label: "作業ツリー", versions: { "pi-durable": "1.1.0", agents: "0.2.0" } },
    );
    assert.equal(
      line,
      "作った版: abc1234（pi-durable 1.0.0・agents 0.1.0） → 開いた版: 作業ツリー（pi-durable 1.1.0・agents 0.2.0）",
    );
    assert.ok(!line.includes("\n"));
  });
});
