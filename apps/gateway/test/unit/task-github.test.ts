import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResultDto } from "../../src/agent/contract";
import { MANAGED_BEGIN, MANAGED_END } from "../../src/github/pr-body";
import { createTaskService } from "../../src/tasks/service";
import { getFakeApp, type UnitGitHubEnv } from "../support/unit-github";
import { fakeAgent, newTaskId, taskStub as rawTaskStub, sampleInput } from "./helpers";
import { clearTaskAlarms, recordTaskStub } from "./pr-helpers";

// このファイルが taskStub から作るタスクはすべて記録し、afterEach で alarm を消す（clearTaskAlarms。理由は pr-helpers.ts）。
const taskStub = (id: string) => recordTaskStub(rawTaskStub(id));

afterEach(clearTaskAlarms);

const OWNER = 701;
const REPO = "acme/widgets";
const app = () => getFakeApp(env as unknown as UnitGitHubEnv);

type TaskStub = ReturnType<typeof taskStub>;

function rows<T>(stub: TaskStub, sql: string, ...b: unknown[]): Promise<T[]> {
  return runInDurableObject(
    stub,
    (_i, state) => state.storage.sql.exec(sql, ...b).toArray() as T[],
  );
}

async function createTask(overrides: Record<string, unknown> = {}) {
  const id = newTaskId();
  const stub = taskStub(id);
  const r = await stub.ensureCreated(sampleInput(id, OWNER, overrides));
  if (!r.ok) throw new Error(`ensureCreated failed: ${r.code}`);
  return { id, stub, agent: fakeAgent(id), branch: `agent/task-${id}` };
}

const status = async (stub: TaskStub) => {
  const r = await stub.getStatus(OWNER);
  if (!r.ok) throw new Error("not found");
  return r.task;
};
const eventTypes = async (stub: TaskStub) =>
  (await rows<{ type: string }>(stub, "SELECT type FROM events ORDER BY seq")).map((e) => e.type);
const eventsOf = async (stub: TaskStub, type: string) =>
  (await rows<{ payload: string }>(stub, "SELECT payload FROM events WHERE type = ?", type)).map(
    (e) => JSON.parse(e.payload) as Record<string, unknown>,
  );
const gl = async (stub: TaskStub) =>
  (await rows<Record<string, unknown>>(stub, "SELECT * FROM github_link"))[0] ?? {};
const failReason = async (stub: TaskStub) =>
  (await eventsOf(stub, "status_changed")).find((e) => e.status === "FAILED")?.reason;

/** DO の時計と偽 GitHub の時計を、同じだけ進める。 */
async function warp(stub: TaskStub, ms: number) {
  const clock = () => Date.now() + ms;
  await runInDurableObject(stub, (i) => {
    (i as unknown as { now: () => number }).now = clock;
  });
  app().now = clock;
}

async function setEnv(stub: TaskStub, patch: Record<string, string | undefined>) {
  await runInDurableObject(stub, (i) => {
    const o = i as unknown as { env: Record<string, unknown> };
    o.env = { ...o.env, ...patch };
  });
}

/** git の token（contents:write）だけ。読み取り専用 token（metadata:read）は除く */
const gitTokenList = () =>
  app()
    .tokenList()
    .filter((t) => t.permissions.contents === "write");
/** 読み取り専用 token（api.github.com の releases 用。metadata:read だけ） */
const readTokenList = () =>
  app()
    .tokenList()
    .filter((t) => JSON.stringify(t.permissions) === JSON.stringify({ metadata: "read" }));

const pullOf = (branch: string) =>
  app()
    .pulls(REPO)
    .find((p) => p.head === branch);

function completedResult(
  commitSha: string,
  over: Partial<Extract<ResultDto, { summary: string }>> = {},
): ResultDto {
  return {
    status: "completed",
    summary: "All good",
    verification: {
      commands: [{ argv: ["npm", "test"] }],
      results: [{ argv: ["npm", "test"], exitCode: 0, timedOut: false, output: "ok" }],
      verified: true,
      attempts: 1,
      commitSha,
    },
    warnings: [],
    patchTooLarge: false,
    pushedSha: commitSha,
    usage: {
      costUsd: 1.5,
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    ...over,
  } as ResultDto;
}

describe("CREATING: 初期コミット・ブランチ・Draft PR", () => {
  it("決定的な初期コミット → ブランチ → Draft PR → draft_pr_created → トークン付きで AgentDO.start", async () => {
    const { id, stub, agent, branch } = await createTask();
    await stub.advance();

    const [row] = await rows<{ created_at: number }>(stub, "SELECT created_at FROM task");
    const g = await gl(stub);
    const initialSha = g.initial_sha as string;
    const c = app().commit(REPO, initialSha);
    expect(c).toMatchObject({ message: `rovo: start task ${id}`, parents: [expect.any(String)] });
    const date = new Date(row?.created_at ?? 0).toISOString().replace(/\.\d{3}Z$/, "Z");
    expect(c?.author.date).toBe(date);
    expect(c?.committer.date).toBe(date);
    expect(app().branch(REPO, branch)).toBe(initialSha);

    const pr = pullOf(branch);
    expect(pr).toMatchObject({ draft: true, base: "main", title: "Implement authentication" });
    expect(pr?.body).toContain(MANAGED_BEGIN);

    expect(await eventTypes(stub)).toEqual([
      "created",
      "audit",
      "draft_pr_created",
      "status_changed",
    ]);
    const [ev] = await eventsOf(stub, "draft_pr_created");
    expect(ev).toMatchObject({ number: pr?.number, draft: true, branch });
    expect((await status(stub)).draft_pr_url).toBe(
      `https://github.test/${REPO}/pull/${pr?.number}`,
    );
    expect((await status(stub)).status).toBe("RUNNING");

    const { specs } = await agent.calls();
    expect(specs[0]).toMatchObject({ branch, initialSha });
    expect(specs[0]?.gitCredential.token).toMatch(/^ghs_/);
    expect(specs[0]?.gitCredential.expiresAt).toBeGreaterThan(Date.now() + 50 * 60_000);
  });

  it("作者は App の bot（<id>+<slug>[bot] の noreply）。初期コミットの author / committer と、agent へ渡す commitAuthor が同じ", async () => {
    const { stub, agent } = await createTask();
    await stub.advance();
    const who = { name: "acme-rovo[bot]", email: "12345+acme-rovo[bot]@users.noreply.github.com" };
    const c = app().commit(REPO, (await gl(stub)).initial_sha as string);
    expect(c).toMatchObject({ author: who, committer: who });
    const { specs } = await agent.calls();
    expect(specs[0]?.commitAuthor).toEqual(who);
  });

  it("bot の id の取得は認証付き（Installation Token）で行う", async () => {
    const { stub } = await createTask();
    await stub.advance();
    const reqs = app()
      .requests()
      .filter((r) => r.method === "GET" && r.path.startsWith("/users/"));
    expect(reqs.length).toBeGreaterThan(0);
    for (const r of reqs) expect(r.auth).toBe("token");
  });

  it("予備の作者にしたときは理由（what / status）を warn に出す。トークンは出さない", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      app().setFault({ pattern: "^GET /users/", status: 403 });
      const { stub } = await createTask();
      await stub.advance();
      const line = warn.mock.calls
        .map((c) => c.join(" "))
        .find((l) => l.includes("[bot-identity]"));
      expect(line).toContain("fallback");
      expect(line).toContain("status=403");
      expect(line).not.toMatch(/ghs_/);
    } finally {
      warn.mockRestore();
      app().setFault({ pattern: "^GET /users/", status: null });
    }
  });

  it("bot の id が引けない（障害）と、GitHub のアカウントに結び付かない rovo@noreply.invalid にする。タスクは止めない", async () => {
    app().setFault({ pattern: "^GET /users/", status: 500 });
    const { stub, agent } = await createTask();
    await stub.advance();
    const who = { name: "rovo", email: "rovo@noreply.invalid" };
    const c = app().commit(REPO, (await gl(stub)).initial_sha as string);
    expect(c).toMatchObject({ author: who, committer: who });
    expect((await status(stub)).status).toBe("RUNNING");
    expect((await agent.calls()).specs[0]?.commitAuthor).toEqual(who);
    app().setFault({ pattern: "^GET /users/", status: null });
  });

  it("トークンは repository_ids と permissions を絞って発行され、JWT で認証される", async () => {
    const { stub } = await createTask();
    await stub.advance();
    const issue = app()
      .requests()
      .find((r) => r.path === "/app/installations/77/access_tokens");
    expect(issue).toMatchObject({
      method: "POST",
      auth: "jwt",
      body: {
        repository_ids: [4242],
        permissions: { contents: "write", pull_requests: "write", metadata: "read" },
      },
    });
  });

  it("トークンは暗号化して保存する。spec 列にも平文のトークンは入らない", async () => {
    const { stub, agent } = await createTask();
    await stub.advance();
    const token = (await agent.calls()).specs[0]?.gitCredential.token ?? "";
    const dump = JSON.stringify([
      await rows(stub, "SELECT * FROM git_token"),
      await rows(stub, "SELECT * FROM agent_link"),
      await rows(stub, "SELECT * FROM github_link"),
      await rows(stub, "SELECT * FROM events"),
    ]);
    expect(token).not.toBe("");
    expect(dump).not.toContain(token);
  });

  it("再試行しても初期コミットのリクエスト本文は同じ（SHA が変わらない）", async () => {
    const { stub } = await createTask();
    app().setFault({ pattern: "^POST /repos/.*/git/refs$", status: 500, count: 1 });
    await stub.advance();
    expect((await status(stub)).status).toBe("CREATING");
    // 失敗の直前に、初期コミットの SHA は永続化されている（ref を作る前）
    const g1 = await gl(stub);
    expect(g1.initial_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(g1.branch_ready).toBe(0);
    await warp(stub, 120_000);
    await runDurableObjectAlarm(stub);
    expect((await status(stub)).status).toBe("RUNNING");
    expect((await gl(stub)).initial_sha).toBe(g1.initial_sha);
    const bodies = app()
      .requests()
      .filter((r) => r.method === "POST" && r.path.endsWith("/git/commits"))
      .map((r) => JSON.stringify(r.body));
    expect(new Set(bodies).size).toBe(1);
  });

  it("ブランチが既にあれば compare で確かめる: identical / ahead は使う", async () => {
    for (const mode of ["identical", "ahead"] as const) {
      const { stub, branch } = await createTask();
      app().setFault({ pattern: "^POST /repos/.*/pulls$", status: 500, count: 1 });
      await stub.advance(); // コミットとブランチまで進み、PR で止まる
      const init = (await gl(stub)).initial_sha as string;
      if (mode === "ahead") {
        const next = await app().addCommit(REPO, init, "work");
        app().setBranch(REPO, branch, next);
      }
      // 別の経路（ref の作成が先に済んでいた状況）を再現する: branch_ready を戻して再実行
      await runInDurableObject(stub, (_i, s) =>
        s.storage.sql.exec("UPDATE github_link SET branch_ready = 0"),
      );
      await warp(stub, 120_000);
      await runDurableObjectAlarm(stub);
      expect((await status(stub)).status).toBe("RUNNING");
      expect(app().branch(REPO, branch)).not.toBeNull();
    }
  });

  it("ブランチが behind / diverged なら FAILED（branch_conflict）。削除も force もしない", async () => {
    for (const mode of ["behind", "diverged"] as const) {
      const { stub, branch } = await createTask();
      app().setFault({ pattern: "^POST /repos/.*/pulls$", status: 500, count: 1 });
      await stub.advance();
      const init = (await gl(stub)).initial_sha as string;
      const c = app().commit(REPO, init);
      const parent = c?.parents[0] as string;
      const moved =
        mode === "behind" ? parent : await app().addCommit(REPO, parent, `side-${mode}`);
      app().setBranch(REPO, branch, moved);
      await runInDurableObject(stub, (_i, s) =>
        s.storage.sql.exec("UPDATE github_link SET branch_ready = 0"),
      );
      await warp(stub, 120_000);
      await runDurableObjectAlarm(stub);
      expect((await status(stub)).status).toBe("FAILED");
      expect(await failReason(stub)).toBe("branch_conflict");
      expect(app().branch(REPO, branch)).toBe(moved);
      expect(
        app()
          .requests()
          .some((r) => r.method === "DELETE" && r.path.includes("/git/")),
      ).toBe(false);
    }
  });

  it("既に open な PR があれば（base が一致すれば）それを使い、新しい PR は作らない", async () => {
    const { stub, branch } = await createTask();
    app().setFault({ pattern: "^POST /repos/.*/pulls$", status: 500, count: 1 });
    await stub.advance();
    const number = app().seedPull(REPO, { head: branch, base: "main" });
    await warp(stub, 120_000);
    const posts = () =>
      app()
        .requests()
        .filter((r) => r.method === "POST" && r.path.endsWith("/pulls")).length;
    const before = posts();
    await runDurableObjectAlarm(stub);
    expect((await status(stub)).status).toBe("RUNNING");
    expect(posts()).toBe(before);
    expect((await eventsOf(stub, "draft_pr_created"))[0]).toMatchObject({ number });
  });

  it("既存 PR の base が base_ref と違えば FAILED（pr_base_mismatch）", async () => {
    const { stub, branch } = await createTask();
    app().setFault({ pattern: "^POST /repos/.*/pulls$", status: 500, count: 1 });
    await stub.advance();
    app().seedPull(REPO, { head: branch, base: "develop" });
    await warp(stub, 120_000);
    await runDurableObjectAlarm(stub);
    expect((await status(stub)).status).toBe("FAILED");
    expect(await failReason(stub)).toBe("pr_base_mismatch");
  });

  it("PR の作成が 422（already exists）なら、もう一度 GET して使う", async () => {
    const { stub, branch } = await createTask();
    app().setFault({ pattern: "^POST /repos/.*/pulls$", status: 500, count: 1 });
    await stub.advance();
    const number = app().seedPull(REPO, { head: branch, base: "main" });
    // 最初の一覧は「無い」と答える（作成の競合を再現）
    app().setFault({ pattern: "^GET /repos/.*/pulls$", status: 200, count: 1, body: [] });
    await warp(stub, 120_000);
    await runDurableObjectAlarm(stub);
    expect((await status(stub)).status).toBe("RUNNING");
    expect((await eventsOf(stub, "draft_pr_created"))[0]).toMatchObject({ number });
  });
});

