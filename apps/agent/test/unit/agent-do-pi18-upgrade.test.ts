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
import completedFixture from "./fixtures/pi18/pi18-completed.json";
import waitingFixture from "./fixtures/pi18/pi18-waiting.json";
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
 * 依存の更新（agents 0.35.0 → 0.36.0、pi-durable 1.8.0 → 1.9.1）の前に作った DO の状態を、今のコードで開く（ADR-06 の G4）。
 *
 * pi-durable 1.9 は会話の pi.live の文書を v4 で保存し、1.8 は v4 を読めない（agents 0.36.0 の docs/harnesses/pi.md）。
 * SQL のスキーマ（pi_durable_schema）は 1.8.0 と 1.9.1 で同じ 3 なので、比べるのは pi.live の文書の版
 * （pi_documents の kind が "pi.live" の文書の pi_document_revisions.version）。
 *
 * fixtures/pi18/ の JSON は、aee5c96（pi-durable 1.8.0・agents 0.35.0）で、このディレクトリの台本つきの AgentDO を
 * 動かして書き出した DO の SQLite（_cf_ と sqlite_ で始まるもの以外のすべての表と索引。BLOB は {b64}）と同期 KV
 * （script: 以外。0.35.0 の Lifecycle は cf_agents:schema_versions を KV に持つ）と、そのときの getResult / getEvents の応答。
 * 生成に使った一時的なテスト（コミットしていない）は、次の台本で動かした:
 * - pi18-completed: [思考（署名 sig-completed-1）+ write_note, report_completion("finished on 1.8.0")] で完了まで
 * - pi18-waiting: [思考 + write_note, 思考 + ask_parent("which database?", [sqlite, postgres]), 思考 + report_completion]
 *   で回答待ち（input_required）まで
 * どちらも pi.live は v3（1 つの base）、pi_durable_schema は 3。
 *
 * G4: 終端の DO（1.8.0 で完了）は、1.9.1 のコードの getResult・getEvents・cancel・alarm（先の期限つき）で、結果を返し、
 *     Pi を開かない（Harness.open は 0 回、pi_ の表は 1 バイトも変わらず、pi.live は v3 のまま）。
 * 対照: 回答待ちの DO（終端ではない）に 1.9.1 で回答すると、Pi が開いて最後まで進み、pi.live は v4 になる
 *     （観測が v4 への移行を捉えられることの確認。G4 で v3 のままなのは、開いていないから）。
 */

type Cell = number | string | null | { b64: string };
type DbDump = {
  tables: { name: string; sql: string | null; columns: string[]; rows: Cell[][] }[];
  indexes: { name: string; sql: string | null }[];
  kv: [string, unknown][];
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

/** 生成器と同じ形で DO の SQLite（_cf_ と sqlite_ 以外の表と索引）と同期 KV（script: 以外）を書き出す */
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
    const kv: [string, unknown][] = [];
    for (const [key, value] of state.storage.kv.list()) {
      if (!key.startsWith("script:")) kv.push([key, value]);
    }
    return { tables, indexes, kv };
  });
}

/** DO の SQLite と同期 KV を fixture の中身に置き換える（_cf_ と sqlite_ 以外の表を消して作り直す。台本の script: は残す） */
async function restore(stub: Stub, db: DbDump): Promise<void> {
  await runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    const existing = [
      ...sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'",
      ),
    ].map((r) => String(r.name));
    for (const name of existing) sql.exec(`DROP TABLE IF EXISTS "${name}"`);
    for (const [key] of state.storage.kv.list()) {
      if (!key.startsWith("script:")) state.storage.kv.delete(key);
    }
    for (const [key, value] of db.kv) state.storage.kv.put(key, value);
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

/** 保存された pi.live の文書の版（revision ごと。seq の順） */
const LIVE_KIND = "pi.live";
function liveVersionsOf(db: DbDump): number[] {
  const docs = db.tables.find((t) => t.name === "pi_documents");
  const revs = db.tables.find((t) => t.name === "pi_document_revisions");
  if (!docs || !revs) throw new Error("pi_documents / pi_document_revisions is missing");
  const col = (t: DbDump["tables"][number], name: string) => t.columns.indexOf(name);
  const ids = docs.rows.filter((r) => r[col(docs, "kind")] === LIVE_KIND).map((r) => r[0]);
  expect(ids).toHaveLength(1);
  return revs.rows
    .filter((r) => r[col(revs, "document_id")] === ids[0])
    .sort((a, b) => Number(a[col(revs, "seq")]) - Number(b[col(revs, "seq")]))
    .map((r) => Number(r[col(revs, "version")]));
}

