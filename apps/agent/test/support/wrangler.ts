import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeDevVars } from "./dev-vars";
import { acquireLock } from "./docker-lock";
import { e2eLog } from "./e2e-log";
import { writeLocalConfig } from "./local-config";

export const AGENT_DIR = join(import.meta.dirname, "..", "..");
export const REPO_ROOT = join(AGENT_DIR, "..", "..");

/** E2E の Worker に渡す TOKEN_ENC_KEY（base64 の 32 バイト。テスト専用の値）。 */
export const E2E_TOKEN_ENC_KEY = Buffer.alloc(32, 9).toString("base64");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** wrangler dev が作った Docker コンテナ（本体とプロキシのサイドカー）。名前は workerd-<worker>-<class>-... */
function listAgentContainers(): Set<string> {
  try {
    const out = execFileSync(
      "docker",
      ["ps", "-a", "--filter", "name=workerd-rovo-agent-", "--format", "{{.ID}}"],
      {
        encoding: "utf8",
      },
    );
    return new Set(out.split("\n").filter(Boolean));
  } catch {
    return new Set();
  }
}

const LOCK_DIR = join(tmpdir(), "rovo-e2e-docker.lock");

/**
 * startWrangler 全体の時間配分。vitest の hookTimeout（400 秒）の中に、ロック待ちと ready 待ちの合計が収まるようにする。
 * （超えると beforeAll がタイムアウトして afterAll が走らず、wrangler が残る原因になる）
 */
export const LOCK_WAIT_MS = 60_000;
export const DEFAULT_READY_MS = 300_000;

/** この起動で立てた wrangler の子プロセス（プロセスグループ）。exit / SIGINT / SIGTERM で止める。 */
const liveChildren = new Map<ChildProcess, Set<string>>();
let cleanupInstalled = false;

function killLiveChildren(signal: NodeJS.Signals): void {
  for (const [child, containersBefore] of liveChildren) {
    if (child.pid !== undefined) signalGroup(child.pid, signal);
    // stop() が走れない終わり方でも、この起動中に増えた rovo-agent のコンテナ（サイドカー）は残さない
    removeNewContainers(containersBefore);
  }
}

function removeNewContainers(before: Set<string>): void {
  const leftovers = [...listAgentContainers()].filter((id) => !before.has(id));
  if (leftovers.length === 0) return;
  try {
    execFileSync("docker", ["rm", "-f", ...leftovers], { stdio: "ignore" });
  } catch {
    // 片付けの失敗でテスト結果を変えない
  }
}

function installProcessCleanup(): void {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  // exit は同期処理しか走れないので、SIGKILL を送るだけにする（通常の停止は stop() が済ませている）
  process.on("exit", () => killLiveChildren("SIGKILL"));
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      killLiveChildren("SIGTERM");
      // 既定の動作（終了）に戻して、同じシグナルをもう一度受ける
      process.kill(process.pid, sig);
    });
  }
}

