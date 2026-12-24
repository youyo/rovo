/*
 * DO の物理の alarm を、テストが走らせるまで発火させない。
 *
 * 期限を過ぎたジョブが残る DO を起動すると、agents の Lifecycle は alarm を「今 + 1ms」に張り直す。テストが alarm を遠い先に
 * 置いていても上書きされ、本物の alarm が裏で走る。driver はジョブを 1 つずつ await を挟んで処理するので、
 * runDurableObjectAlarm と重なると、次のどちらかで、裏の alarm が処理している途中のジョブの行が残って見える（負荷が高いときだけ落ちる）:
 * - 本物の alarm が発火してから予備の alarm を張るまでの間で getAlarm() が null になり、runDurableObjectAlarm が何も走らせずに
 *   false を返す
 * - runDurableObjectAlarm の alarm が、本物の alarm が実行中のジョブを飛ばして先に終わる（戻り値は true）
 *
 * そこで setAlarm の時刻だけを遠い先に置き換える。alarm が張られている事実（getAlarm() が null でないこと）と、
 * deleteAlarm・ジョブの行はそのままなので、alarm は runDurableObjectAlarm で走らせた 1 回だけになる。
 */

/** 物理の alarm を置く、テストの間には来ない先の時間 */
const FAR_MS = 3_600_000;

let release: (() => void) | undefined;

/**
 * 以後の setAlarm を、早くても FAR_MS 先に張る。prototype を差し替えるので、同じ isolate のすべての DO（再起動した後の
 * インスタンスも）に効く。afterEach で必ず releasePhysicalAlarms を呼ぶ。既に張ってある alarm の時刻は変えない。
 */
export function holdPhysicalAlarms(storage: DurableObjectStorage): void {
  if (release) return;
  const proto = Object.getPrototypeOf(storage) as DurableObjectStorage;
  const own = Object.getOwnPropertyDescriptor(proto, "setAlarm");
  const setAlarm = proto.setAlarm;
  Object.defineProperty(proto, "setAlarm", {
    configurable: true,
    writable: true,
    value(this: DurableObjectStorage, time: number | Date, options?: DurableObjectSetAlarmOptions) {
      return setAlarm.call(this, Math.max(Number(time), Date.now() + FAR_MS), options);
    },
  });
  release = () => {
    if (own) Object.defineProperty(proto, "setAlarm", own);
    else Reflect.deleteProperty(proto, "setAlarm");
  };
}

/** holdPhysicalAlarms の差し替えを戻す（差し替えていなければ何もしない） */
export function releasePhysicalAlarms(): void {
  release?.();
  release = undefined;
}