const liveVersions = (stub: Stub) =>
  runInDurableObject(stub, (_i, state) =>
    [
      ...state.storage.sql.exec(
        "SELECT r.version FROM pi_document_revisions r JOIN pi_documents d ON d.id = r.document_id WHERE d.kind = ? ORDER BY r.seq",
        LIVE_KIND,
      ),
    ].map((r) => Number(r.version)),
  );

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

/** 1.8.0 の時代の DO を作る: 同じ名前の DO の SQLite と KV を fixture で置き換え、戻ったことを確かめてから再起動する */
async function restored(
  fx: Fixture,
  db: DbDump,
): Promise<{ opens: () => number; piSql: () => string[] }> {
  await restore(fx.stub, db);
  // 戻した中身が fixture と 1 バイトも違わない（置き換えの検査）
  expect(await dump(fx.stub)).toEqual(db);
  const pi = await observePi(fx.stub);
  await abortAllDurableObjects();
  fx.stub = env.AGENT_DO.getByName(fx.name);
  return pi;
}

const completedDb = completedFixture.db as DbDump;
const waitingDb = waitingFixture.db as DbDump;

/**
 * 終端の DO が持ちうるジョブ（先の期限・過ぎた tick・持ち主が Pi の wake。待機中に evict された形の wake も）を、
 * 再起動後（起動の前）に生の SQL で置く。物理の alarm は先の時刻（期限と同じ）に置き、alarm の入口は runDurableObjectAlarm で走らせる。
 */
async function plantJobs(stub: Stub): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    const now = Date.now();
    const put = (
      id: string,
      capability: string,
      fn: string,
      time: number,
      payload: unknown,
      wake?: { running: number; startedAt: number | null },
    ) =>
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO cf_agents_jobs (id, capability, fn, time, payload, singleflight, recovery_loop, running, execution_started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        capability,
        fn,
        time,
        payload === null ? null : JSON.stringify(payload),
        wake ? 1 : 0,
        wake ? 1 : 0,
        wake?.running ?? 0,
        wake?.startedAt ?? null,
      );
    put("deadline", "host", "deadline", now + 3_600_000, null);
    put("tick", "host", "tick", now - 1_000, null);
    put(
      "pi-wake:1",
      "pi-harness",
      "wake",
      now - 1_000,
      { session: "1" },
      { running: 0, startedAt: null },
    );
    put(
      "pi-wake:2",
      "pi-harness",
      "wake",
      now - 120_000,
      { session: "2" },
      { running: 1, startedAt: now - 120_000 },
    );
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

/** 生成したときの台本（対照の再開で 3 つ目の歩みを使う。完了の fixture は台本を読まない） */
const completedScript = () => [
  {
    thinking: { text: "plan the change", signature: "sig-completed-1" },
    ...call("write_note", { text: "x" }),
  },
  report("finished on 1.8.0"),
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

/** task_result（getResult）・task_status / task_wait（getEvents）・task_cancel（cancel）・先の期限の alarm */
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
      expect(await jobRows(fx.stub)).toEqual(
        expect.arrayContaining(["pi-harness:pi-wake:1", "pi-harness:pi-wake:2"]),
      );
      expect(await runDurableObjectAlarm(fx.stub)).toBe(true);
      expect(await jobRows(fx.stub)).toEqual([]);
    },
  },
];

describe("前提: fixture は 1.8.0 の形（pi.live は v3、pi_durable_schema は 3）", () => {
  it("完了・回答待ちのどちらも、pi.live は v3 の base が 1 つ", () => {
    expect(liveVersionsOf(completedDb)).toEqual([3]);
    expect(liveVersionsOf(waitingDb)).toEqual([3]);
    for (const db of [completedDb, waitingDb]) {
      expect(db.tables.find((t) => t.name === "pi_durable_schema")?.rows).toEqual([[1, 3]]);
    }
    expect(completedFixture.result.status).toBe("completed");
    expect(waitingFixture.events.phase).toBe("input_required");
  });
});