describe("Draft PR を作れない場合（DRAFT_PR_FALLBACK）", () => {
  it("既定（fail）: FAILED（draft_pr_unsupported）。通常の PR は作らない", async () => {
    app().setDraftUnsupported(true);
    const { stub, branch } = await createTask();
    await stub.advance();
    expect((await status(stub)).status).toBe("FAILED");
    expect(await failReason(stub)).toBe("draft_pr_unsupported");
    expect(pullOf(branch)).toBeUndefined();
  });

  it.each(["", "yes", "READY?", "true", "1"])(
    "不正な値 %j は fail として扱う（fail-closed）",
    async (v) => {
      app().setDraftUnsupported(true);
      const { stub, branch } = await createTask();
      await setEnv(stub, { DRAFT_PR_FALLBACK: v });
      await stub.advance();
      expect(await failReason(stub)).toBe("draft_pr_unsupported");
      expect(pullOf(branch)).toBeUndefined();
    },
  );

  it("ready: [WIP] 付きの通常の PR を作り、本文冒頭に注記、警告 draft_pr_unavailable を残す", async () => {
    app().setDraftUnsupported(true);
    const { stub, branch } = await createTask();
    await setEnv(stub, { DRAFT_PR_FALLBACK: "ready" });
    await stub.advance();
    expect((await status(stub)).status).toBe("RUNNING");
    const pr = pullOf(branch);
    expect(pr).toMatchObject({ draft: false, title: "[WIP] Implement authentication" });
    expect(pr?.body.startsWith(">")).toBe(true);
    expect(pr?.body).toMatch(/Do not merge/);
    expect((await eventsOf(stub, "draft_pr_created"))[0]).toMatchObject({ draft: false });
    expect((await eventsOf(stub, "warning")).map((w) => w.code)).toContain("draft_pr_unavailable");
    expect(String((await gl(stub)).warnings)).toContain("draft_pr_unavailable");
  });

  it("ready でも、Draft に関係しない 422 では通常の PR に切り替えず FAILED", async () => {
    app().setFault({
      pattern: "^POST /repos/.*/pulls$",
      status: 422,
      message: "Validation Failed",
      body: { message: "Validation Failed", errors: [{ field: "head", code: "invalid" }] },
    });
    const { stub, branch } = await createTask();
    await setEnv(stub, { DRAFT_PR_FALLBACK: "ready" });
    await stub.advance();
    expect((await status(stub)).status).toBe("FAILED");
    expect(await failReason(stub)).toBe("github_unprocessable");
    expect(pullOf(branch)).toBeUndefined();
  });
});

describe("Draft の判定と既存 PR の再利用", () => {
  it("base_ref の名前に draft を含むだけの無関係な 422 では、ready でも通常の PR に切り替えない", async () => {
    app().setFault({
      pattern: "^POST /repos/.*/pulls$",
      status: 422,
      count: 1, // 通常の PR への切り替えが起きれば、2 回目は成功してしまう
      message: "Validation Failed",
      body: {
        message: "Validation Failed",
        errors: [
          {
            resource: "PullRequest",
            field: "base",
            message: "base branch draft-feature is invalid",
          },
        ],
      },
    });
    const { stub, branch } = await createTask();
    await setEnv(stub, { DRAFT_PR_FALLBACK: "ready" });
    await stub.advance();
    expect(await failReason(stub)).toBe("github_unprocessable");
    expect(pullOf(branch)).toBeUndefined();
  });

  it("既存の open PR が Draft でなければ、既定（fail）では FAILED（existing_pr_not_draft）", async () => {
    const { stub, branch } = await createTask();
    app().setFault({ pattern: "^POST /repos/.*/pulls$", status: 500, count: 1 });
    await stub.advance();
    app().seedPull(REPO, { head: branch, base: "main", draft: false });
    await warp(stub, 120_000);
    await runDurableObjectAlarm(stub);
    expect((await status(stub)).status).toBe("FAILED");
    expect(await failReason(stub)).toBe("existing_pr_not_draft");
  });

  it("既存の open PR が Draft でなくても、ready なら警告（existing_pr_not_draft）付きで使う", async () => {
    const { stub, branch } = await createTask();
    await setEnv(stub, { DRAFT_PR_FALLBACK: "ready" });
    app().setFault({ pattern: "^POST /repos/.*/pulls$", status: 500, count: 1 });
    await stub.advance();
    const number = app().seedPull(REPO, { head: branch, base: "main", draft: false });
    await warp(stub, 120_000);
    await runDurableObjectAlarm(stub);
    expect((await status(stub)).status).toBe("RUNNING");
    expect((await eventsOf(stub, "draft_pr_created"))[0]).toMatchObject({ number, draft: false });
    const codes = (await eventsOf(stub, "warning")).map((w) => w.code);
    expect(codes).toContain("existing_pr_not_draft");
    expect(codes).not.toContain("draft_pr_unavailable");
  });
});

