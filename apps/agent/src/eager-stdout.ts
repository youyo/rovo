/**
 * Files.readFile に渡すコンテナ。exec の stdout を、読まれるのを待たずに maxBytes まで先に読んで溜める。
 *
 * Files.readFile は、stderr の制御の枠（ファイルを開けたか）を待ってから stdout（中身）を読み始める。手元と CI で使う workerd の
 * Docker の実装は、2 つの出力を 1 本の接続から順に取り出し、読まれるまで次へ進まない。中身が先に届くと、互いに待ち続けて終わらない。
 * stdout を同時に読めば、どちらが先に届いても進む。枠の解釈・エラーの内容・プロセスの後始末は SDK のまま。
 *
 * maxBytes を超えたら tooLarge() で打ち切る（大きさの検査の後に伸びたファイルを、際限なく読まない）。このとき SDK がまだ stderr の枠を
 * 待っていることがあるので、stderr も同じエラーにする（stdout を打ち切った後に stderr が届くか・閉じるかは、コンテナの実装による）。
 */
export function eagerStdout(
  container: Pick<Container, "exec">,
  maxBytes: number,
  tooLarge: () => Error,
): Pick<Container, "exec"> {
  return {
    exec: async (argv, options) => {
      const proc = await container.exec(argv, options);
      let failStderr = (_e: Error) => {};
      const stderr = proc.stderr?.pipeThrough(
        new TransformStream({
          start(controller) {
            failStderr = (e) => controller.error(e);
          },
        }),
      );
      const stdout = proc.stdout?.pipeThrough(
        readAhead(maxBytes, () => {
          const e = tooLarge();
          failStderr(e);
          return e;
        }),
      );
      // 読み替えるのは 2 つの出力だけ。exitCode は読むと待ちが始まるので、呼ばれたときに元のプロセスから取る
      return new Proxy(proc, {
        get: (target, key) => {
          if (key === "stdout") return stdout ?? null;
          if (key === "stderr") return stderr ?? null;
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
}

function readAhead(maxBytes: number, onExceeded: () => Error): TransformStream {
  let total = 0;
  return new TransformStream<Uint8Array, Uint8Array>(
    {
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) throw onExceeded();
        controller.enqueue(chunk);
      },
    },
    undefined,
    // maxBytes ちょうどでは満杯にしない（満杯になると次を受け取らず、上限を超えたことに気づけないまま止まる）
    new ByteLengthQueuingStrategy({ highWaterMark: maxBytes + 1 }),
  );
}