/** 起動した wrangler の記録。テストのプロセスが SIGKILL などで死んでも、次の起動が自分の残りだけを掃除できるようにする。 */
const PID_DIR = join(tmpdir(), "rovo-e2e-wrangler-pids");

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 持ち主（テストのプロセス）が死んでいる rovo の wrangler を止める。他のプロジェクトのプロセスは見ない。 */
function sweepStaleWranglers(): void {
  let names: string[];
  try {
    names = readdirSync(PID_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    const owner = Number.parseInt(name, 10);
    if (!Number.isFinite(owner) || pidAlive(owner)) continue;
    const file = join(PID_DIR, name);
    const child = Number.parseInt(readFileSync(file, "utf8"), 10);
    rmSync(file, { force: true });
    if (!Number.isFinite(child) || child <= 1) continue;
    try {
      // pid の使い回しに備え、rovo の wrangler であることを確かめてから止める
      const cmd = execFileSync("ps", ["-o", "command=", "-p", String(child)], { encoding: "utf8" });
      if (cmd.includes(join(AGENT_DIR, "node_modules", "wrangler", "bin", "wrangler.js"))) {
        signalGroup(child, "SIGKILL");
      }
    } catch {
      // 既にいない
    }
  }
}

/**
 * wrangler dev + Docker の E2E は同時に 1 つだけ走らせる（プロセス間の排他ロック。docker-lock.ts）。
 * 後始末が「この起動中に増えた rovo-agent のコンテナ」を消すため、別の起動と並走すると互いのコンテナを消し合い、
 * コンテナが SIGKILL（exit 137）されて不安定になる。
 * 注意: このロックを取るのは E2E の起動同士だけ。E2E の実行中に別に起動した `mise run dev:all` はロックを取らないので、
 * その開発セッションのコンテナ（名前が workerd-rovo-agent-）が後始末で消えることがある。
 */
const acquireDockerLock = (timeoutMs: number) => acquireLock(LOCK_DIR, timeoutMs);

export interface RunningWrangler {
  baseUrl: string;
  stop(): Promise<void>;
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function groupGone(pid: number, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  while (Date.now() < deadline) {
    if (!signalGroup(pid, 0)) return true;
    await sleep(100);
  }
  return !signalGroup(pid, 0);
}

export interface StartWranglerOptions {
  /** wrangler の設定ファイル（先頭が primary。複数なら `-c a -c b` の形で渡る）。repo ルート基準。 */
  configs: string[];
  /** `--var` で渡す値。複数設定のときは先頭（primary）の Worker にしか効かない。 */
  vars: Record<string, string>;
  /**
   * 設定ファイルごとの追加 vars（キーは configs と同じ repo ルート基準のパス）。設定ファイルの隣の .dev.vars に
   * 起動中だけ書く（複数設定の wrangler dev で primary 以外の Worker に ENVIRONMENT=test を渡すため。
   * 既存の .dev.vars は退避して、停止時に戻す）。
   */
  configVars?: Record<string, Record<string, string>>;
  /** 起動完了とみなす URL（baseUrl からの相対）。応答が返れば ready。 */
  readyPath: string;
  persistDir: string;
  /** ready 待ちの上限。Docker イメージのビルドを含むので長め。LOCK_WAIT_MS との合計が hookTimeout に収まるようにする。 */
  readyDeadlineMs?: number;
  /** 待ち受けポート。事前に決める必要があるとき（PUBLIC_BASE_URL を vars に入れる等）だけ指定する。省略時は空きポート。 */
  port?: number;
}

/**
 * wrangler dev を起動して ready まで待つ。停止は stop()（プロセスグループごと SIGTERM → 期限後 SIGKILL）。
 * SIGTERM で wrangler が起動したコンテナも片付く。
 */
export async function startWrangler(opts: StartWranglerOptions): Promise<RunningWrangler> {
  let releaseLock: () => void;
  try {
    releaseLock = await acquireDockerLock(LOCK_WAIT_MS);
  } catch (e) {
    throw new Error(
      `${LOCK_WAIT_MS / 1000} 秒待っても Docker E2E のロックを取れませんでした。別の E2E が実行中か、残っている vitest / wrangler を確認してください。\n${e instanceof Error ? e.message : String(e)}`,
    );
  }
  try {
    sweepStaleWranglers();
    return await startLocked(opts, releaseLock);
  } catch (e) {
    releaseLock();
    throw e;
  }
}

async function startLocked(
  opts: StartWranglerOptions,
  releaseLock: () => void,
): Promise<RunningWrangler> {
  const port = opts.port ?? (await freePort());
  const inspectorPort = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const bin = join(AGENT_DIR, "node_modules", "wrangler", "bin", "wrangler.js");
  // --local は先頭の Worker にしか効かない。2 つ目以降は、遠隔のバインディングを外した設定を起動中だけ置いて渡す（local-config.ts）
  const [primary, ...others] = opts.configs;
  const localConfigs = others.map((c) => writeLocalConfig(join(REPO_ROOT, c)));
  const args = [
    bin,
    "dev",
    // 遠隔のバインディング（AI）を切る。E2E は偽のサーバーだけを使い、付けないと起動に Cloudflare の認証が要る（CI には無い）
    "--local",
    ...[primary ?? "", ...localConfigs.map((c) => c.path)].flatMap((c) => ["-c", c]),
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--inspector-port",
    String(inspectorPort),
    ...Object.entries(opts.vars).flatMap(([k, v]) => ["--var", `${k}:${v}`]),
    "--persist-to",
    opts.persistDir,
    "--log-level",
    "info",
  ];
  // 設定ファイルの隣の .dev.vars に起動中だけ書く。前回の異常終了の残骸は、書く前に戻す（dev-vars.ts）
  const restores = Object.entries(opts.configVars ?? {}).map(([config, vars]) =>
    writeDevVars(join(REPO_ROOT, dirname(config), ".dev.vars"), vars),
  );
  const restoreFiles = () => {
    process.off("exit", restoreFiles);
    for (const r of restores) r();
    for (const c of localConfigs) c.remove();
  };
  process.on("exit", restoreFiles);
  const containersBefore = listAgentContainers();
  // wrangler の出力は、テストを流した場所の外（$TMPDIR/rovo-e2e-logs/…）に保存する。失敗の調査はこのファイルを読む
  const wranglerLog = e2eLog().wranglerLog(
    opts.configs.map((c) => c.split("/").slice(-2, -1)[0] ?? "wrangler").join("+"),
  );
  const logs: string[] = [];
  const child: ChildProcess = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  liveChildren.set(child, containersBefore);
  installProcessCleanup();
  const pidFile = join(PID_DIR, String(process.pid));
  try {
    mkdirSync(PID_DIR, { recursive: true });
    if (child.pid !== undefined) writeFileSync(pidFile, String(child.pid));
  } catch {
    // 記録できなくても起動は続ける（掃除の保険が減るだけ）
  }
  const debug = process.env.E2E_DEBUG === "1";
  const collect = (d: unknown) => {
    logs.push(String(d));
    wranglerLog.write(String(d));
    if (debug) process.stderr.write(String(d));
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);

  const forget = () => {
    liveChildren.delete(child);
    rmSync(pidFile, { force: true });
  };
  const stop = async () => {
    const pid = child.pid;
    try {
      if (pid === undefined) return;
      if (!signalGroup(pid, "SIGTERM")) return;
      if (await groupGone(pid, 15_000)) return;
      signalGroup(pid, "SIGKILL");
      await groupGone(pid, 3_000);
    } finally {
      forget();
    }
  };
  const stopAndClean = async () => {
    await e2eLog().timed("wrangler stop", stop);
    restoreFiles();
    // wrangler はプロキシのサイドカーを残すことがある。この起動中に増えた分だけ片付ける（既存の開発セッションは触らない）
    removeNewContainers(containersBefore);
    releaseLock();
    process.stderr.write(`[rovo-e2e] wrangler のログ: ${wranglerLog.path}\n`);
  };

  const startedAt = Date.now();
  const deadline = Date.now() + (opts.readyDeadlineMs ?? DEFAULT_READY_MS);
  for (;;) {
    if (child.exitCode !== null) {
      if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL"); // 子孫が残っていれば止める
      forget();
      restoreFiles();
      throw new Error(
        `wrangler dev が終了しました (code=${child.exitCode})。ログ: ${wranglerLog.path}\n${logs.join("")}`,
      );
    }
    if (Date.now() > deadline) {
      await stopAndClean();
      throw new Error(
        `wrangler dev の起動がタイムアウトしました。ログ: ${wranglerLog.path}\n${logs.slice(-40).join("")}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}${opts.readyPath}`, {
        signal: AbortSignal.timeout(2_000),
      });
      await res.body?.cancel();
      break;
    } catch {
      await sleep(500);
    }
  }
  e2eLog().record("wrangler ready", Date.now() - startedAt);
  return { baseUrl, stop: stopAndClean };
}