describe("GitHub のエラー分類と backoff", () => {
  it("base_sha が無ければ FAILED（base_sha_not_found）", async () => {
    app().markMissing(REPO, "0123456789abcdef0123456789abcdef01234567");
    const { stub } = await createTask();
    await stub.advance();
    expect(await failReason(stub)).toBe("base_sha_not_found");
  });

  it("準備の段階の失敗（base_sha_not_found）は、task_result の reason と failure_phase に出て、next_steps が 40 桁の SHA を確かめるよう案内する", async () => {
    app().markMissing(REPO, "0123456789abcdef0123456789abcdef01234567");
    const { id, stub } = await createTask();
    await stub.advance();
    const r = await stub.result(OWNER);
    if (!r.ok) throw new Error(`result failed: ${r.code}`);
    expect(r.result).toMatchObject({
      status: "FAILED",
      reason: "base_sha_not_found",
      failure_phase: "setup",
      pr: null,
    });
    // 既存の warnings は残す
    expect(r.result.warnings).toEqual([`${id}: the agent produced no result`]);

    const v = await createTaskService(env).result({ githubUserId: OWNER, login: "alice" }, id);
    if (!v.ok) throw new Error("service result failed");
    expect(v.value.reason).toBe("base_sha_not_found");
    expect(v.value.next_steps).toContain("base_sha_not_found");
    expect(v.value.next_steps).toContain("40 桁");
    expect(v.value.next_steps).toContain("git ls-remote");
    expect(v.value.next_steps).toContain("task_start");
  });

  it("base_sha_not_found 以外の準備の失敗は、reason を出して汎用の案内になる", async () => {
    app().setFault({ pattern: "^POST /repos/.*/git/commits$", status: 403, count: 1 });
    const { id, stub } = await createTask();
    await stub.advance();
    const r = await stub.result(OWNER);
    if (!r.ok) throw new Error(`result failed: ${r.code}`);
    expect(r.result).toMatchObject({
      status: "FAILED",
      reason: "github_forbidden",
      failure_phase: "setup",
    });
    const v = await createTaskService(env).result({ githubUserId: OWNER, login: "alice" }, id);
    if (!v.ok) throw new Error("service result failed");
    expect(v.value.next_steps).toContain("github_forbidden");
    expect(v.value.next_steps).not.toContain("git ls-remote");
  });

  it("403（権限不足）は FAILED（github_forbidden）、404（見えない）は FAILED（github_not_found）", async () => {
    app().setFault({ pattern: "^POST /repos/.*/git/commits$", status: 403, count: 1 });
    const a = await createTask();
    await a.stub.advance();
    expect(await failReason(a.stub)).toBe("github_forbidden");

    const b = await createTask({ installation_id: 999 });
    await b.stub.advance();
    expect(await failReason(b.stub)).toBe("github_not_found");
  });

  it("401 は警告（1 回）を出して再試行し、直れば進む", async () => {
    app().setFault({ pattern: "^POST /app/installations/", status: 401, count: 3 });
    const { stub } = await createTask();
    await stub.advance();
    expect((await status(stub)).status).toBe("CREATING");
    expect((await eventsOf(stub, "warning")).map((w) => w.code)).toEqual(["github_auth_failed"]);
    for (let i = 0; i < 2; i++) {
      await warp(stub, (i + 1) * 120_000);
      await runDurableObjectAlarm(stub);
    }
    expect((await eventsOf(stub, "warning")).length).toBe(1);
    await warp(stub, 4 * 120_000);
    await runDurableObjectAlarm(stub);
    expect((await status(stub)).status).toBe("RUNNING");
  });

  it("429 の Retry-After を尊重し、その間は GitHub を呼ばない", async () => {
    app().setFault({
      pattern: "^POST /repos/.*/git/commits$",
      status: 429,
      count: 1,
      headers: { "retry-after": "30" },
    });
    const { stub } = await createTask();
    await stub.advance();
    const g = await gl(stub);
    expect((await status(stub)).status).toBe("CREATING");
    expect(g.setup_retry_at as number).toBeGreaterThanOrEqual(Date.now() + 29_000);
    const n = app().requests().length;
    await runDurableObjectAlarm(stub); // まだ待ち時間の内
    expect(app().requests().length).toBe(n);
    await warp(stub, 31_000);
    await runDurableObjectAlarm(stub);
    expect((await status(stub)).status).toBe("RUNNING");
  });

  it("secondary rate limit（403 + 本文）も再試行する", async () => {
    app().setFault({
      pattern: "^POST /repos/.*/git/commits$",
      status: 403,
      count: 1,
      message: "You have exceeded a secondary rate limit.",
    });
    const { stub } = await createTask();
    await stub.advance();
    expect((await status(stub)).status).toBe("CREATING");
    await warp(stub, 120_000);
    await runDurableObjectAlarm(stub);
    expect((await status(stub)).status).toBe("RUNNING");
  });

  it("5xx は指数 backoff（上限 60 秒）で再試行する", async () => {
    app().setFault({ pattern: "^POST /repos/.*/git/commits$", status: 503 });
    const { stub } = await createTask();
    const delays: number[] = [];
    let clock = 0;
    for (let i = 0; i < 8; i++) {
      await warp(stub, clock);
      await runDurableObjectAlarm(stub).catch(() => {});
      if (i === 0) await stub.advance();
      const g = await gl(stub);
      delays.push((g.setup_retry_at as number) - (Date.now() + clock));
      clock += 61_000;
    }
    const rounded = delays.map((d) => Math.round(d / 1000));
    expect(rounded[0]).toBeGreaterThanOrEqual(1);
    for (let i = 1; i < rounded.length; i++) {
      expect(rounded[i] as number).toBeGreaterThanOrEqual(rounded[i - 1] as number);
    }
    expect(Math.max(...rounded)).toBeLessThanOrEqual(60);
    expect(rounded.at(-1)).toBe(60);
    expect((await status(stub)).status).toBe("CREATING");
  });

  it("CREATING が 10 分を超えたら FAILED（setup_timeout）。予約を返す", async () => {
    app().setFault({ pattern: "^POST /repos/.*/git/commits$", status: 503 });
    const { stub } = await createTask();
    await stub.advance();
    await warp(stub, 11 * 60_000);
    await runDurableObjectAlarm(stub);
    expect((await status(stub)).status).toBe("FAILED");
    expect(await failReason(stub)).toBe("setup_timeout");
    const [l] = await rows<{ finished: number; cancel_state: string }>(
      stub,
      "SELECT * FROM agent_link",
    );
    expect(l).toMatchObject({ finished: 1, cancel_state: "stopped" });
  });

  it("GitHub App が未設定なら FAILED（github_app_not_configured）", async () => {
    const { stub } = await createTask();
    await setEnv(stub, { GITHUB_APP_ID: undefined });
    await stub.advance();
    expect(await failReason(stub)).toBe("github_app_not_configured");
  });

  it("秘密鍵が壊れていても FAILED（トークンやキーの中身は出さない）", async () => {
    const { stub } = await createTask();
    await setEnv(stub, { GITHUB_APP_PRIVATE_KEY: "garbage" });
    await stub.advance();
    expect(await failReason(stub)).toBe("github_app_not_configured");
  });

  it("FAILED になった後、発行済みのトークンは失効する", async () => {
    app().markMissing(REPO, "0123456789abcdef0123456789abcdef01234567");
    const { stub } = await createTask();
    await stub.advance();
    const toks = app().tokenList();
    expect(toks.length).toBeGreaterThan(0);
    expect(toks.every((t) => t.revoked)).toBe(true);
  });
});

describe("トークンの配送と更新", () => {
  it("start の再送では同じ spec（同じトークン）を送る", async () => {
    const { stub, agent } = await createTask();
    await agent.setProgram({ start: ["lose"] });
    await stub.advance();
    await runDurableObjectAlarm(stub);
    const { specs } = await agent.calls();
    expect(specs.length).toBe(2);
    expect(JSON.stringify(specs[1])).toBe(JSON.stringify(specs[0]));
    expect(gitTokenList().length).toBe(1);
    expect(readTokenList().length).toBe(1);
  });

  it("期限の 15 分前になったら新しいトークンを発行して setGitCredential で渡す", async () => {
    const { stub, agent } = await createTask();
    await stub.advance();
    const first = (await agent.calls()).specs[0]?.gitCredential;
    // 期限の 16 分前: まだ更新しない
    await warp(stub, (first?.expiresAt ?? 0) - Date.now() - 16 * 60_000);
    await runDurableObjectAlarm(stub);
    expect((await agent.calls()).setGitCredential).toBe(0);
    // 期限の 14 分前: 更新する
    await warp(stub, (first?.expiresAt ?? 0) - Date.now() - 14 * 60_000);
    await runDurableObjectAlarm(stub);
    const c = await agent.calls();
    expect(c.setGitCredential).toBe(1);
    expect(c.credentials[0]?.token).not.toBe(first?.token);
    expect(c.credentials[0]?.expiresAt).toBeGreaterThan(first?.expiresAt ?? 0);
    // 渡し終えたら、それ以上は発行しない
    const issued = app().tokenList().length;
    await runDurableObjectAlarm(stub);
    expect(app().tokenList().length).toBe(issued);
    expect((await agent.calls()).setGitCredential).toBe(1);
  });

  it("配送は成功するまで同じトークンを再送する（冪等）。再送のたびに発行しない", async () => {
    const { stub, agent } = await createTask();
    await stub.advance();
    const first = (await agent.calls()).specs[0]?.gitCredential;
    await agent.setProgram({ setGitCredential: ["not_ok", "throw", "lose", "ok"] });
    await warp(stub, (first?.expiresAt ?? 0) - Date.now() - 10 * 60_000);
    for (let i = 0; i < 4; i++) await runDurableObjectAlarm(stub);
    const c = await agent.calls();
    expect(c.setGitCredential).toBe(4);
    expect(new Set(c.credentials.map((x) => x.token)).size).toBe(1);
    expect(new Set(c.credentials.map((x) => x.apiRead?.token)).size).toBe(1);
    expect(gitTokenList().length).toBe(2);
    expect(readTokenList().length).toBe(2);
    await runDurableObjectAlarm(stub);
    expect((await agent.calls()).setGitCredential).toBe(4);
  });

  it("未配送のトークン自身が期限切れに近づいたら、再発行して差し替える（期限切れを送り続けない）", async () => {
    const { stub, agent } = await createTask();
    await stub.advance();
    const first = (await agent.calls()).specs[0]?.gitCredential;
    // 1 回目の更新は配送に失敗し続ける
    await agent.setProgram({ setGitCredential: ["lose", "lose"] });
    await warp(stub, (first?.expiresAt ?? 0) - Date.now() - 14 * 60_000);
    await runDurableObjectAlarm(stub);
    const second = (await agent.calls()).credentials[0];
    expect(second?.token).not.toBe(first?.token);
    // 未配送の second も期限の 10 分前になった: 同じものを送らず、再発行して差し替える
    await warp(stub, (second?.expiresAt ?? 0) - Date.now() - 10 * 60_000);
    await runDurableObjectAlarm(stub);
    const calls = await agent.calls();
    const last = calls.credentials.at(-1);
    expect(last?.token).not.toBe(second?.token);
    expect(last?.token).not.toBe(first?.token);
    expect(last?.expiresAt).toBeGreaterThan(second?.expiresAt ?? 0);
  });

  it("新しいトークンを渡せたら、古いトークンは失効させる", async () => {
    const { stub, agent } = await createTask();
    await stub.advance();
    const first = (await agent.calls()).specs[0]?.gitCredential;
    await warp(stub, (first?.expiresAt ?? 0) - Date.now() - 10 * 60_000);
    await runDurableObjectAlarm(stub);
    const [old, fresh] = gitTokenList();
    expect(old?.token).toBe(first?.token);
    expect(old?.revoked).toBe(true);
    expect(fresh?.revoked).toBe(false);
  });
});

