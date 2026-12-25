// 直前の版が作った AgentDO の状態を、いまの版で開いて続行できるかの検査（mise run test:guards:upgrade）。
// Pi（@earendil-works/*）と agents の更新は人が見ずに入るので、「更新の前に回答待ちだったタスクが、更新後も最後まで続くか」を
// ここで確かめる。直前の版のコードを毎回動かして状態を作る（固定の fixture だと、次の更新の直前の版を確かめられない）。
//
// 流れ: 比べる相手（base）を決める → base の木を一時ディレクトリに展開して、その lockfile で install →
// base の apps/agent で状態を JSON に書き出す → いまの作業ツリーでも別の JSON に書き出して確かめる →
// base の状態を、いまの作業ツリーで開いて続ける（apps/agent/test/upgrade/）。
// いまのツリーでの書き出しは開かない。マージすると次の PR の base になるので、書き出しが壊れていないかを先に確かめる。
// どこで失敗しても非 0 で終わる。版が同じでも飛ばさない（テストが腐らないように。自分たちの状態の形の変更も確かめる）。
//
// 使い方: node scripts/state-upgrade.mjs [--base <ref>]
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  chooseBase,
  chooseWriter,
  findStateProblems,
  formatVersions,
  parseArgs,
} from "./state-upgrade-lib.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const AGENT = join("apps", "agent");
const TESTS = join(AGENT, "test", "upgrade");
const CONFIG = join(AGENT, "vitest.upgrade.config.ts");
const PACKAGES = ["@earendil-works/pi-durable", "@earendil-works/pi-ai", "agents"];

let tmp;
let running;

function cleanup() {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
}

// 中断されたら、動かしている子（pnpm・vitest・workerd）をプロセスグループごと止めて、一時ディレクトリを消す
for (const [signal, code] of [
  ["SIGHUP", 129],
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.on(signal, () => {
    if (running?.pid) {
      try {
        process.kill(-running.pid, "SIGKILL");
      } catch {
        // 先に終わっていれば何もしない
      }
    }
    cleanup();
    process.exit(code);
  });
}

/** 出力を流しながらコマンドを実行する。0 以外で終われば失敗 */
function run(command, args, { cwd = ROOT, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    running = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "inherit", "inherit"],
      detached: true,
    });
    running.on("error", reject);
    running.on("close", (code, signal) => {
      running = undefined;
      if (code === 0) resolve();
      else
        reject(new Error(`${command} ${args.join(" ")} が失敗しました（終了 ${code ?? signal}）`));
    });
  });
}

/** git の 1 行の答え。失敗なら undefined */
function git(...args) {
  const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : undefined;
}
const commitOf = (ref) =>
  git("rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`);

async function resolveBase(explicit) {
  const head = commitOf("HEAD");
  if (!head) throw new Error("HEAD が読めません");
  const ci = process.env.GITHUB_ACTIONS === "true";
  const ref = chooseBase({
    explicit,
    ci,
    head,
    mergeBase: git("merge-base", "HEAD", "origin/main"),
  });
  let sha = commitOf(ref);
  // CI の checkout は深さ 1 なので、親を取り足す（公開の repo なので資格情報は要らない）
  if (!sha && ci && ref === "HEAD^1") {
    await run("git", ["fetch", "--no-tags", "--depth=2", "origin", head]);
    sha = commitOf(ref);
  }
  if (!sha) throw new Error(`base が取れません: ${ref}`);
  console.log(`base: ${ref}（${sha.slice(0, 7)}）`);
  return sha;
}

/** base の木を展開して、agent に要る分だけ install する */
async function prepareBase(sha) {
  const dir = join(tmp, "base");
  const archive = join(tmp, "base.tar");
  mkdirSync(dir);
  await run("git", ["archive", "--format=tar", "-o", archive, sha]);
  await run("tar", ["-xf", archive, "-C", dir]);

  const writer = chooseWriter({
    tests: existsSync(join(dir, TESTS)),
    config: existsSync(join(dir, CONFIG)),
  });
  if (writer === "current") {
    cpSync(join(ROOT, TESTS), join(dir, TESTS), { recursive: true });
    cpSync(join(ROOT, CONFIG), join(dir, CONFIG));
    console.log("書き出しのテスト: base に無いので、いまのツリーのものを写して使う");
  } else {
    console.log("書き出しのテスト: base のものを使う");
  }
  await run("pnpm", ["install", "--frozen-lockfile", "--filter", "@rovo/agent..."], { cwd: dir });
  return dir;
}

/** 実際に入っている版 */
function installedVersions(tree) {
  return Object.fromEntries(
    PACKAGES.map((name) => {
      const file = join(tree, AGENT, "node_modules", name, "package.json");
      return [name.replace("@earendil-works/", ""), JSON.parse(readFileSync(file, "utf8")).version];
    }),
  );
}

const vitest = (tree, filter, stateFile) =>
  run("pnpm", ["exec", "vitest", "run", "--config", "vitest.upgrade.config.ts", filter], {
    cwd: join(tree, AGENT),
    env: { ...process.env, STATE_UPGRADE_FILE: stateFile },
  });

/** その木で状態を書き出し、足りているかを確かめる。label は、失敗したのがどちらの木かを示す */
async function writeState(tree, label, stateFile) {
  try {
    await vitest(tree, "test/upgrade/write.upgrade", stateFile);
  } catch (e) {
    throw new Error(`${label}の書き出しが失敗しました: ${e.message}`);
  }
  const problems = findStateProblems(
    existsSync(stateFile) ? readFileSync(stateFile, "utf8") : undefined,
  );
  if (problems.length > 0) {
    throw new Error(`${label}の書き出した状態が足りません:\n${problems.join("\n")}`);
  }
}

async function main() {
  const { base } = parseArgs(process.argv.slice(2));
  const sha = await resolveBase(base);
  tmp = mkdtempSync(join(tmpdir(), "rovo-state-upgrade-"));
  const baseDir = await prepareBase(sha);
  const stateFile = join(tmp, "state.json");

  await writeState(baseDir, "base ", stateFile);
  console.log(
    formatVersions(
      { label: sha.slice(0, 7), versions: installedVersions(baseDir) },
      { label: "作業ツリー", versions: installedVersions(ROOT) },
    ),
  );
  await writeState(ROOT, "いまのツリー", join(tmp, "current-state.json"));
  await vitest(ROOT, "test/upgrade/open.upgrade", stateFile);
}

try {
  await main();
} catch (e) {
  console.error(`test:guards:upgrade: ${e.message}`);
  process.exitCode = 1;
} finally {
  cleanup();
}
