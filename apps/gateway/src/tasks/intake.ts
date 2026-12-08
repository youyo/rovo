/**
 * 新しいタスクの受付の凍結（var の TASK_INTAKE_FROZEN。"true" のときだけ凍結。既定 "false"）。
 *
 * 止めるのは新しいタスクを作る入口だけ: task_start（continue_task_id の積み足しを含む）と task_review。
 * 実行中のタスクへの task_answer・task_steer・task_cancel と、task_status・task_result・task_wait・consult などは止めない。
 * 依存の更新など、実行中のタスクが無い状態を作りたいときに使う（docs/deploy.md の 14）。
 */
export function isTaskIntakeFrozen(env: { TASK_INTAKE_FROZEN?: unknown }): boolean {
  const v = env.TASK_INTAKE_FROZEN;
  return typeof v === "string" && v.trim().toLowerCase() === "true";
}

/** 凍結中に新しいタスクの作成を断るときのメッセージ（エラーコードは intake_frozen）。 */
export const INTAKE_FROZEN_MESSAGE =
  "new tasks are temporarily not accepted on this deployment (maintenance: TASK_INTAKE_FROZEN). " +
  "Running tasks continue: task_answer, task_steer, task_cancel, task_status, task_result, task_wait and consult still work. " +
  "Try task_start / task_review again after the operator lifts the freeze.";
