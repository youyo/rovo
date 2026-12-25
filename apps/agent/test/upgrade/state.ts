/*
 * 版をまたいで受け渡す DO の状態。書く側（write.upgrade.test.ts。base の版で動く）と
 * 読む側（open.upgrade.test.ts。いまの版で動く）が、形式の版（FORMAT）で合わせる。
 *
 * 書き出すのは DO の SQLite（_cf_ と sqlite_ で始まるもの以外のすべての表と索引。BLOB は {b64}）と同期 KV（script: 以外）と、
 * そのときの getResult / getEvents の応答（agent-do-pi18-upgrade.test.ts の dump と同じ中身）。
 */
import { env, runInDurableObject } from "cloudflare:test";
import type { EventsPage, ResultDto } from "../../src/agent/types";
import type { ScriptStep } from "../../src/pi/scripted-provider";
import type { Fixture } from "../unit/support/agent-fixture";

/** 書き出しの形を変えたら上げる。base が古い形で書くので、読む側は古い形も読めるようにすること */
export const FORMAT = 1;

type Cell = number | string | null | { b64: string };
export type DbDump = {
  tables: { name: string; sql: string | null; columns: string[]; rows: Cell[][] }[];
  indexes: { name: string; sql: string | null }[];
  kv: [string, unknown][];
};

export type StateFile = {
  format: number;
  states: {
    waiting: {
      name: string;
      /** 書いた版で使った台本。読む側は、同じ台本の続きを使う */
      script: ScriptStep[];
      questionId: string;
      /** 書いた版の最後のモデル呼び出しに渡っていた道具の結果（再開後にも残るはず） */
      toolResults: string[];
      db: DbDump;
      events: EventsPage;
    };
    completed: {
      name: string;
      script: ScriptStep[];
      db: DbDump;
      events: EventsPage;
      result: ResultDto;
    };
  };
};

type Stub = Fixture["stub"];

const stateStore = () => (env as unknown as { STATE_STORE: Fetcher }).STATE_STORE;

export async function saveState(file: StateFile): Promise<void> {
  const res = await stateStore().fetch("http://state/", {
    method: "PUT",
    body: JSON.stringify(file),
  });
  if (!res.ok) throw new Error(await res.text());
}

export async function loadState(): Promise<StateFile> {
  const res = await stateStore().fetch("http://state/");
  if (!res.ok) throw new Error(await res.text());
  const file = (await res.json()) as StateFile;
  if (file.format !== FORMAT) {
    throw new Error(
      `書き出しの形式の版が合いません（書いた側 ${file.format}、読む側 ${FORMAT}）。形を変えたときは、読む側が前の形も読めるようにしてください`,
    );
  }
  return file;
}

/**
 * Pi の run と、その後始末（AgentDO の監視）が終わるのを待つ。phase が変わった直後は、まだ書いている途中のことがある。
 * private の読み出しは角括弧で書く。型検査の対象のままになり、名前が変われば lint の tsc が落ちる。
 */
export function settled(stub: Stub): Promise<void> {
  return runInDurableObject(stub, async (instance) => {
    // biome-ignore lint/complexity/useLiteralKeys: private を型検査つきで読む
    await instance["harness"].wait(instance["operationId"]());
    // biome-ignore lint/complexity/useLiteralKeys: private を型検査つきで読む
    await instance["watching"];
  });
}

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

export function dump(stub: Stub): Promise<DbDump> {
  return runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    const master = [
      ...sql.exec(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
      ),
    ] as { type: string; name: string; sql: string | null }[];
    // view や trigger が増えたら、書き出しから黙って落とさずに止める
    const other = master.filter((m) => m.type !== "table" && m.type !== "index");
    if (other.length > 0) {
      throw new Error(`書き出せない種類があります: ${other.map((m) => `${m.type} ${m.name}`)}`);
    }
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

/** DO の SQLite と同期 KV を書き出しの中身に置き換える（_cf_ と sqlite_ 以外の表を消して作り直す。台本の script: は残す） */
export async function restore(stub: Stub, db: DbDump): Promise<void> {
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
