/** 割り勘の合計金額と人数から、自己負担額(1円未満四捨五入)を計算する */
export function computeSplitShare(totalAmount: number, peopleCount: number): number {
  return Math.round(totalAmount / Math.max(1, peopleCount));
}
