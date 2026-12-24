import {
  abortAllDurableObjects,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { Harness } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearAgentTestOverrides,
  getAgentTestOverrides,
  setAgentTestOverrides,
} from "../../src/agent/deps";
import completedFixture from "./fixtures/pi13/pi13-completed.json";
import waitingFixture from "./fixtures/pi13/pi13-waiting.json";
import {
  ask,
  call,
  clearAgentFixtures,
  type Fixture,
  newFixture,
  report,
  waitForTerminal,
} from "./support/agent-fixture";
import { holdPhysicalAlarms, releasePhysicalAlarms } from "./support/hold-alarm";

/*
 * 依存の更新（agents 0.28.1 → 0.35.0、pi-durable 1.3.0 → 1.8.0）の前に作った DO の SQLite を、今のコードで開く（ADR-02 の PR-1）。
 *
 * fixtures/pi13/ の JSON は、commit 0821756（pi-durable 1.3.0・agents 0.28.1）で、このディレクトリの台本つきの AgentDO を
 * 動かして書き出した DO の SQLite（_cf_ と sqlite_ で始まるもの以外のすべての表と索引。BLOB は {b64}）と、そのときの
 * getResult / getEvents の応答。生成に使った一時的なテスト（コミットしていない）は次の台本で動かした:
 * - pi13-completed: [思考（署名 sig-completed-1）+ write_note, report_completion("finished on 1.3.0")] で完了まで
 * - pi13-waiting: [思考 + write_note, 思考 + ask_parent("which database?", [sqlite, postgres]), 思考 + report_completion]
 *   で回答待ち（input_required）まで。Pi の表は 1.3.0 の形（pi_durable_schema の version 1）
 *
 * G4: 終端の DO（1.3.0 の表）は、0.35.0 のコードの getResult・getEvents・cancel・alarm（先の期限つき）で、結果を返し、
 *     Pi を開かない（pi_ の表は 1 バイトも変わらず、schema の version は 1 のまま）。cf_agents_jobs は agents の移行で変わってよい。
 * G5: 回答待ちの DO（思考の署名 → ツール → 待機）に 0.35.0 で回答したときの振る舞いを記録する（合否ではなく観測）。
 */

type Cell = number | string | null | { b64: string };
type DbDump = {
  tables: { name: string; sql: string | null; columns: string[]; rows: Cell[][] }[];
  indexes: { name: string; sql: string | null }[];
};
type Stub = Fixture["stub"];

let restoreSqlExec: (() => void) | undefined;

afterEach(async () => {
  restoreSqlExec?.();
  restoreSqlExec = undefined;
  releasePhysicalAlarms();
  await clearAgentFixtures();
  clearAgentTestOverrides();
  vi.restoreAllMocks();
});

const decode = (v: Cell): unknown => {
  if (v === null || typeof v !== "object") return v;
  const bin = atob(v.b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
};

const encode = (v: unknown): Cell => {
  if (v instanceof ArrayBuffer) {
    let s = "";
    for (const b of new Uint8Array(v)) s += String.fromCharCode(b);
    return { b64: btoa(s) };
  }
  return v as Cell;
};

/** 生成器と同じ形で DO の SQLite を書き出す（_cf_ と sqlite_ 以外の表と索引） */
function dump(stub: Stub): Promise<DbDump> {
  return runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    const master = [
      ...sql.exec(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
      ),
    ] as { type: string; name: string; sql: string | null }[];
    const tables = master
      .filter((m) => m.type === "table")
      .map((m) => {
        const cur = sql.exec(`SELECT * FROM "${m.name}"`);
        const columns = cur.columnNames;
        const rows = [...cur.raw()].map((r) => (r as unknown[]).map(encode));
        return { name: m.name, sql: m.sql, columns, rows };
      });
    const indexes = master
      .filter((m) => m.type === "index" && m.sql !== null)
      .map((m) => ({ name: m.name, sql: m.sql }));
    return { tables, indexes };
  });
}

