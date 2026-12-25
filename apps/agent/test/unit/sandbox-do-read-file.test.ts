import { describe, expect, it } from "vitest";
import {
  type FakeContainer,
  type Inst,
  runInDO,
  sandboxStub,
  setup,
  spec,
} from "./support/sandbox-promote-fake";

// SandboxDO.readFile。中身は stdout、制御の枠（開けたか・読み終えたか・errno）は stderr に、コンテナの sandbox-shim が書く。
// 手元の Docker では 2 つの出力が 1 本の接続に混ざって届き、先に届いた方が読まれるまで次が届かない。
// ここの fake も同じで、write は読まれるまで終わらず、届く順番をテストが決める。

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const PATH = "/workspace/a.txt";
const enc = new TextEncoder();

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
};
/** sandbox-shim の制御の枠: "SBXF"・版 1・種類・本文の長さ（u32 LE）・本文 */
const frame = (kind: number, payload = new Uint8Array()) => {
  const head = new Uint8Array(10);
  head.set([83, 66, 88, 70, 1, kind]);
  new DataView(head.buffer).setUint32(6, payload.byteLength, true);
  return concat(head, payload);
};
const OK = frame(0);
const fileError = (errno: number, detail: string) => {
  const code = new Uint8Array(4);
  new DataView(code.buffer).setInt32(0, errno, true);
  return frame(1, concat(code, enc.encode(detail)));
};

type Chunk = ["stdout" | "stderr", Uint8Array];
const out = (data: string | Uint8Array): Chunk => [
  "stdout",
  typeof data === "string" ? enc.encode(data) : data,
];
const err = (data: Uint8Array): Chunk => ["stderr", data];

interface Shim {
  /** 読まれた stdout のバイト数 */
  delivered: number;
  kills: number;
  /** コンテナが落ちたときのように、両方の出力をエラーにする */
  crash: (e: Error) => void;
}

/** chunks を 1 本の接続のように順に流す sandbox-shim を、fake のコンテナに置く */
function shimRead(
  fake: FakeContainer,
  chunks: Iterable<Chunk>,
  opts: {
    size?: number;
    keepOpen?: boolean;
    /** stdout の読み取りが打ち切られた後、stderr に何も届かず、閉じもしない */
    silentAfterCancel?: boolean;
  } = {},
): Shim {
  const shim: Shim = { delivered: 0, kills: 0, crash: () => {} };
  fake.handler = (argv) => {
    if (argv[0] === "realpath") return { out: `${argv.at(-1)}\n` };
    if (argv[0] === "stat") return { out: `${opts.size ?? 1}\n` };
    return undefined;
  };
  const exec = fake.exec.bind(fake);
  fake.exec = (async (argv: string[]) => {
    if (argv[0] !== "/usr/local/bin/sandbox-shim") return exec(argv);
    expect(argv.slice(1)).toEqual(["read", PATH]);
    const pipes = { stdout: new IdentityTransformStream(), stderr: new IdentityTransformStream() };
    const writers = {
      stdout: pipes.stdout.writable.getWriter(),
      stderr: pipes.stderr.writable.getWriter(),
    };
    shim.crash = (e) => {
      for (const w of Object.values(writers)) w.abort(e).catch(() => {});
    };
    void (async () => {
      for (const [to, data] of chunks) {
        await writers[to].write(data);
        if (to === "stdout") shim.delivered += data.byteLength;
      }
      if (opts.keepOpen) return;
      await Promise.all([writers.stdout.close(), writers.stderr.close()]);
    })().catch((e) => {
      if (!opts.silentAfterCancel) shim.crash(e);
    });
    return {
      stdin: null,
      stdout: pipes.stdout.readable,
      stderr: pipes.stderr.readable,
      exitCode: Promise.resolve(0),
      kill: () => {
        shim.kills += 1;
      },
    };
  }) as unknown as typeof fake.exec;
  return shim;
}

/** 読み取りが終わらないときに、テストの時間切れではなく値で分かるようにする */
const settled = (p: Promise<string>, ms = 3_000): Promise<string> =>
  Promise.race([p, new Promise<string>((r) => setTimeout(() => r("(読み取りが終わらない)"), ms))]);