describe("G4: 1.8.0 の終端の DO を 1.9.1 のコードで開く", () => {
  for (const entry of ENTRIES) {
    it(`最初の入口が ${entry.name}: 結果を返し、Pi を開かず、pi.live は v3 のまま（pi_ の表は変わらない）`, async () => {
      const fx = newFixture("pi18-completed", completedScript());
      const pi = await restored(fx, completedDb);
      await plantJobs(fx.stub);
      expect(await jobRows(fx.stub)).toEqual([
        "host:deadline",
        "pi-harness:pi-wake:1",
        "pi-harness:pi-wake:2",
        "host:tick",
      ]);
      // 最初の入口を新しいインスタンスで走らせ、続けて残りの入口も走らせる
      await entry.run(fx);
      for (const other of ENTRIES) if (other !== entry) await other.run(fx);

      expect(pi.opens()).toBe(0);
      expect(pi.piSql()).toEqual([]);
      expect(await liveVersions(fx.stub)).toEqual([3]);
      expect(await schemaVersion(fx.stub)).toBe(3);
      const after = await dump(fx.stub);
      expect(piTables(after)).toEqual(piTables(completedDb));
      expect(after.indexes.filter((i) => i.name.startsWith("pi_"))).toEqual(
        completedDb.indexes.filter((i) => i.name.startsWith("pi_")),
      );
      // agent_ の表（結果・イベント・patch）も変わらない。agent_meta は終端の cancel が tombstone を足すだけで、元の行はそのまま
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

describe("対照: 1.8.0 の回答待ちの DO（終端ではない）に 1.9.1 で回答すると、Pi が開き、pi.live は v4 になる", () => {
  it("回答で再開して完了する。前の歩みの署名つきの思考は transcript に残り、pi.live に v4 の revision が書かれる", async () => {
    const fx = newFixture("pi18-waiting", waitingScript());
    const base = getAgentTestOverrides(env as never, fx.name);
    const blocks: (string[][] | undefined)[] = [];
    const signatures: string[][] = [];
    setAgentTestOverrides(fx.name, {
      ...base,
      onModelCall: (ctx) => {
        base.onModelCall?.(ctx);
        blocks.push(ctx?.assistantBlocks);
        signatures.push(
          (ctx?.assistantMessages ?? []).flatMap((m) =>
            m.content.flatMap((c) =>
              c.type === "thinking" && c.thinkingSignature ? [c.thinkingSignature] : [],
            ),
          ),
        );
      },
    });
    const pi = await restored(fx, waitingDb);
    expect(await liveVersions(fx.stub)).toEqual([3]);

    expect(await fx.stub.answer("q-1", "sqlite")).toMatchObject({ ok: true });
    expect(await waitForTerminal(fx)).toBe("completed");
    expect((await fx.stub.getResult()).status).toBe("completed");
    expect(pi.opens()).toBeGreaterThan(0);
    // 終端の試験の piSql() が空であることが空振りでないよう、ここでは pi_ への SQL を捉えられることを確かめる
    expect(pi.piSql().length).toBeGreaterThan(0);
    // 再開後のモデル呼び出しは 1 回（1.8.0 の 2 回の続き）。transcript には前の 2 つの応答が、思考のブロックつきで残る
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toEqual([
      ["thinking", "toolCall"],
      ["thinking", "toolCall"],
    ]);
    // 種類だけでなく、1.8.0 で保存した思考の署名そのものが 1.9.1 の transcript に残る
    expect(signatures).toEqual([["sig-waiting-1", "sig-waiting-2"]]);
    expect(fx.modelCalls.userTexts[0]?.join("\n")).toContain("sqlite");
    // 1.9.1 で Pi が pi.live を書いた（v4 へ戻せない移行。history が latest なので v3 の base は残らない）。
    // SQL のスキーマは 3 のまま
    const versions = await liveVersions(fx.stub);
    expect(versions.length).toBeGreaterThan(0);
    expect(versions.every((v) => v === 4)).toBe(true);
    expect(await schemaVersion(fx.stub)).toBe(3);
  });
});
