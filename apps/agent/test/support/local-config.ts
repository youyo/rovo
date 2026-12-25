import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { experimental_readRawConfig } from "wrangler";
import { recoverDevVars, writeDevVars } from "./dev-vars";

/** 生成する設定のファイル名（.gitignore に入れてある） */
const LOCAL_CONFIG_NAME = "wrangler.rovo-e2e-generated.json";

/**
 * 本番の wrangler.jsonc（source）から ai バインディングだけを外した設定を、同じフォルダに書く。
 *
 * ai には手元の代わりが無く、wrangler dev は起動のたびに遠隔へつなごうとして Cloudflare の認証を求める（CI には無い）。
 * `--local` で切れるが、複数の設定を渡したときに効くのは先頭の Worker だけで、2 つ目以降には渡らない。E2E は台本付きのモデルと
 * 偽のサーバーだけを使い、env.AI を呼ばないので、外しても検証する内容は変わらない。
 *
 * 起動のたびに本番の設定から作るので、本番の設定とずれない。main・dockerfile・.dev.vars は設定ファイルからの相対で決まるので、
 * 置き場所を変えずに同じフォルダに書く。
 */
export function writeLocalConfig(source: string): { path: string; remove: () => void } {
  const { ai: _ai, ...rest } = experimental_readRawConfig({ config: source }).rawConfig;
  const path = join(dirname(source), LOCAL_CONFIG_NAME);
  const remove = () => rmSync(path, { force: true });
  try {
    writeFileSync(path, `${JSON.stringify(rest, null, 2)}\n`);
  } catch (e) {
    remove(); // 書きかけを残さない
    throw e;
  }
  return { path, remove };
}

/**
 * 起動中だけ要るファイルを置く: configs の遠隔を外した設定（writeLocalConfig）と、configVars の .dev.vars（dev-vars.ts）。
 * パスはどちらも root からの相対。restore（何度呼んでもよい）で元に戻す。途中で失敗したら、そこまでに置いたものを戻してから投げる。
 */
export function placeDevFiles(
  root: string,
  configs: string[],
  configVars: Record<string, Record<string, string>>,
): { configs: string[]; restore: () => void } {
  const undo: (() => void)[] = [];
  const restore = () => {
    process.off("exit", restore);
    for (const u of undo.splice(0)) {
      try {
        u();
      } catch (e) {
        // 1 つの失敗で残りの片付けを止めない（.dev.vars の退避は、次の起動が戻す）
        console.warn(`[rovo-e2e] 起動中だけ置いたファイルを戻せませんでした: ${e}`);
      }
    }
  };
  // 置く前に登録する（置いた直後に落ちても戻る）
  process.on("exit", restore);
  try {
    const paths = configs.map((c) => {
      const local = writeLocalConfig(join(root, c));
      undo.push(local.remove);
      return local.path;
    });
    for (const [config, vars] of Object.entries(configVars)) {
      const file = join(root, dirname(config), ".dev.vars");
      // 書く途中（元のファイルを退避した後）の失敗でも戻るよう、書く前に登録する
      undo.push(() => recoverDevVars(file));
      writeDevVars(file, vars);
    }
    return { configs: paths, restore };
  } catch (e) {
    restore();
    throw e;
  }
}