/** DO の SQLite を fixture の中身に置き換える（_cf_ と sqlite_ 以外の表を消して作り直す） */
async function restore(stub: Stub, db: DbDump): Promise<void> {
  await runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    const existing = [
      ...sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'",
      ),
    ].map((r) => String(r.name));
    for (const name of existing) sql.exec(`DROP TABLE IF EXISTS "${name}"`);
    // 0.35.0 の Lifecycle は表の移行の版を同期 KV（cf_agents:schema_versions）に持つ。0.28.1 の Lifecycle は KV を
    // 使わなかったので、1.3.0 の時代の DO には無い。置き換えの前にこの DO が作った KV は消す（台本の script: は AgentDO が
    // 使う別物で、fixture の生成時も同じ。消しても newFixture の上書きから読む）
    for (const [key] of state.storage.kv.list()) state.storage.kv.delete(key);
    for (const t of db.tables) {
      if (t.sql === null) throw new Error(`no sql for ${t.name}`);
      sql.exec(t.sql);
      const marks = t.columns.map(() => "?").join(", ");
      const cols = t.columns.map((c) => `"${c}"`).join(", ");
      for (const row of t.rows) {
        sql.exec(`INSERT INTO "${t.name}" (${cols}) VALUES (${marks})`, ...row.map(decode));
      }
    }
    for (const i of db.indexes) if (i.sql !== null) sql.exec(i.sql);
  });
}

const piTables = (db: DbDump) => db.tables.filter((t) => t.name.startsWith("pi_"));

const schemaVersion = (stub: Stub) =>
  runInDurableObject(
    stub,
    (_i, state) =>
      [...state.storage.sql.exec("SELECT version FROM pi_durable_schema")][0]?.version as number,
  );

/** Harness.open と pi_ の表への SQL を数える（agent-do-terminal-harness.test.ts と同じ観測。再起動の前に入れる） */
async function observePi(via: Stub): Promise<{ opens: () => number; piSql: () => string[] }> {
  const open = vi.spyOn(Harness, "open");
  const seen: string[] = [];
  await runInDurableObject(via, (_i, state) => {
    const proto = Object.getPrototypeOf(state.storage.sql) as {
      exec: (query: string, ...bindings: unknown[]) => unknown;
    };
    const original = Object.getOwnPropertyDescriptor(proto, "exec");
    const exec = proto.exec;
    Object.defineProperty(proto, "exec", {
      configurable: true,
      writable: true,
      value(this: unknown, query: string, ...bindings: unknown[]) {
        seen.push(query);
        return exec.call(this, query, ...bindings);
      },
    });
    restoreSqlExec = () => {
      if (original) Object.defineProperty(proto, "exec", original);
    };
  });
  return {
    opens: () => open.mock.calls.length,
    piSql: () => seen.filter((q) => /\bpi_/.test(q)),
  };
}

/** 1.3.0 の時代の DO を作る: 同じ名前の DO の SQLite を fixture で置き換え、戻ったことを確かめてから再起動する */
async function restored(
  fx: Fixture,
  db: DbDump,
  opts: { observe: boolean },
): Promise<{ opens: () => number; piSql: () => string[] } | undefined> {
  await restore(fx.stub, db);
  // 戻した中身が fixture と 1 バイトも違わない（置き換えの検査）
  expect(await dump(fx.stub)).toEqual(db);
  const pi = opts.observe ? await observePi(fx.stub) : undefined;
  await abortAllDurableObjects();
  fx.stub = env.AGENT_DO.getByName(fx.name);
  return pi;
}

const completedDb = completedFixture.db as DbDump;
const waitingDb = waitingFixture.db as DbDump;

/** 1.3.0 の時代の終端の DO が持ちうるジョブ（先の期限・過ぎた tick・持ち主が Pi の wake）を、再起動後に生の SQL で置く */
async function plantLegacyJobs(stub: Stub): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    const now = Date.now();
    const put = (id: string, capability: string, fn: string, time: number, wake: boolean) =>
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO cf_agents_jobs (id, capability, fn, time, payload, singleflight, recovery_loop) VALUES (?, ?, ?, ?, ?, ?, ?)",
        id,
        capability,
        fn,
        time,
        wake ? JSON.stringify({ session: "1" }) : null,
        wake ? 1 : 0,
        wake ? 1 : 0,
      );
    put("deadline", "host", "deadline", now + 3_600_000, false);
    put("tick", "host", "tick", now - 1_000, false);
    put("pi-wake:1", "pi-harness", "wake", now - 1_000, true);
    // 起動すると過ぎたジョブのために「今 + 1ms」へ張り直されるので、張り直しも遠い先に留める
    holdPhysicalAlarms(state.storage);
    await state.storage.setAlarm(now + 3_600_000);
  });
}

const jobRows = (stub: Stub) =>
  runInDurableObject(stub, (_i, state) =>
    [...state.storage.sql.exec("SELECT id, capability FROM cf_agents_jobs ORDER BY id")].map(
      (r) => `${r.capability}:${r.id}`,
    ),
  );

