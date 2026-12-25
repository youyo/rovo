import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { experimental_readRawConfig } from "wrangler";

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
  writeFileSync(path, `${JSON.stringify(rest, null, 2)}\n`);
  return { path, remove: () => rmSync(path, { force: true }) };
}
