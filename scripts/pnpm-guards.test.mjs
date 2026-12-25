// pnpm の歯止め（strictPeerDependencies と minimumReleaseAge）が、実際に効いているかの検査（mise run test:guards）。
// 依存の更新は人が見ずに入るので、設定が消える・緩む、pnpm の major で意味が変わる、のどれでもここで落とす。
//
// 本物の pnpm-workspace.yaml から取った設定を小さな一時の workspace に置き、リポジトリで使う pnpm で install する。
// パッケージは偽の registry（手元の HTTP）から取り、公開日は実行した時刻から計算する。日付が経っても結果は変わらず、
// ネットワークも要らない。どの失敗も「設定を外すと成功する」ことと組で確かめ、別の理由で落ちていないことを示す。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { startFakeRegistry } from "./fixtures/pnpm-guards/fake-registry.mjs";
import { findGuardProblems, requiredAgeMinutes, withoutSettings } from "./pnpm-guards-lib.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const realWorkspace = readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8");
// 一時の workspace に無いパッケージやパッチを指す設定だけを外す。ほかは本物のまま使う
const guarded = withoutSettings(realWorkspace, ["packages", "patchedDependencies"]);
// 待つ長さの境界は設定の値から取る（値を延ばしても、この検査を直さずに済むように）
const REQUIRED_AGE = requiredAgeMinutes(realWorkspace) * 60 * 1000;
const OLD = REQUIRED_AGE + 30 * DAY;

let tmp;
let registry;
let homes = 0;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "rovo-pnpm-guards-"));
  registry = await startFakeRegistry([
    { name: "guard-host", version: "2.0.0", ageMs: OLD },
    {
      name: "guard-plugin",
      version: "1.0.0",
      ageMs: OLD,
      peerDependencies: { "guard-host": "^1.0.0" },
    },
    { name: "guard-fresh", version: "1.0.0", ageMs: OLD },
  ]);
});
after(async () => {
  await registry?.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

/**
 * pnpm を動かす。利用者の設定・ストア・キャッシュ（一度通した lockfile の記録を含む）が結果に混ざらないよう、
 * 環境変数は PATH だけを渡し、HOME などは毎回新しい場所にする。
 */
function pnpm(cwd, args) {
  const home = join(tmp, `home-${homes++}`);
  mkdirSync(home);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"),
  };
  return new Promise((resolve, reject) => {
    const child = spawn("pnpm", args, { cwd, env });
    let output = "";
    child.stdout.on("data", (d) => {
      output += d;
    });
    child.stderr.on("data", (d) => {
      output += d;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

/** 一時の workspace。install のたびに lockfile と node_modules の有無を選べるよう、毎回新しく作る */
function project(dependencies, settings, lockfile) {
  const dir = mkdtempSync(join(tmp, "project-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "guard-project", private: true, dependencies }),
  );
  writeFileSync(join(dir, "pnpm-workspace.yaml"), settings);
  if (lockfile) writeFileSync(join(dir, "pnpm-lock.yaml"), lockfile);
  return dir;
}
const install = (dir, ...args) => pnpm(dir, ["install", `--registry=${registry.url}`, ...args]);
const ok = (r) => assert.equal(r.code, 0, r.output);
const fails = (r, ...patterns) => {
  assert.notEqual(r.code, 0, `失敗するはずの pnpm が成功した:\n${r.output}`);
  for (const p of patterns) assert.match(r.output, p);
};

describe("pnpm-workspace.yaml", () => {
  it("2 つの歯止めが正しい値であり、弱める設定が無い", () => {
    assert.deepEqual(findGuardProblems(realWorkspace), []);
  });
  it("検査に使う pnpm は、package.json の packageManager と同じ版", async () => {
    const { packageManager } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const r = await pnpm(tmp, ["--version"]);
    ok(r);
    assert.equal(`pnpm@${r.output.trim()}`, packageManager);
  });
});

describe("strictPeerDependencies", () => {
  const broken = { "guard-host": "2.0.0", "guard-plugin": "1.0.0" };

  it("peer の崩れた組の解決は失敗し、設定を外すと成功する", async () => {
    fails(
      await install(project(broken, guarded), "--no-frozen-lockfile"),
      /ERR_PNPM_PEER_DEP_ISSUES/,
      /guard-host/,
    );
    const loose = project(broken, withoutSettings(guarded, ["strictPeerDependencies"]));
    ok(await install(loose, "--no-frozen-lockfile"));
    assert.ok(existsSync(join(loose, "node_modules", "guard-plugin")));
  });

  // strictPeerDependencies は依存を解決し直すときにしか見られず、--frozen-lockfile（CI の install）は
  // peer の崩れた lockfile でも通る。lockfile に入ってしまった崩れは、pnpm peers check で見つける。
  it("peer の崩れた lockfile を pnpm peers check が見つけ、本物の lockfile には崩れが無い", async () => {
    const loose = project(broken, withoutSettings(guarded, ["strictPeerDependencies"]));
    ok(await install(loose, "--lockfile-only"));
    fails(await pnpm(loose, ["peers", "check", "--lockfile-only"]), /guard-host/);

    ok(await pnpm(ROOT, ["peers", "check", "--lockfile-only"]));
  });
});

describe("minimumReleaseAge", () => {
  const deps = { "guard-fresh": "1.0.0" };
  const relaxed = withoutSettings(guarded, ["minimumReleaseAge"]);
  let lockfile;

  before(async () => {
    registry.setAge("guard-fresh", OLD);
    const dir = project(deps, relaxed);
    ok(await install(dir, "--lockfile-only"));
    lockfile = readFileSync(join(dir, "pnpm-lock.yaml"), "utf8");
  });
  const frozen = (settings) => install(project(deps, settings, lockfile), "--frozen-lockfile");

  it("待つ長さに足りない版を含む lockfile の install は失敗し、設定を外すと成功する", async () => {
    registry.setAge("guard-fresh", REQUIRED_AGE - HOUR);
    fails(await frozen(guarded), /ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION/, /guard-fresh@1\.0\.0/);
    ok(await frozen(relaxed));
  });
  it("待つ長さを過ぎれば、同じ lockfile のまま通る", async () => {
    registry.setAge("guard-fresh", REQUIRED_AGE + HOUR);
    ok(await frozen(guarded));
  });
  it("急ぐときは、minimumReleaseAgeExclude に書いた版だけが待たずに通る", async () => {
    registry.setAge("guard-fresh", REQUIRED_AGE - HOUR);
    const base = withoutSettings(guarded, ["minimumReleaseAgeExclude"]);
    const exclude = (item) => `${base}\nminimumReleaseAgeExclude:\n  - ${item}\n`;
    ok(await frozen(exclude("guard-fresh@1.0.0")));
    fails(await frozen(exclude("guard-fresh@1.0.1")), /ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION/);
  });
});