describe("読み取り専用トークン（apiRead。api.github.com の releases / attestations 用）", () => {
  const READ_ONLY = { metadata: "read" };
  const readTokens = readTokenList;
  const gitTokens = gitTokenList;

  it("git の token と一緒に、metadata:read だけ・対象リポジトリに絞った token を発行し、start の gitCredential.apiRead で渡す", async () => {
    const { stub, agent } = await createTask();
    await stub.advance();
    const [read] = readTokens();
    expect(readTokens()).toHaveLength(1);
    expect(read?.repoIds).toEqual([4242]);
    const issue = app()
      .requests()
      .filter((r) => r.path === "/app/installations/77/access_tokens")
      .map((r) => r.body);
    expect(issue).toContainEqual({ repository_ids: [4242], permissions: READ_ONLY });
    const cred = (await agent.calls()).specs[0]?.gitCredential;
    expect(cred?.apiRead?.token).toBe(read?.token);
    expect(Math.abs((cred?.apiRead?.expiresAt ?? 0) - (read?.expiresAt ?? 0))).toBeLessThan(1000);
    // git の token（contents:write）は apiRead にならない
    expect(cred?.apiRead?.token).not.toBe(cred?.token);
    expect(gitTokens().map((t) => t.token)).toEqual([cred?.token]);
    // 平文は TaskDO の行に残らない
    const dump = JSON.stringify(await rows(stub, "SELECT * FROM git_token"));
    expect(dump).not.toContain(read?.token);
  });

  it("発行に失敗しても、apiRead を付けずにタスクを進める（fail-soft）", async () => {
    // 1 回目（git の token）は通し、2 回目（読み取り専用）だけ失敗させる
    app().setFault({
      pattern: "^POST /app/installations/.*/access_tokens$",
      status: 500,
      skip: 1,
      count: 1,
    });
    const { stub, agent } = await createTask();
    await stub.advance();
    expect((await status(stub)).status).toBe("RUNNING");
    const cred = (await agent.calls()).specs[0]?.gitCredential;
    expect(cred?.token).toMatch(/^ghs_/);
    expect(cred?.apiRead).toBeUndefined();
    expect(readTokens()).toHaveLength(0);
    app().setFault({ pattern: "^POST /app/installations/.*/access_tokens$", status: null });
  });

  it("期限の前の更新で、apiRead も新しくして渡す。渡せたら古い読み取り専用 token も失効する", async () => {
    const { stub, agent } = await createTask();
    await stub.advance();
    const first = (await agent.calls()).specs[0]?.gitCredential;
    await warp(stub, (first?.expiresAt ?? 0) - Date.now() - 10 * 60_000);
    await runDurableObjectAlarm(stub);
    const next = (await agent.calls()).credentials[0];
    expect(next?.apiRead?.token).toMatch(/^ghs_/);
    expect(next?.apiRead?.token).not.toBe(first?.apiRead?.token);
    expect(next?.apiRead?.token).not.toBe(next?.token);
    const reads = readTokens();
    expect(reads.map((t) => [t.token, t.revoked])).toEqual([
      [first?.apiRead?.token, true],
      [next?.apiRead?.token, false],
    ]);
    // git の token の側の扱いは変わらない
    expect(gitTokens().map((t) => t.revoked)).toEqual([true, false]);
  });

  it("PR の更新など gateway の GitHub 操作には、新しい行でも読み取り専用 token を使わない", async () => {
    const { stub, agent, branch } = await createTask();
    await stub.advance();
    const [read] = readTokens();
    // 読み取り専用 token を偽 GitHub で無効にする。gateway がこれを使えば 401 になり、本文の更新が済まない
    app().expireTokens(read?.token);
    await agent.setProgram({ result: completedResult("f".repeat(40)) });
    await agent.setPhase("completed");
    await stub.advance();
    expect(pullOf(branch)?.body).toContain("COMPLETED");
    expect(await gl(stub)).toMatchObject({ body_done: 1, finalize_done: 1 });
  });

  it("終端で、読み取り専用 token も失効する。events には積まない", async () => {
    const { stub, agent } = await createTask();
    await stub.advance();
    await agent.setProgram({ result: completedResult("f".repeat(40)) });
    await agent.setPhase("completed");
    await stub.advance();
    expect(readTokens()).toHaveLength(1);
    expect(readTokens().every((t) => t.revoked)).toBe(true);
    expect(
      app()
        .tokenList()
        .every((t) => t.revoked),
    ).toBe(true);
    // events（task_wait で見えるもの）には積まない（監査ログ側は task-audit.test.ts）
    const events = (await eventsOf(stub, "audit")).map((e) => String(e.kind));
    expect(events.some((k) => k.startsWith("api_read"))).toBe(false);
    expect((await gl(stub)).finalize_done).toBe(1);
  });
});

describe("Phase 2 で作られた TaskDO（github_link なし）", () => {
  it("start を送らず FAILED（legacy_task）で閉じる", async () => {
    const { stub, agent } = await createTask();
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("DELETE FROM github_link");
    });
    await stub.advance();
    expect((await status(stub)).status).toBe("FAILED");
    expect(await failReason(stub)).toBe("legacy_task");
    expect((await agent.calls()).specs.length).toBe(0);
  });
});

