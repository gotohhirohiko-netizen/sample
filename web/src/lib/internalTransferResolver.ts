import type { InternalTransferMerchant, MerchantAlias } from "../types/models";
import { merchantMatchKey, resolveMerchantAliasKey } from "./categoryResolver";

/**
 * クレジットカードの引き落としや口座間の資金移動など、「重複・口座間移動」として
 * 設定済みの店名かどうかを判定する。ホーム画面の「実績に含めない費用」一覧や
 * 引き落とし予想の集計から除外する目的で使う。
 */
export function isInternalTransferMerchant(
  merchant: string,
  internalTransferMerchants: InternalTransferMerchant[],
  aliases: MerchantAlias[] = []
): boolean {
  const key = resolveMerchantAliasKey(merchantMatchKey(merchant), aliases);
  return internalTransferMerchants.some((m) => m.merchantKey === key);
}
