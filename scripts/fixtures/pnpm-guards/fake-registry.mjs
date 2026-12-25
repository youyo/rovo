// 偽の npm registry（pnpm-guards.test.mjs 用）。手元の HTTP だけで動き、本物の registry には触れない。
// 公開日は「問い合わせを受けた時刻の ageMs 前」として毎回計算する。日付を固定で書くと、時間が経ったときに
// 「公開から 3 日未満の版」がいなくなり、検査が何も確かめなくなるため。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** package.json だけの tarball（npm の決まりどおり package/ の下に置く） */
function packTarball(manifest) {
  const dir = mkdtempSync(join(tmpdir(), "rovo-fake-registry-"));
  try {
    mkdirSync(join(dir, "package"));
    writeFileSync(join(dir, "package", "package.json"), JSON.stringify(manifest));
    return execFileSync("tar", ["-czf", "-", "-C", dir, "package"], {
      // macOS の tar が拡張属性のファイル（._*）を混ぜないようにする
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * packages: { name, version, ageMs, peerDependencies? } の配列。
 * 返す setAge(name, ageMs) で、同じ版の公開日だけを変えられる。
 */
export async function startFakeRegistry(packages) {
  const entries = packages.map(({ ageMs, ...manifest }) => ({
    manifest,
    ageMs,
    tarball: packTarball(manifest),
  }));
  let url = "";
  const tarballPath = (m) => `/${m.name}/-/${m.name}-${m.version}.tgz`;

  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const tarball = entries.find((e) => tarballPath(e.manifest) === path);
    if (tarball) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(tarball.tarball);
      return;
    }
    const versions = entries.filter((e) => `/${e.manifest.name}` === path);
    if (versions.length === 0) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    const publishedAt = (e) => new Date(Date.now() - e.ageMs).toISOString();
    const dates = versions.map(publishedAt);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        name: versions[0].manifest.name,
        "dist-tags": { latest: versions.at(-1).manifest.version },
        modified: dates.at(-1),
        time: {
          created: dates[0],
          modified: dates.at(-1),
          ...Object.fromEntries(versions.map((e, i) => [e.manifest.version, dates[i]])),
        },
        versions: Object.fromEntries(
          versions.map((e) => [
            e.manifest.version,
            {
              ...e.manifest,
              dist: {
                tarball: `${url}${tarballPath(e.manifest)}`,
                integrity: `sha512-${createHash("sha512").update(e.tarball).digest("base64")}`,
                shasum: createHash("sha1").update(e.tarball).digest("hex"),
              },
            },
          ]),
        ),
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}`;

  return {
    url,
    setAge(name, ageMs) {
      for (const e of entries) if (e.manifest.name === name) e.ageMs = ageMs;
    },
    stop() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