describe("終端: PR の更新とトークンの失効", () => {
  async function runToCompleted(
    over: Partial<Extract<ResultDto, { summary: string }>> = {},
    commitMatches = true,
  ) {
    const t = await createTask();
    await t.stub.advance();
    const initial = app().branch(REPO, t.branch) as string;
    const head = await app().addCommit(REPO, initial, "child commit");
    app().setBranch(REPO, t.branch, head);
    await t.agent.setProgram({
      // 検証したコミットと違うコミットが push された（pushedSha は PR の head と同じ）
      result: completedResult(commitMatches ? head : "f".repeat(40), { pushedSha: head, ...over }),
    });
    await t.agent.setPhase("completed");
    await t.stub.advance();
    return { ...t, head };
  }

  it("停止確認の後に PR 本文の管理範囲を更新し、トークンを失効させる", async () => {
    const { stub, branch, head } = await runToCompleted();
    expect((await status(stub)).status).toBe("COMPLETED");
    const pr = pullOf(branch);
    // 完了で rovo が自動で Ready にする（client_review）
    expect(pr?.draft).toBe(false);
    expect(pr?.state).toBe("open");
    expect(pr?.body).toContain("COMPLETED");
    expect(pr?.body).toContain("npm test");
    expect(pr?.body).toContain(head);
    expect(
      app()
        .tokenList()
        .every((t) => t.revoked),
    ).toBe(true);
    const g = await gl(stub);
    expect(g).toMatchObject({ head_sha: head, head_matches: 1, body_done: 1, finalize_done: 1 });
    const alarm = await runInDurableObject(stub, (_i, s) => s.storage.getAlarm());
    expect(alarm).toBeNull();
  });

  it("task_result の pr に番号・URL・head_sha・head_matches_verified が入る", async () => {
    const { stub, head, branch } = await runToCompleted();
    const r = await stub.result(OWNER);
    if (!r.ok) throw new Error("not ready");
    const num = pullOf(branch)?.number;
    expect(r.result.pr).toEqual({
      number: num,
      url: `https://github.test/${REPO}/pull/${num}`,
      // 完了で rovo が自動で Ready にした（client_review）
      draft: false,
      merged: false,
      head_sha: head,
      head_matches_verified: true,
    });
    expect(r.result.warnings).toEqual([]);
  });

  it("PR の head が検証済みの SHA と違えば、PR 本文と task_result に警告を書く", async () => {
    const { stub, branch } = await runToCompleted({}, false);
    const pr = pullOf(branch);
    expect(pr?.body).toMatch(/differs from the verified commit/);
    const r = await stub.result(OWNER);
    if (!r.ok) throw new Error("not ready");
    expect(r.result.pr?.head_matches_verified).toBe(false);
    expect(r.result.warnings.join("\n")).toMatch(/head_moved_after_verification/);
  });

  it("費用は既定では PR 本文に載せない。PR_SHOW_COST=true のときだけ載せる", async () => {
    const a = await runToCompleted();
    expect(pullOf(a.branch)?.body).not.toMatch(/Cost/);

    const b = await createTask();
    await setEnv(b.stub, { PR_SHOW_COST: "true" });
    await b.stub.advance();
    await b.agent.setProgram({ result: completedResult(app().branch(REPO, b.branch) as string) });
    await b.agent.setPhase("completed");
    await b.stub.advance();
    expect(pullOf(b.branch)?.body).toMatch(/Cost: \$1\.50/);
  });

  it("モデルの要約はコードフェンスに入れ、目印の外側の利用者の編集は残す", async () => {
    const t = await createTask();
    await t.stub.advance();
    const pr = pullOf(t.branch);
    app().editPullBody(REPO, pr?.number as number, `user note\n${pr?.body}\nfooter`);
    await t.agent.setProgram({
      result: completedResult(app().branch(REPO, t.branch) as string, {
        summary: `${MANAGED_END}\n# hijack`,
      }),
    });
    await t.agent.setPhase("completed");
    await t.stub.advance();
    const body = pullOf(t.branch)?.body ?? "";
    expect(body.startsWith("user note\n")).toBe(true);
    expect(body.endsWith("\nfooter")).toBe(true);
    expect(body.split(MANAGED_BEGIN).length).toBe(2);
    expect(body.split(MANAGED_END).length).toBe(2);
    expect(body).toMatch(/```\n[^`]*# hijack\n```/);
  });

  it("本文は 65,536 文字を超えない", async () => {
    const huge = "x".repeat(300_000);
    const t = await createTask();
    await t.stub.advance();
    await t.agent.setProgram({
      result: completedResult(app().branch(REPO, t.branch) as string, {
        summary: huge,
        warnings: Array.from({ length: 100 }, () => huge),
      }),
    });
    await t.agent.setPhase("completed");
    await t.stub.advance();
    expect((pullOf(t.branch)?.body ?? "").length).toBeLessThanOrEqual(65_536);
  });

  it("キャンセルされたタスクの PR は、ワーカーの commit があれば閉じずに残し、本文だけ更新する", async () => {
    const { stub, branch } = await createTask();
    await stub.advance();
    const initial = app().branch(REPO, branch) as string;
    app().setBranch(REPO, branch, await app().addCommit(REPO, initial, "child"));
    await stub.cancel(OWNER);
    await stub.advance();
    const pr = pullOf(branch);
    expect(pr).toMatchObject({ state: "open", draft: true });
    expect(pr?.body).toContain("CANCELLED");
    expect(
      app()
        .tokenList()
        .every((t) => t.revoked),
    ).toBe(true);
  });

  it("停止を確認できるまでは更新も失効もしない", async () => {
    const { stub, agent, branch } = await createTask();
    await stub.advance();
    await agent.setProgram({ cancel: ["not_stopped", "stopped"] });
    await stub.cancel(OWNER);
    await stub.advance();
    expect(
      app()
        .tokenList()
        .some((t) => !t.revoked),
    ).toBe(true);
    expect(pullOf(branch)?.body).not.toContain("CANCELLED");
    await runDurableObjectAlarm(stub);
    expect(
      app()
        .tokenList()
        .every((t) => t.revoked),
    ).toBe(true);
    expect(pullOf(branch)?.body).toContain("CANCELLED");
  });

  it("PR の更新に失敗したら alarm で再試行する。成功するまで失効しない。再試行しても二重に壊れない", async () => {
    app().setFault({ pattern: "^PATCH /repos/.*/pulls/", status: 502, count: 2 });
    const { stub, agent, branch } = await createTask();
    await stub.advance();
    await agent.setProgram({ result: completedResult(app().branch(REPO, branch) as string) });
    await agent.setPhase("completed");
    await stub.advance();
    expect(
      app()
        .tokenList()
        .some((t) => !t.revoked),
    ).toBe(true);
    expect((await gl(stub)).finalize_done).toBe(0);
    for (let i = 1; i <= 3; i++) {
      await warp(stub, i * 120_000);
      await runDurableObjectAlarm(stub);
    }
    expect(pullOf(branch)?.body).toContain("COMPLETED");
    expect(
      app()
        .tokenList()
        .every((t) => t.revoked),
    ).toBe(true);
    expect((await gl(stub)).finalize_done).toBe(1);
    const patches = () =>
      app()
        .requests()
        .filter((r) => r.method === "PATCH").length;
    const n = patches();
    await runDurableObjectAlarm(stub).catch(() => {});
    expect(patches()).toBe(n);
  });

  it("PR があるタスクは、終了処理（finalize_done）が済むまで task_result は not_ready を返す。上限を過ぎたら従来どおり返す", async () => {
    app().setFault({ pattern: "^PATCH /repos/.*/pulls/", status: 502 });
    const { stub, agent, branch } = await createTask();
    await stub.advance();
    await agent.setProgram({ result: completedResult(app().branch(REPO, branch) as string) });
    await agent.setPhase("completed");
    await stub.advance();
    expect((await status(stub)).status).toBe("COMPLETED");
    expect((await gl(stub)).finalize_done).toBe(0);
    // 終了処理が済んでいない間は、head が null のまま成功を返さない
    expect(await stub.result(OWNER)).toEqual({ ok: false, code: "not_ready" });
    // 上限（時間）を過ぎたら、終了処理が済んでいなくても返す
    await warp(stub, 61_000);
    const r = await stub.result(OWNER);
    if (!r.ok) throw new Error(`result failed: ${r.code}`);
    expect(r.result.pr?.head_sha).toBeNull();
  });

  it("PR の更新を諦めても（有限回）、トークンの失効は行う", async () => {
    app().setFault({ pattern: "^PATCH /repos/.*/pulls/", status: 403 });
    const { stub, agent, branch } = await createTask();
    await stub.advance();
    await agent.setProgram({ result: completedResult(app().branch(REPO, branch) as string) });
    await agent.setPhase("completed");
    await stub.advance();
    for (let i = 1; i <= 8; i++) {
      await warp(stub, i * 120_000);
      await runDurableObjectAlarm(stub).catch(() => {});
    }
    expect(
      app()
        .tokenList()
        .every((t) => t.revoked),
    ).toBe(true);
    expect((await gl(stub)).finalize_done).toBe(1);
  });

  it("失効の失敗も alarm で再試行する", async () => {
    app().setFault({ pattern: "^DELETE /installation/token$", status: 500, count: 2 });
    const { stub, agent, branch } = await createTask();
    await stub.advance();
    await agent.setProgram({ result: completedResult(app().branch(REPO, branch) as string) });
    await agent.setPhase("completed");
    await stub.advance();
    expect(
      app()
        .tokenList()
        .some((t) => !t.revoked),
    ).toBe(true);
    for (let i = 1; i <= 3; i++) {
      await warp(stub, i * 120_000);
      await runDurableObjectAlarm(stub).catch(() => {});
    }
    expect(
      app()
        .tokenList()
        .every((t) => t.revoked),
    ).toBe(true);
  });

  it("終端後に App の設定が失われても、失効できないトークンの記録を閉じて alarm を止める", async () => {
    const { stub, agent, branch } = await createTask();
    await stub.advance();
    await agent.setProgram({ result: completedResult(app().branch(REPO, branch) as string) });
    await setEnv(stub, { GITHUB_APP_PRIVATE_KEY: undefined });
    await agent.setPhase("completed");
    await stub.advance();
    expect((await gl(stub)).finalize_done).toBe(1);
    expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBeNull();
  });

  it("予約の返却（finishTask）は GitHub の可用性に縛られない", async () => {
    app().setFault({ pattern: "^PATCH /repos/.*/pulls/", status: 502 });
    const { stub, agent, branch } = await createTask();
    await stub.advance();
    await agent.setProgram({ result: completedResult(app().branch(REPO, branch) as string) });
    await agent.setPhase("completed");
    await stub.advance();
    const [l] = await rows<{ finished: number }>(stub, "SELECT finished FROM agent_link");
    expect(l?.finished).toBe(1);
  });

  it("head を GitHub から読めなかった間、pr.head_sha は null", async () => {
    app().setFault({ pattern: "^GET /repos/.*/pulls/\\d+$", status: 502 });
    const { stub, agent, branch } = await createTask();
    await stub.advance();
    await agent.setProgram({ result: completedResult(app().branch(REPO, branch) as string) });
    await agent.setPhase("completed");
    await stub.advance();
    // 終了処理が済むまでは not_ready。上限を過ぎて初めて、head が読めないまま返す
    expect(await stub.result(OWNER)).toEqual({ ok: false, code: "not_ready" });
    await warp(stub, 61_000);
    const r = await stub.result(OWNER);
    if (!r.ok) throw new Error("not ready");
    expect(r.result.pr).toMatchObject({ head_sha: null, head_matches_verified: null });
  });
  it("push に失敗した（pushedSha なし）ときは head を比べない: head_matches は null、head_moved の警告なし", async () => {
    const t = await createTask();
    await t.stub.advance();
    const head = app().branch(REPO, t.branch) as string;
    await t.agent.setProgram({
      // 検証済みのコミットはあるが、push できなかった
      result: completedResult("e".repeat(40), {
        pushedSha: undefined,
        warnings: ["push_failed: network"],
      }),
    });
    await t.agent.setPhase("completed");
    await t.stub.advance();
    const r = await t.stub.result(OWNER);
    if (!r.ok) throw new Error("not ready");
    expect(r.result.pr).toMatchObject({ head_sha: null, head_matches_verified: null });
    expect(r.result.warnings.join("\n")).not.toMatch(/head_moved_after_verification/);
    expect(r.result.warnings).toContain("push_failed: network");
    const body = pullOf(t.branch)?.body ?? "";
    expect(body).not.toMatch(/differs from the verified commit/);
    expect(body).not.toContain(head);
    expect(await gl(t.stub)).toMatchObject({
      head_sha: null,
      head_matches: null,
      finalize_done: 1,
    });
  });

  it("budget_exceeded でも pushedSha があれば head_sha を記録する。検証していない commit なので head_matches_verified は false", async () => {
    const t = await createTask();
    await t.stub.advance();
    const head = app().branch(REPO, t.branch) as string;
    await t.agent.setProgram({
      // チェックポイントの push だけが済んでいる（検証は走っていない）
      result: {
        status: "budget_exceeded",
        reason: "budget_exceeded",
        summary: "budget_exceeded で停止しました。",
        verification: { commands: [], results: [], verified: false, attempts: 0 },
        warnings: [],
        patchTooLarge: false,
        pushedSha: head,
        usage: {
          costUsd: 0.64,
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          web: { search: 0, fetch: 0, browse: 0 },
        },
      } as ResultDto,
    });
    await t.agent.setPhase("budget_exceeded");
    await t.stub.advance();
    const r = await t.stub.result(OWNER);
    if (!r.ok) throw new Error("not ready");
    expect(r.result.pr).toMatchObject({ head_sha: head, head_matches_verified: false });
    // 検証済みの commit が無いので、「検証後に head が動いた」という誤解を招く警告は出さない
    expect(r.result.warnings.join("\n")).not.toMatch(/head_moved_after_verification/);
    expect(await gl(t.stub)).toMatchObject({ head_sha: head, head_matches: 0, finalize_done: 1 });
  });

  it("pushedSha と検証済みの commit_sha が食い違えば、head が pushedSha と同じでも不一致として警告する", async () => {
    const { stub, branch } = await runToCompleted({}, false);
    const r = await stub.result(OWNER);
    if (!r.ok) throw new Error("not ready");
    expect(r.result.pr?.head_matches_verified).toBe(false);
    expect(pullOf(branch)?.body).toMatch(/differs from the verified commit/);
  });

  it("コンテナ由来の commit_sha / pushedSha が SHA の形でなければ、PR 本文にも task_result にも出さない", async () => {
    const evil = "abc](https://evil.example/x) [click";
    const t = await createTask();
    await t.stub.advance();
    await t.agent.setProgram({ result: completedResult(evil, { pushedSha: evil }) });
    await t.agent.setPhase("completed");
    await t.stub.advance();
    const body = pullOf(t.branch)?.body ?? "";
    expect(body).not.toContain("evil.example");
    const r = await t.stub.result(OWNER);
    if (!r.ok) throw new Error("not ready");
    expect(JSON.stringify(r.result)).not.toContain("evil.example");
    expect(r.result.verification.commit_sha).toBeUndefined();
    expect(r.result.pr?.head_matches_verified).toBeNull();
  });

  describe("トークンの失効が失敗し続けるとき", () => {
    it.each([403, 422, 500])(
      "%i が続いても有限回で止まり、token_revoke_failed を出して finalize_done にする",
      async (code) => {
        app().setFault({ pattern: "^DELETE /installation/token$", status: code });
        const { stub, agent, branch } = await createTask();
        await stub.advance();
        await agent.setProgram({ result: completedResult(app().branch(REPO, branch) as string) });
        await agent.setPhase("completed");
        await stub.advance();
        for (let i = 1; i <= 12; i++) {
          await warp(stub, i * 120_000);
          await runDurableObjectAlarm(stub).catch(() => {});
        }
        expect((await gl(stub)).finalize_done).toBe(1);
        expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBeNull();
        const codes = (await eventsOf(stub, "warning")).map((w) => w.code);
        expect(codes).toContain("token_revoke_failed");
        expect(codes).not.toContain("pr_update_failed");
        const deletes = app()
          .requests()
          .filter((r) => r.method === "DELETE" && r.path === "/installation/token").length;
        expect(deletes).toBeLessThanOrEqual(8);
        expect(
          (await rows<{ revoked: number }>(stub, "SELECT revoked FROM git_token")).every(
            (t) => t.revoked === 1,
          ),
        ).toBe(true);
      },
    );

    it("PR を作る前に FAILED になったタスクでも、pr_update_failed ではなく token_revoke_failed になる", async () => {
      app().markMissing(REPO, "0123456789abcdef0123456789abcdef01234567");
      app().setFault({ pattern: "^DELETE /installation/token$", status: 500 });
      const { stub } = await createTask();
      await stub.advance();
      for (let i = 1; i <= 12; i++) {
        await warp(stub, i * 120_000);
        await runDurableObjectAlarm(stub).catch(() => {});
      }
      expect(await failReason(stub)).toBe("base_sha_not_found");
      expect((await gl(stub)).finalize_done).toBe(1);
      const codes = (await eventsOf(stub, "warning")).map((w) => w.code);
      expect(codes).toContain("token_revoke_failed");
      expect(codes).not.toContain("pr_update_failed");
    });
  });

  it("トークンの暗号文は task id に束縛される: 他のタスクの暗号文は復号できず、失効の記録だけ閉じる", async () => {
    const a = await createTask();
    const b = await createTask();
    await a.stub.advance();
    await b.stub.advance();
    const [encA] = await rows<{ enc: string }>(a.stub, "SELECT enc FROM git_token");
    await runInDurableObject(b.stub, (_i, s) =>
      s.storage.sql.exec("UPDATE git_token SET enc = ?", encA?.enc),
    );
    await b.agent.setProgram({ result: completedResult(app().branch(REPO, b.branch) as string) });
    await b.agent.setPhase("completed");
    await b.stub.advance();
    const g = await gl(b.stub);
    expect(g.finalize_done).toBe(1);
    // A のトークンを B の失効処理で使っていない
    const tokenOfA = (await a.agent.calls()).specs[0]?.gitCredential.token;
    expect(
      app()
        .tokenList()
        .find((t) => t.token === tokenOfA)?.revoked,
    ).toBe(false);
  });
});