/** 生成したときの台本（G5 の再開で 3 つ目の歩みを使う。完了の fixture は台本を読まない） */
const completedScript = () => [
  {
    thinking: { text: "plan the change", signature: "sig-completed-1" },
    ...call("write_note", { text: "x" }),
  },
  report("finished on 1.3.0"),
];
const waitingScript = () => [
  {
    thinking: { text: "inspect the repository first", signature: "sig-waiting-1" },
    ...call("write_note", { text: "x" }),
  },
  {
    thinking: { text: "need a decision from the client", signature: "sig-waiting-2" },
    ...ask("which database?", ["sqlite", "postgres"]),
  },
  { thinking: { text: "the client answered", signature: "sig-waiting-3" }, ...report() },
];

type Entry = { name: string; run: (fx: Fixture) => Promise<void> };

const ENTRIES: Entry[] = [
  {
    name: "getResult",
    run: async (fx) => {
      expect(await fx.stub.getResult()).toEqual(completedFixture.result);
    },
  },
  {
    name: "getEvents",
    run: async (fx) => {
      expect(await fx.stub.getEvents(0, 1000)).toEqual(completedFixture.events);
    },
  },
  {
    name: "cancel",
    run: async (fx) => {
      const events = completedFixture.events.events;
      const finalSeq = events[events.length - 1]?.seq;
      expect(await fx.stub.cancel()).toEqual({ stopped: true, finalSeq });
    },
  },
  {
    name: "alarm",
    run: async (fx) => {
      // 期限・見張りは終端の起動で消え（先に別の入口で起動していれば、もう無い）、Pi の wake は alarm で Pi を開かずに消える
      // 走らせる直前まで Pi の wake は残っていて（裏の本物の alarm が先に消していない）、ここで走らせた alarm が消す
      expect(await jobRows(fx.stub)).toContain("pi-harness:pi-wake:1");
      expect(await runDurableObjectAlarm(fx.stub)).toBe(true);
      expect(await jobRows(fx.stub)).toEqual([]);
    },
  },
];

describe("G4: 1.3.0 の終端の DO を 0.35.0 のコードで開く", () => {
  for (const entry of ENTRIES) {
    it(`最初の入口が ${entry.name}: 結果を返し、Pi を開かず、pi_ の表と schema の version（1）は変わらない`, async () => {
      const fx = newFixture("pi13-completed", completedScript());
      const pi = await restored(fx, completedDb, { observe: true });
      // 1.3.0 の時代の終端の DO が持ちうるジョブを、再起動後（起動の前）に置く
      await plantLegacyJobs(fx.stub);
      expect(await jobRows(fx.stub)).toEqual([
        "host:deadline",
        "pi-harness:pi-wake:1",
        "host:tick",
      ]);
      // 最初の入口を新しいインスタンスで走らせ、続けて残りの入口も走らせる
      await entry.run(fx);
      for (const other of ENTRIES) if (other !== entry) await other.run(fx);

      expect(pi?.opens()).toBe(0);
      expect(pi?.piSql()).toEqual([]);
      const after = await dump(fx.stub);
      expect(piTables(after)).toEqual(piTables(completedDb));
      expect(after.indexes.filter((i) => i.name.startsWith("pi_"))).toEqual(
        completedDb.indexes.filter((i) => i.name.startsWith("pi_")),
      );
      expect(await schemaVersion(fx.stub)).toBe(1);
      // agent_ の表（結果・イベント・patch）も変わらない。agent_meta は終端の cancel が tombstone を足すだけで、元の行はそのまま
      // （cf_agents_jobs は agents の移行で列が増えてよい）
      for (const name of ["agent_events", "agent_patch"]) {
        expect(after.tables.find((t) => t.name === name)).toEqual(
          completedDb.tables.find((t) => t.name === name),
        );
      }
      const metaAfter = after.tables.find((t) => t.name === "agent_meta")?.rows ?? [];
      const metaBefore = completedDb.tables.find((t) => t.name === "agent_meta")?.rows ?? [];
      expect(metaAfter).toEqual(expect.arrayContaining(metaBefore));
      for (const extra of metaAfter.filter((r) => !metaBefore.some((b) => b[0] === r[0]))) {
        expect(extra[0]).toBe("tombstone");
      }
    });
  }
});

