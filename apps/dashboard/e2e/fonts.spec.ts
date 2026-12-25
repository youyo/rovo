import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, loginAs, rail, taskPath, test } from "./fixtures";
import { readState } from "./state";

const s = readState();

const FAMILIES = ["IBM Plex Sans JP", "JetBrains Mono"];

/** 必要な書体（本文 IBM Plex Sans JP・ログ JetBrains Mono の 400 / 700）が読み込み済みになるまで待つ。読み込みの途中で次のページへ移らないため */
async function waitFontsLoaded(page: Page) {
  await page.evaluate(async () => {
    await Promise.all(
      [
        '400 1em "IBM Plex Sans JP"',
        '700 1em "IBM Plex Sans JP"',
        '400 1em "JetBrains Mono"',
        '700 1em "JetBrains Mono"',
      ].map((f) => document.fonts.load(f, "Aa")),
    );
    await document.fonts.ready;
  });
  for (const f of [
    '400 1em "IBM Plex Sans JP"',
    '700 1em "IBM Plex Sans JP"',
    '400 1em "JetBrains Mono"',
    '700 1em "JetBrains Mono"',
  ]) {
    expect(await page.evaluate((x) => document.fonts.check(x, "Aa"), f), f).toBe(true);
  }
}

type Woff = { url: string; bytes: number; type: string };

test("(11) 書体は同梱のものが同一オリジンから読まれ、外部ホストへの要求は 0 件", async ({
  page,
  net,
}, testInfo) => {
  const fonts: Woff[] = [];
  // 本文はブラウザに渡す前に読んで数える。応答を受けた後に読むと、画面の移動で本文が捨てられて 0 バイトに見える
  // （ログインの画面の書体は、ボタンを押した移動に追い越される）。外部ホストはここに当てず、net の記録と中断に任せる
  await page.route(
    (url) => url.hostname === "127.0.0.1" && url.pathname.endsWith(".woff2"),
    async (route) => {
      // 転送は追わずにブラウザへ返す（ここで追うと、外部ホストへの転送が net の記録に残らない）
      const res = await route.fetch({ maxRedirects: 0 });
      const body = await res.body();
      fonts.push({
        url: route.request().url(),
        bytes: body.length,
        type: res.headers()["content-type"] ?? "",
      });
      // 移動で取り消された要求には渡せない。数えた後なので捨ててよい
      await route.fulfill({ response: res, body }).catch(() => {});
    },
  );

  await loginAs(page, s.users.alice);
  await expect(rail(page, s.tasks.done as string)).toBeVisible();
  // コンソールとステータスバーまで描き終えてから待つ（これらが使う書体の読み込みを、次の移動で中断しない）
  await expect(page.locator(".console h1")).toBeVisible();
  await expect(page.locator(".statusbar")).toBeVisible();
  await waitFontsLoaded(page);
  const firstPaintFonts = fonts.map((f) => ({ ...f }));
  // 詳細（画面の出力）
  await page.goto(taskPath(s.tasks.done as string));
  // 出力は行の中（▸ を開くと出る）
  const stepOut = page.locator("ol.steps li.step").filter({ hasText: "pnpm test" });
  await expect(stepOut.locator("summary")).toBeVisible();
  await stepOut.locator("summary").click();
  await expect(stepOut.locator("pre.output")).toBeVisible();
  await waitFontsLoaded(page);

  const loaded = await page.evaluate(() =>
    [...document.fonts]
      .filter((f) => f.status === "loaded")
      .map((f) => f.family.replace(/["']/g, "")),
  );
  for (const family of FAMILIES) {
    expect(loaded, `${family} が読み込まれていない`).toContain(family);
  }

  expect(fonts.length).toBeGreaterThan(0);
  const origin = new URL(s.baseUrl).origin;
  for (const f of fonts) {
    expect(f.url.startsWith(`${origin}/dashboard/assets/`), f.url).toBe(true);
    expect(f.type, f.url).toMatch(/font\/woff2|application\/(font-woff2|octet-stream)/);
    expect(f.bytes, f.url).toBeGreaterThan(1000);
  }
  // 書体は本文の IBM Plex Sans JP とログの JetBrains Mono だけ（旧い書体は読まない）
  expect(loaded.filter((f) => !FAMILIES.includes(f))).toEqual([]);
  // unicode-range の分割: 全部は読まない（dist には 200 個ほどある。使う文字を含む分割だけ読む）
  const bundled = readdirSync(join(import.meta.dirname, "..", "dist", "assets")).filter((f) =>
    f.endsWith(".woff2"),
  ).length;
  expect(fonts.length).toBeLessThan(bundled / 2);

  expect(net.external, "外部ホストへの要求").toEqual([]);
  for (const u of net.urls) {
    expect(new URL(u).hostname, u).toBe("127.0.0.1");
  }
  expect(net.urls.some((u) => /fonts\.(googleapis|gstatic)\.com/.test(u))).toBe(false);

  const sum = (list: Woff[]) => list.reduce((n, f) => n + f.bytes, 0);
  testInfo.annotations.push({
    type: "font-bytes",
    description: `最初の一覧で ${firstPaintFonts.length} ファイル ${sum(firstPaintFonts)} バイト、詳細まで含めて ${fonts.length} ファイル ${sum(fonts)} バイト`,
  });
  console.log(
    `[fonts] 最初の一覧: ${firstPaintFonts.length} ファイル ${sum(firstPaintFonts)} バイト / 詳細まで: ${fonts.length} ファイル ${sum(fonts)} バイト`,
  );
});