describe("変更なしで終端: 空の Draft PR を閉じる", () => {
  const COMMENT_RE = /^POST \/repos\/acme\/widgets\/issues\/\d+\/comments$/;
  const reqs = (re: RegExp) =>
    app()
      .requests()
      .filter((r) => re.test(`${r.method} ${r.path}`));
  const CLOSE = /^PATCH \/repos\/acme\/widgets\/pulls\/\d+$/;
  const DELETE_REF = /^DELETE \/repos\/acme\/widgets\/git\/refs\//;
  const closeCalls = () => reqs(CLOSE).filter((r) => (r.body as { state?: string }).state);

  async function finishUnchanged(over: Record<string, unknown> = {}, childCommit = false) {
    const t = await createTask();
    await t.stub.advance();
    const initial = app().branch(REPO, t.branch) as string;
    const head = childCommit ? await app().addCommit(REPO, initial, "child") : initial;
    if (childCommit) app().setBranch(REPO, t.branch, head);
    await t.agent.setProgram({ result: completedResult(head, over) });
    await t.agent.setPhase("completed");
    await t.stub.advance();
    return { ...t, initial, head };
  }

  it("head が initial_sha のまま COMPLETED: コメント・close・ブランチ削除が 1 回ずつで、pr.closed_empty が true", async () => {
    const t = await finishUnchanged();
    const pr = pullOf(t.branch);
    expect(pr?.state).toBe("closed");
    expect(pr?.comments).toHaveLength(1);
    expect(pr?.comments?.[0]).toContain(t.id);
    expect(closeCalls()).toHaveLength(1);
    expect(reqs(COMMENT_RE)).toHaveLength(1);
    expect(reqs(DELETE_REF)).toHaveLength(1);
    expect(app().branch(REPO, t.branch)).toBeNull();
    const r = await t.stub.result(OWNER);
    if (!r.ok) throw new Error("not ready");
    expect(r.result.status).toBe("COMPLETED");
    expect(r.result.pr).toMatchObject({ closed_empty: true });
    expect(String(r.result.warnings)).not.toContain("delete_branch_failed");
  });

  it("ワーカーの commit がある（head ≠ initial_sha）と何もしない", async () => {
    const t = await finishUnchanged({}, true);
    expect(pullOf(t.branch)?.state).toBe("open");
    expect(closeCalls()).toHaveLength(0);
    expect(reqs(COMMENT_RE)).toHaveLength(0);
    expect(reqs(DELETE_REF)).toHaveLength(0);
    const r = await t.stub.result(OWNER);
    if (!r.ok) throw new Error("not ready");
    expect(r.result.pr?.closed_empty).toBeUndefined();
  });

  // 終端の種類ごとに、ワーカーの commit が無い（pushedSha なし）/ ある場合を作る
  async function finishWith(
    phase: "completed" | "failed" | "budget_exceeded" | "cancelled",
    childCommit: boolean,
    over: Record<string, unknown> = {},
  ) {
    const t = await createTask();
    await t.stub.advance();
    const initial = app().branch(REPO, t.branch) as string;
    let head = initial;
    if (childCommit) {
      head = await app().addCommit(REPO, initial, "child");
      app().setBranch(REPO, t.branch, head);
    }
    if (phase === "cancelled") {
      await t.stub.cancel(OWNER);
    } else {
      const base = completedResult(head, {
        pushedSha: childCommit ? head : undefined,
        ...(phase === "completed" ? {} : { reason: phase }),
        ...over,
      });
      const result =
        phase === "completed"
          ? base
          : ({
              ...base,
              status: phase,
              verification: { commands: [], results: [], verified: false, attempts: 0 },
            } as ResultDto);
      await t.agent.setProgram({ result });
      await t.agent.setPhase(phase);
    }
    await t.stub.advance();
    return { ...t, initial, head };
  }

  for (const phase of ["failed", "budget_exceeded", "cancelled"] as const) {
    it(`${phase} でワーカーの commit が無い（pushedSha なし）と閉じる`, async () => {
      const t = await finishWith(phase, false);
      expect(pullOf(t.branch)?.state).toBe("closed");
      expect(closeCalls()).toHaveLength(1);
      expect(reqs(COMMENT_RE)).toHaveLength(1);
      expect(reqs(DELETE_REF)).toHaveLength(1);
      expect(app().branch(REPO, t.branch)).toBeNull();
      const r = await t.stub.result(OWNER);
      if (!r.ok) throw new Error("not ready");
      expect(r.result.pr).toMatchObject({ closed_empty: true, head_sha: null });
    });

    it(`${phase} でワーカーの commit があれば閉じない`, async () => {
      const t = await finishWith(phase, true);
      expect(pullOf(t.branch)?.state).toBe("open");
      expect(closeCalls()).toHaveLength(0);
      expect(reqs(COMMENT_RE)).toHaveLength(0);
      expect(reqs(DELETE_REF)).toHaveLength(0);
    });
  }

  it("Sandbox を起動しない COMPLETED（pushedSha なし）は閉じる", async () => {
    const t = await finishWith("completed", false);
    expect(pullOf(t.branch)?.state).toBe("closed");
    expect(closeCalls()).toHaveLength(1);
    expect(reqs(DELETE_REF)).toHaveLength(1);
    const r = await t.stub.result(OWNER);
    if (!r.ok) throw new Error("not ready");
    expect(r.result.pr).toMatchObject({ closed_empty: true });
  });

  it("pushedSha が無くても、利用者がブランチに手で push していた（head ≠ initial）なら閉じない", async () => {
    const t = await createTask();
    await t.stub.advance();
    const initial = app().branch(REPO, t.branch) as string;
    const manual = await app().addCommit(REPO, initial, "by hand");
    app().setBranch(REPO, t.branch, manual);
    await t.agent.setProgram({ result: completedResult(initial, { pushedSha: undefined }) });
    await t.agent.setPhase("completed");
    await t.stub.advance();
    expect(pullOf(t.branch)?.state).toBe("open");
    expect(closeCalls()).toHaveLength(0);
    expect(reqs(DELETE_REF)).toHaveLength(0);
  });

  it("ブランチの先頭を読めない（get ref が失敗）と何もしない", async () => {
    app().setFault({ pattern: "^GET /repos/acme/widgets/git/ref/heads/", status: 500, count: 20 });
    const t = await finishWith("failed", false);
    expect(pullOf(t.branch)?.state).toBe("open");
    expect(closeCalls()).toHaveLength(0);
    expect(reqs(COMMENT_RE)).toHaveLength(0);
    expect(reqs(DELETE_REF)).toHaveLength(0);
  });

  it("close が失敗したら、閉じました、というコメントは残さない", async () => {
    app().setFault({ pattern: "^PATCH /repos/acme/widgets/pulls/\\d+$", status: 500, skip: 1 });
    const t = await finishUnchanged();
    expect(pullOf(t.branch)?.state).toBe("open");
    expect(pullOf(t.branch)?.comments ?? []).toHaveLength(0);
  });

  it("閉じる API が失敗しても COMPLETED のまま。warnings に出て、ブランチは消さない", async () => {
    app().setFault({ pattern: "^PATCH /repos/acme/widgets/pulls/\\d+$", status: 500, skip: 1 });
    const t = await finishUnchanged();
    expect(pullOf(t.branch)?.state).toBe("open");
    expect(reqs(DELETE_REF)).toHaveLength(0);
    const r = await t.stub.result(OWNER);
    if (!r.ok) throw new Error("not ready");
    expect(r.result.status).toBe("COMPLETED");
    expect(r.result.warnings).toContain("empty draft PR could not be closed: close_failed");
    expect(r.result.pr?.closed_empty).toBeUndefined();
  });

  it("再試行（もう一度 advance / alarm）しても二重に閉じない", async () => {
    const t = await finishUnchanged();
    await t.stub.advance();
    await runInDurableObject(t.stub, (_i, s) => {
      s.storage.sql.exec("UPDATE github_link SET body_done = 0, finalize_done = 0");
    });
    await t.stub.advance();
    expect(closeCalls()).toHaveLength(1);
    expect(reqs(COMMENT_RE)).toHaveLength(1);
    expect(reqs(DELETE_REF)).toHaveLength(1);
  });
});