async function withReady(name: string, fn: (inst: Inst, fake: FakeContainer) => Promise<void>) {
  await runInDO(sandboxStub(`read-file-${name}`), async (inst) => {
    const fake = setup(inst);
    await inst.ensureReady(spec());
    await fn(inst, fake);
  });
}

describe("SandboxDO: readFile の 2 つの出力が届く順番", () => {
  const orders: [string, Chunk[]][] = [
    ["制御の枠が先", [err(OK), out("hello\n"), err(OK)]],
    ["中身が先", [out("hello\n"), err(OK), err(OK)]],
    ["中身が先で、2 つに分かれている", [out("hel"), out("lo\n"), err(OK), err(OK)]],
    ["中身が先で、制御の枠が 1 つにまとまっている", [out("hello\n"), err(concat(OK, OK))]],
    ["制御の枠が 2 つとも先", [err(concat(OK, OK)), out("hello\n")]],
  ];
  it.each(orders)("%s: 同じ内容が返る", async (label, chunks) => {
    await withReady(`order-${label}`, async (inst, fake) => {
      shimRead(fake, chunks);
      expect(await settled(inst.readFile(PATH))).toBe("hello\n");
    });
  });

  it("空のファイルは空文字列", async () => {
    await withReady("empty", async (inst, fake) => {
      shimRead(fake, [err(OK), err(OK)], { size: 0 });
      expect(await settled(inst.readFile(PATH))).toBe("");
    });
  });
});

describe("SandboxDO: readFile の大きさの上限", () => {
  const CHUNK = 64 * 1024;
  function* fill(total: number): Generator<Chunk> {
    for (let left = total; left > 0; left -= CHUNK) {
      yield out(new Uint8Array(Math.min(left, CHUNK)).fill(97));
    }
  }

  it("上限ちょうどは、中身がすべて先に届いても読める", async () => {
    await withReady("limit-just", async (inst, fake) => {
      const chunks = (function* (): Generator<Chunk> {
        yield* fill(MAX_FILE_BYTES);
        yield err(concat(OK, OK));
      })();
      shimRead(fake, chunks, { size: MAX_FILE_BYTES });
      expect((await settled(inst.readFile(PATH), 10_000)).length).toBe(MAX_FILE_BYTES);
    });
  });

  it("検査で上限を超えていれば、読み始めない", async () => {
    await withReady("limit-stat", async (inst, fake) => {
      const shim = shimRead(fake, [err(OK), out("x"), err(OK)], { size: MAX_FILE_BYTES + 1 });
      await expect(inst.readFile(PATH)).rejects.toThrow(`file is too large: ${PATH}`);
      expect(shim.delivered).toBe(0);
    });
  });

  it("検査の後に大きくなったファイルは、上限を超えたところで止めて too large にする", async () => {
    await withReady("limit-grown", async (inst, fake) => {
      const chunks = (function* (): Generator<Chunk> {
        yield err(OK);
        yield* fill(4 * MAX_FILE_BYTES);
        yield err(OK);
      })();
      const shim = shimRead(fake, chunks, { size: 10 });
      await expect(settled(inst.readFile(PATH), 10_000)).rejects.toThrow(
        `file is too large: ${PATH}`,
      );
      expect(shim.delivered).toBeLessThanOrEqual(MAX_FILE_BYTES + 2 * CHUNK);
      expect(shim.kills).toBe(1);
      // 直列の鎖は解放されていて、次の読み取りが通る
      shimRead(fake, [out("next"), err(OK), err(OK)]);
      expect(await settled(inst.readFile(PATH))).toBe("next");
    });
  });

  it.each([
    ["打ち切ると stderr もエラーになる", false],
    ["打ち切っても stderr に何も届かず、閉じない", true],
  ])(
    "制御の枠より先に上限を超えても、待ち続けずに too large にする（%s）",
    async (label, silent) => {
      await withReady(`limit-first-${label}`, async (inst, fake) => {
        const chunks = (function* (): Generator<Chunk> {
          yield* fill(4 * MAX_FILE_BYTES);
          yield err(OK);
          yield err(OK);
        })();
        const shim = shimRead(fake, chunks, { size: 10, silentAfterCancel: silent });
        await expect(settled(inst.readFile(PATH))).rejects.toThrow(`file is too large: ${PATH}`);
        expect(shim.delivered).toBeLessThanOrEqual(MAX_FILE_BYTES + 2 * CHUNK);
        expect(shim.kills).toBe(1);
        shimRead(fake, [out("next"), err(OK), err(OK)]);
        expect(await settled(inst.readFile(PATH))).toBe("next");
      });
    },
  );
});

