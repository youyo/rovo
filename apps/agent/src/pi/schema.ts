import { obj, type Properties, type Schema, type StaticObject } from "@earendil-works/pi-schema";

/**
 * ツールの引数のオブジェクトのスキーマ（pi-schema）。pi-durable 1.5.0 からツールのスキーマは pi-schema で書く（TypeBox の
 * Type は pi-ai 1.5.0 で消えた）。pi-schema の obj は既定で閉じる（additionalProperties: false）が、TypeBox の Type.Object は
 * 閉じなかった。モデルに見せるスキーマと引数の検査を版上げの前と同じにするため、開いたまま（open: true）にする。
 */
export function openObject<const P extends Properties>(properties: P): Schema<StaticObject<P>> {
  return obj(properties, { open: true });
}