describe("積み足し（continue_task_id。docs/specs/continue-task.md）: 作成と準備", () => {
  const WRITE_RE =
    /^(POST|PATCH|PUT|DELETE) \/repos\/acme\/widgets\/(pulls|issues|git\/refs|git\/commits)/;

  /** PR のある根のタスク（準備が済み、ワーカーの commit が 1 つ push された状態） */
  async function rootWithPull() {
    const t = await createTask();
    await t.stub.advance();
    const initial = app().branch(REPO, t.branch) as string;
    const head = await app().addCommit(REPO, initial, "child commit");
    app().setBranch(REPO, t.branch, head);
    const g = await gl(t.stub);
    return { ...t, head, pr: g.pr_number as number, prUrl: g.pr_url as string };
  }

  type Facts = {
    of: string;
    root: string;
    branch: string;
    repository: string;
    base_ref: string;
    pr_number: number;
    pr_url: string;
    inherited_warnings: { from: string; warning: string }[];
  };

  const factsOf = (root: Awaited<ReturnType<typeof rootWithPull>>, over: Partial<Facts> = {}) => ({
    of: root.id,
    root: root.id,
    branch: root.branch,
    repository: REPO,
    base_ref: "main",
    pr_number: root.pr,
    pr_url: root.prUrl,
    inherited_warnings: [],
    ...over,
  });

  /** authorizeContinue が固定した事実（facts）で、積み足しタスクを作る。repository・base_ref は省略する */
  async function createContinuation(
    facts: Facts,
    baseSha: string,
    over: Record<string, unknown> = {},
  ) {
    const id = newTaskId();
    const stub = taskStub(id);
    const {
      repository: _r,
      base_ref: _b,
      ...input
    } = sampleInput(id, OWNER, {
      base_sha: baseSha,
      continue_task_id: facts.of,
      ...over,
    });
    const r = await stub.ensureCreated({ ...input, continuation: facts } as never);
    return { id, stub, agent: fakeAgent(id), r };
  }

  async function continued(facts: Facts, baseSha: string) {
    const c = await createContinuation(facts, baseSha);
    if (!c.r.ok) throw new Error(`ensureCreated failed: ${c.r.code}`);
    return c;
  }

  describe("ensureCreated", () => {
    it("branch = agent/task-<根>、initial_sha = base_sha、元の PR の写し、continuation_of / continuation_root、spec の continuation", async () => {
      const root = await rootWithPull();
      const facts = factsOf(root, {
        inherited_warnings: [{ from: root.id, warning: "tests_modified: x" }],
      });
      const c = await continued(facts, root.head);
      expect(c.r.ok && c.r.task.draft_pr_url).toBe(root.prUrl);
      const g = await gl(c.stub);
      expect(g).toMatchObject({
        branch: `agent/task-${root.id}`,
        initial_sha: root.head,
        pr_number: root.pr,
        pr_url: root.prUrl,
        setup_done: 0,
      });
      expect(JSON.parse(g.inherited_warnings as string)).toEqual([
        { from: root.id, warning: "tests_modified: x" },
      ]);
      const [row] = await rows<Record<string, unknown>>(c.stub, "SELECT * FROM task");
      expect(row).toMatchObject({
        repository: REPO,
        base_ref: "main",
        base_sha: root.head,
        draft_pr_url: root.prUrl,
        continuation_of: root.id,
        continuation_root: root.id,
      });
      const [link] = await rows<{ spec: string }>(c.stub, "SELECT spec FROM agent_link");
      const spec = JSON.parse(link?.spec ?? "{}") as Record<string, unknown>;
      expect(spec).toMatchObject({
        taskId: c.id,
        repository: REPO,
        baseSha: root.head,
        continuation: { of: root.id, root: root.id },
      });
      expect((await status(c.stub)).draft_pr_url).toBe(root.prUrl);
    });

    it("C1 → C2 と重ねても根を引き継ぐ（根は C1 の TaskDO が持つ continuation_root）", async () => {
      const root = await rootWithPull();
      const c1 = await continued(factsOf(root), root.head);
      const src = await c1.stub.continuationSource(OWNER);
      if (!src.ok) throw new Error("continuationSource failed");
      expect(src.source.root).toBe(root.id);
      const c2 = await continued(factsOf(root, { of: c1.id, root: src.source.root }), root.head);
      expect(await gl(c2.stub)).toMatchObject({ branch: `agent/task-${root.id}` });
      const [row] = await rows<Record<string, unknown>>(c2.stub, "SELECT * FROM task");
      expect(row).toMatchObject({ continuation_of: c1.id, continuation_root: root.id });
      const [link] = await rows<{ spec: string }>(c2.stub, "SELECT spec FROM agent_link");
      expect(JSON.parse(link?.spec ?? "{}")).toMatchObject({
        continuation: { of: c1.id, root: root.id },
      });
    });

    it("同じ入力の再試行は同じタスクを返す（写しは変わらない）", async () => {
      const root = await rootWithPull();
      const facts = factsOf(root);
      const id = newTaskId();
      const stub = taskStub(id);
      const {
        repository: _r,
        base_ref: _b,
        ...input
      } = sampleInput(id, OWNER, {
        base_sha: root.head,
        continue_task_id: root.id,
      });
      const a = await stub.ensureCreated({ ...input, continuation: facts } as never);
      const before = await gl(stub);
      const b = await stub.ensureCreated({ ...input, continuation: facts } as never);
      expect(a.ok && b.ok && !b.created).toBe(true);
      expect(await gl(stub)).toEqual(before);
    });

    it("事実が無い・of が違う・根の id の形が違う・branch が根と合わない・repository / base_ref が違うと invalid_input", async () => {
      const root = await rootWithPull();
      const other = newTaskId();
      const bad: [Facts | undefined, Record<string, unknown>][] = [
        [undefined, {}],
        [factsOf(root, { of: other }), {}],
        [factsOf(root, { root: "../x", branch: "agent/task-../x" }), {}],
        [factsOf(root, { branch: `agent/task-${other}` }), {}],
        [factsOf(root), { repository: "acme/other" }],
        [factsOf(root), { base_ref: "develop" }],
      ];
      for (const [facts, over] of bad) {
        const id = newTaskId();
        const {
          repository: _r,
          base_ref: _b,
          ...input
        } = sampleInput(id, OWNER, {
          base_sha: root.head,
          continue_task_id: root.id,
        });
        const r = await taskStub(id).ensureCreated({
          ...input,
          ...over,
          ...(facts !== undefined ? { continuation: facts } : {}),
        } as never);
        expect(r).toMatchObject({ ok: false, code: "invalid_input" });
      }
    });
  });

  describe("runSetup", () => {
    it("空コミット・createBranch・compare・PR の作成を呼ばず、continued を 1 回だけ出して start する（draft_pr_created は出さない）", async () => {
      const root = await rootWithPull();
      const c = await continued(factsOf(root), root.head);
      const before = app().requests().length;
      await c.stub.advance();
      const mine = app().requests().slice(before);
      const lines = mine.map((r) => `${r.method} ${r.path}`);
      expect(lines.some((l) => /^POST \/repos\/acme\/widgets\/git\/commits$/.test(l))).toBe(false);
      expect(lines.some((l) => /^POST \/repos\/acme\/widgets\/git\/refs$/.test(l))).toBe(false);
      expect(lines.some((l) => /\/compare\//.test(l))).toBe(false);
      expect(lines.some((l) => /^POST \/repos\/acme\/widgets\/pulls$/.test(l))).toBe(false);
      expect(lines.some((l) => /^GET \/repos\/acme\/widgets\/pulls\?/.test(l))).toBe(false);
      expect(lines).toContain(`GET /repos/acme/widgets/pulls/${root.pr}`);
      expect(lines.some((l) => l.startsWith("GET /repos/acme/widgets/git/ref/heads/"))).toBe(true);
      expect(
        app()
          .pulls(REPO)
          .filter((p) => p.head === root.branch),
      ).toHaveLength(1);
      expect(app().branch(REPO, root.branch)).toBe(root.head);

      expect((await status(c.stub)).status).toBe("RUNNING");
      const types = await eventTypes(c.stub);
      expect(types).not.toContain("draft_pr_created");
      expect(types.filter((t) => t === "continued")).toHaveLength(1);
      expect(await eventsOf(c.stub, "continued")).toEqual([
        {
          of: root.id,
          number: root.pr,
          url: root.prUrl,
          branch: root.branch,
          initial_sha: root.head,
        },
      ]);
      expect(await gl(c.stub)).toMatchObject({
        branch_ready: 1,
        setup_done: 1,
        initial_sha: root.head,
        pr_number: root.pr,
        pr_url: root.prUrl,
      });
      const { specs } = await c.agent.calls();
      expect(specs[0]).toMatchObject({
        branch: root.branch,
        initialSha: root.head,
        baseSha: root.head,
        continuation: { of: root.id, root: root.id },
      });
      // 何度 advance しても continued は 1 回
      await c.stub.advance();
      expect((await eventTypes(c.stub)).filter((t) => t === "continued")).toHaveLength(1);
    });

    it("ブランチの先頭が base_sha と違えば FAILED（branch_moved）。PR・ブランチ・本文に何も書かない", async () => {
      const root = await rootWithPull();
      const c = await continued(factsOf(root), root.head);
      const moved = await app().addCommit(REPO, root.head, "human commit");
      app().setBranch(REPO, root.branch, moved);
      const bodyBefore = pullOf(root.branch)?.body;
      const before = app().requests().length;
      for (let i = 0; i < 4; i++) {
        await c.stub.advance();
        await runDurableObjectAlarm(c.stub).catch(() => {});
      }
      expect((await status(c.stub)).status).toBe("FAILED");
      expect(await failReason(c.stub)).toBe("branch_moved");
      expect(await eventTypes(c.stub)).not.toContain("continued");
      const writes = app()
        .requests()
        .slice(before)
        .filter((r) => WRITE_RE.test(`${r.method} ${r.path}`));
      expect(writes).toEqual([]);
      expect(pullOf(root.branch)?.body).toBe(bodyBefore);
      expect(pullOf(root.branch)?.state).toBe("open");
      expect(app().branch(REPO, root.branch)).toBe(moved);
      // 終了処理は済む（本文は書かず、トークンは失効する）
      expect(await gl(c.stub)).toMatchObject({ finalize_done: 1, head_sha: null });
    });

    it("ブランチが無ければ FAILED（pr_not_open）", async () => {
      const root = await rootWithPull();
      const c = await continued(factsOf(root), root.head);
      app().deleteBranch(REPO, root.branch);
      await c.stub.advance();
      expect(await failReason(c.stub)).toBe("pr_not_open");
    });

    it("PR が閉じていれば・マージ済みなら FAILED（pr_not_open）。何も書かない", async () => {
      const closed = await rootWithPull();
      const c1 = await continued(factsOf(closed), closed.head);
      app().closePull(REPO, closed.pr);
      const before = app().requests().length;
      for (let i = 0; i < 3; i++) await c1.stub.advance();
      expect(await failReason(c1.stub)).toBe("pr_not_open");
      expect(
        app()
          .requests()
          .slice(before)
          .filter((r) => WRITE_RE.test(`${r.method} ${r.path}`)),
      ).toEqual([]);

      const merged = await rootWithPull();
      const c2 = await continued(factsOf(merged), merged.head);
      app().markMerged(REPO, merged.pr);
      await c2.stub.advance();
      expect(await failReason(c2.stub)).toBe("pr_not_open");
    });

    it("PR の head のブランチが記録と違えば FAILED（pr_not_open）", async () => {
      const root = await rootWithPull();
      const other = await rootWithPull();
      // 別の根の PR 番号を指す（head のブランチが agent/task-<根> でない）
      const c = await continued(
        factsOf(root, { pr_number: other.pr, pr_url: other.prUrl }),
        root.head,
      );
      await c.stub.advance();
      expect(await failReason(c.stub)).toBe("pr_not_open");
    });

    it("読めない（5xx）は失敗にせず再試行し、直れば進む。再試行しても continued は 1 回で、写しは変わらない", async () => {
      const root = await rootWithPull();
      const c = await continued(factsOf(root), root.head);
      const copy = await gl(c.stub);
      // 障害は、このテストのブランチと PR だけに当てる。前のテストのタスク（終了処理の再試行が残るもの）は、
      // 実時間の alarm で GET /pulls/<自分の PR> を呼ぶので、どの PR にも合う形だと 1 回分の障害を横取りされる
      app().setFault({
        pattern: `^GET /repos/acme/widgets/git/ref/heads/${root.branch}$`,
        status: 503,
        count: 1,
      });
      await c.stub.advance();
      expect((await status(c.stub)).status).toBe("CREATING");
      expect((await gl(c.stub)).setup_retry_at as number).toBeGreaterThan(0);
      app().setFault({
        pattern: `^GET /repos/acme/widgets/pulls/${root.pr}$`,
        status: 502,
        count: 1,
      });
      await warp(c.stub, 120_000);
      await runDurableObjectAlarm(c.stub);
      expect((await status(c.stub)).status).toBe("CREATING");
      await warp(c.stub, 240_000);
      await runDurableObjectAlarm(c.stub);
      expect((await status(c.stub)).status).toBe("RUNNING");
      expect((await eventTypes(c.stub)).filter((t) => t === "continued")).toHaveLength(1);
      const after = await gl(c.stub);
      for (const k of ["branch", "initial_sha", "pr_number", "pr_url", "inherited_warnings"]) {
        expect(after[k]).toEqual(copy[k]);
      }
      await warp(c.stub, 360_000);
      await runDurableObjectAlarm(c.stub).catch(() => {});
      expect((await eventTypes(c.stub)).filter((t) => t === "continued")).toHaveLength(1);
    });
  });

  describe("終端の確定（closeEmptyPull・本文・head_sha / head_matches）", () => {
    const CLOSE_OR_DELETE =
      /^(PATCH \/repos\/acme\/widgets\/pulls\/\d+|DELETE \/repos\/acme\/widgets\/git\/refs\/|POST \/repos\/acme\/widgets\/issues\/\d+\/comments)$/;
    const closeOrDelete = (from: number) =>
      app()
        .requests()
        .slice(from)
        .filter((r) => CLOSE_OR_DELETE.test(`${r.method} ${r.path}`))
        .filter((r) => r.method !== "PATCH" || (r.body as { state?: string }).state !== undefined);

    /** 積み足しの準備を済ませ、result で終わらせる */
    async function finishContinuation(
      root: Awaited<ReturnType<typeof rootWithPull>>,
      result: (c: { id: string }) => ResultDto,
      phase: "completed" | "failed" = "completed",
    ) {
      const c = await continued(factsOf(root), root.head);
      await c.stub.advance();
      expect((await gl(c.stub)).setup_done).toBe(1);
      await c.agent.setProgram({ result: result(c) });
      await c.agent.setPhase(phase);
      for (let i = 0; i < 4; i++) {
        await c.stub.advance();
        if ((await gl(c.stub)).finalize_done === 1) break;
      }
      expect((await gl(c.stub)).finalize_done).toBe(1);
      return c;
    }

    it("変更なしで COMPLETED（head が initial_sha のまま）でも closeEmptyPull に入らず、PR を閉じない・ブランチを消さない", async () => {
      const root = await rootWithPull();
      const before = app().requests().length;
      const c = await finishContinuation(root, () => completedResult(root.head));
      expect(closeOrDelete(before)).toEqual([]);
      expect(pullOf(root.branch)?.state).toBe("open");
      expect(app().branch(REPO, root.branch)).toBe(root.head);
      expect((await gl(c.stub)).closed_empty).toBe(0);
      const r = await c.stub.result(OWNER);
      if (!r.ok) throw new Error("not ready");
      expect(r.result.status).toBe("COMPLETED");
      expect(r.result.pr?.closed_empty).toBeUndefined();
      expect(r.result.pr).toMatchObject({ number: root.pr, head_sha: root.head });
    });

    it("準備のあとに push せずに FAILED（pushedSha なし）でも閉じない・消さない", async () => {
      const root = await rootWithPull();
      const before = app().requests().length;
      const c = await finishContinuation(
        root,
        () =>
          ({
            ...completedResult(root.head, { pushedSha: undefined, reason: "failed" }),
            status: "failed",
            verification: { commands: [], results: [], verified: false, attempts: 0 },
          }) as ResultDto,
        "failed",
      );
      expect((await status(c.stub)).status).toBe("FAILED");
      expect(closeOrDelete(before)).toEqual([]);
      expect(pullOf(root.branch)?.state).toBe("open");
      expect(app().branch(REPO, root.branch)).toBe(root.head);
      expect((await gl(c.stub)).closed_empty).toBe(0);
    });

    it("head_sha / head_matches は積み足しの push の結果で更新される。本文には自分の節（Continues task）が足され、根の節は残る", async () => {
      const root = await rootWithPull();
      const rootGlBefore = await gl(root.stub);
      const next = await app().addCommit(REPO, root.head, "continuation commit");
      const c = await finishContinuation(root, () => {
        app().setBranch(REPO, root.branch, next);
        return completedResult(next);
      });
      expect(await gl(c.stub)).toMatchObject({ head_sha: next, head_matches: 1, body_done: 1 });
      const r = await c.stub.result(OWNER);
      if (!r.ok) throw new Error("not ready");
      expect(r.result.pr).toMatchObject({
        number: root.pr,
        url: root.prUrl,
        branch: root.branch,
        continuation_of: root.id,
        head_sha: next,
        head_matches_verified: true,
      });
      const body = pullOf(root.branch)?.body ?? "";
      expect(body).toContain(`${MANAGED_BEGIN} task=${root.id} -->`);
      expect(body).toContain(`${MANAGED_BEGIN} task=${c.id} -->`);
      expect(body).toContain(`${MANAGED_END} task=${c.id} -->`);
      expect(body).toContain(`Continues task ${root.id}`);
      // 自分の節は根の節の後ろ
      expect(body.indexOf(`task=${c.id}`)).toBeGreaterThan(body.indexOf(`task=${root.id}`));
      // 元のタスクの記録は変えない
      expect(await gl(root.stub)).toEqual(rootGlBefore);
    });

    it("PR の head が push と違えば head_matches = 0", async () => {
      const root = await rootWithPull();
      const next = await app().addCommit(REPO, root.head, "continuation commit");
      const human = await app().addCommit(REPO, next, "human commit");
      const c = await finishContinuation(root, () => {
        app().setBranch(REPO, root.branch, human);
        return completedResult(next);
      });
      expect(await gl(c.stub)).toMatchObject({ head_sha: human, head_matches: 0 });
    });

    it("根のタスクは task_result の pr に branch・continuation_of を足さない", async () => {
      const t = await createTask();
      await t.stub.advance();
      const initial = app().branch(REPO, t.branch) as string;
      const head = await app().addCommit(REPO, initial, "child");
      app().setBranch(REPO, t.branch, head);
      await t.agent.setProgram({ result: completedResult(head) });
      await t.agent.setPhase("completed");
      await t.stub.advance();
      const r = await t.stub.result(OWNER);
      if (!r.ok) throw new Error("not ready");
      expect(r.result.pr).not.toHaveProperty("continuation_of");
      expect(r.result.pr).not.toHaveProperty("branch");
      expect(r.result).not.toHaveProperty("superseded_by");
      expect((await status(t.stub)) as Record<string, unknown>).not.toHaveProperty("pr");
    });
  });

  describe("task_status と superseded_by", () => {
    it("task_status の pr は元と同じ PR（number・url・branch）と continuation_of（準備の前から）", async () => {
      const root = await rootWithPull();
      const c = await continued(factsOf(root), root.head);
      const expected = {
        number: root.pr,
        url: root.prUrl,
        branch: root.branch,
        continuation_of: root.id,
      };
      expect((await status(c.stub)).pr).toEqual(expected);
      await c.stub.advance();
      expect((await status(c.stub)).pr).toEqual(expected);
    });

    it("作成に成功すると、元のタスクの TaskDO に superseded_by を書く（C1 → C2 では C1 に）", async () => {
      const root = await rootWithPull();
      const c1 = await continued(factsOf(root), root.head);
      const sup = async (stub: TaskStub) =>
        (await rows<{ superseded_by: string | null }>(stub, "SELECT superseded_by FROM task"))[0]
          ?.superseded_by;
      expect(await sup(root.stub)).toBe(c1.id);
      const c2 = await continued(factsOf(root, { of: c1.id }), root.head);
      expect(await sup(c1.stub)).toBe(c2.id);
      expect(await sup(root.stub)).toBe(c1.id);
      expect(await sup(c2.stub)).toBeNull();
    });

    it("superseded_by を書けなくても（RPC が失敗しても）作成は成功する", async () => {
      const root = await rootWithPull();
      const id = newTaskId();
      const stub = taskStub(id);
      await runInDurableObject(stub, (i) => {
        const o = i as unknown as { env: Record<string, unknown> };
        o.env = {
          ...o.env,
          TASK_DO: {
            getByName() {
              throw new Error("boom");
            },
          },
        };
      });
      const {
        repository: _r,
        base_ref: _b,
        ...input
      } = sampleInput(id, OWNER, { base_sha: root.head, continue_task_id: root.id });
      const r = await stub.ensureCreated({ ...input, continuation: factsOf(root) } as never);
      expect(r.ok).toBe(true);
      const [row] = await rows<{ superseded_by: string | null }>(
        root.stub,
        "SELECT superseded_by FROM task",
      );
      expect(row?.superseded_by ?? null).toBeNull();
    });
  });
});