describe("SandboxDO: readFile の失敗", () => {
  it.each([
    ["ENOENT", 2, "No such file or directory"],
    ["EISDIR", 21, "Is a directory"],
    ["EACCES", 13, "Permission denied"],
  ])("開けない（%s）ときは、sandbox-shim のエラーがそのまま出る", async (code, errno, detail) => {
    await withReady(`open-${code}`, async (inst, fake) => {
      shimRead(fake, [err(fileError(errno, detail))]);
      const e = await settled(inst.readFile(PATH)).then(
        (v) => v,
        (e) => e,
      );
      expect(e).toMatchObject({
        name: "SandboxFileError",
        code,
        message: `readFile '${PATH}': ${detail}`,
      });
    });
  });

  // 2 つの出力のどちらが先に届いても、失敗の内容は同じ
  describe.each<[string, (rest: Chunk[]) => Chunk[]]>([
    ["制御の枠が先", (rest) => [err(OK), out("part"), ...rest]],
    ["中身が先", (rest) => [out("part"), err(OK), ...rest]],
  ])("%s", (label, chunks) => {
    it("途中まで読めた後の失敗も、途中の内容を返さずエラーにする", async () => {
      await withReady(`late-${label}`, async (inst, fake) => {
        shimRead(fake, chunks([err(fileError(5, "Input/output error"))]));
        await expect(settled(inst.readFile(PATH))).rejects.toThrow(
          `readFile '${PATH}': Input/output error`,
        );
      });
    });

    it("制御の枠が壊れていれば、内容を返さずエラーにする", async () => {
      await withReady(`protocol-${label}`, async (inst, fake) => {
        shimRead(fake, chunks([err(OK.subarray(0, 4))]));
        await expect(settled(inst.readFile(PATH))).rejects.toThrow("truncated control data");
      });
    });

    it("読み取りの途中でコンテナが落ちたら、待ち続けずにエラーになる", async () => {
      await withReady(`crash-${label}`, async (inst, fake) => {
        const shim = shimRead(fake, chunks([]), { keepOpen: true });
        const reading = settled(inst.readFile(PATH));
        reading.catch(() => {});
        await expect.poll(() => shim.delivered).toBe(4);
        shim.crash(new Error("container exited"));
        await expect(reading).rejects.toThrow("container exited");
      });
    });
  });

  it("terminate の後は例外を投げ、sandbox-shim を呼ばない", async () => {
    await withReady("terminated", async (inst, fake) => {
      const shim = shimRead(fake, [err(OK), out("x"), err(OK)]);
      await inst.terminate();
      await expect(inst.readFile(PATH)).rejects.toThrow("sandbox was terminated");
      expect(shim.delivered).toBe(0);
    });
  });
});

describe("SandboxDO: readFile の UTF-8 の扱い", () => {
  const read = async (name: string, chunks: Uint8Array[]) => {
    let text = "";
    await withReady(name, async (inst, fake) => {
      shimRead(fake, [err(OK), ...chunks.map(out), err(OK)]);
      text = await settled(inst.readFile(PATH));
    });
    return text;
  };

  it("読み取りの境目で分かれた多バイト文字は、つながって読める", async () => {
    const bytes = enc.encode("あ🚃い");
    expect(
      await read(
        "split",
        [...bytes].map((b) => Uint8Array.of(b)),
      ),
    ).toBe("あ🚃い");
  });

  it("不正なバイトは U+FFFD になる", async () => {
    expect(await read("invalid", [Uint8Array.of(97, 0xff, 98, 0xe3, 0x81)])).toBe("a\ufffdb\ufffd");
  });

  it("先頭の BOM だけを落とし、途中の BOM は残す", async () => {
    expect(await read("bom", [Uint8Array.of(0xef, 0xbb, 0xbf, 97), enc.encode("\ufeffb")])).toBe(
      "a\ufeffb",
    );
  });
});