describe("対照: 回答待ちの DO（終端ではない）は、触ると Pi が開き、pi_ の表は 1.8.0 の形に移行する", () => {
  it("getEvents で起動すると Harness.open が呼ばれ、schema の version は 1 から上がる", async () => {
    const fx = newFixture("pi13-waiting", waitingScript());
    const pi = await restored(fx, waitingDb, { observe: true });
    const page = await fx.stub.getEvents(0, 1000);
    expect(page.phase).toBe("input_required");
    await vi.waitFor(() => expect(pi?.opens()).toBeGreaterThan(0), { timeout: 5_000 });
    expect(pi?.piSql().length).toBeGreaterThan(0);
    // 観測が移行を捉えられることの対照（G4 で 1 のままなのは、開いていないから）
    await vi.waitFor(async () => expect(await schemaVersion(fx.stub)).toBeGreaterThan(1), {
      timeout: 5_000,
    });
  });
});

describe("G5（記録）: 1.3.0 で「署名つきの思考 → ツール → 回答待ち」まで進んだタスクに、0.35.0 で回答する", () => {
  it("回答で再開し、3 つ目のモデル呼び出しで report_completion して完了する。前の歩みの思考は transcript に残る", async () => {
    const fx = newFixture("pi13-waiting", waitingScript());
    const base = getAgentTestOverrides(env as never, fx.name);
    const blocks: (string[][] | undefined)[] = [];
    setAgentTestOverrides(fx.name, {
      ...base,
      onModelCall: (ctx) => {
        base.onModelCall?.(ctx);
        blocks.push(ctx?.assistantBlocks);
      },
    });
    const warn = vi.spyOn(console, "warn");
    await restored(fx, waitingDb, { observe: false });

    expect(await fx.stub.answer("q-1", "sqlite")).toMatchObject({ ok: true });
    expect(await waitForTerminal(fx)).toBe("completed");
    const result = await fx.stub.getResult();
    expect(result.status).toBe("completed");
    // 再開後のモデル呼び出しは 1 回（1.3.0 の 2 回の続き）。transcript には前の 2 つの応答が、思考のブロックつきで残る
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toEqual([
      ["thinking", "toolCall"],
      ["thinking", "toolCall"],
    ]);
    // 回答はツールの結果ではなく、ユーザーの入力として届く（今までどおり）
    expect(fx.modelCalls.userTexts[0]?.join("\n")).toContain("sqlite");
    // onWake を渡している（PiHarness の警告が出ない）
    const msgs = warn.mock.calls.map((c) => String(c[0]));
    expect(msgs.filter((m) => m.includes("did not pass onWake"))).toEqual([]);
    expect(await schemaVersion(fx.stub)).toBeGreaterThan(1);
  });
});

// G5 の変種（記録）: 本番の 1.3.0 のタスクは、セッションのモデルを rovo の Anthropic の id（ハイフン表記。sessionModelRef の
// 1.3.0 の時代の値）で持つ。0.35.0 の registry はドット表記で引くので、この参照は解決できない（model-access.test.ts の G1）。
// fixture のセッションのモデルの設定をその値に置き換え、回答したときの終わり方を記録する（台本のモデルは使われない）。
// テストの registry には "cloudflare" のプロバイダー自体が無い点は本番と違うが、「参照が解決できない」点は同じ
describe("G5 の変種（記録）: セッションのモデルが 1.3.0 の Anthropic の id のタスクに、0.35.0 で回答する", () => {
  it("回答はモデルを呼ばずに failed（model_error: no_model）で終わる（再開できない）", async () => {
    const fx = newFixture("pi13-waiting", waitingScript());
    const legacyRef = JSON.stringify({
      model: { provider: "cloudflare", modelId: "anthropic/claude-sonnet-5-5" },
    });
    const db: DbDump = {
      ...waitingDb,
      tables: waitingDb.tables.map((t) =>
        t.name !== "pi_document_revisions"
          ? t
          : {
              ...t,
              rows: t.rows.map((r) =>
                r[4] === '{"model":{"provider":"scripted","modelId":"script-1"}}'
                  ? [...r.slice(0, 4), legacyRef]
                  : r,
              ),
            },
      ),
    };
    expect(JSON.stringify(db)).toContain("anthropic/claude-sonnet-5-5");
    await restored(fx, db, { observe: false });

    // 回答は受け付ける（ok）が、Pi はセッションのモデルを引けず no_model で run を終え、タスクは failed になる。
    // 本番で更新の手順（未終了のタスクが 0 になってから切り替える）を守らなかったときに起きること
    expect(await fx.stub.answer("q-1", "sqlite")).toEqual({ ok: true });
    expect(await waitForTerminal(fx)).toBe("failed");
    expect(await fx.stub.getResult()).toMatchObject({
      status: "failed",
      reason: "model_error: no_model",
    });
    expect(fx.modelCalls.count).toBe(0);
  });
});
