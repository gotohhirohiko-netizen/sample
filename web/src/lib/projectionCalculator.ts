import type {
  FundingSource,
  InternalTransferMerchant,
  MajorCategory,
  MerchantAlias,
  RecurringOverride,
  SpecificMonthPlan,
  Subcategory,
  Transaction,
} from "../types/models";
import { merchantMatchKey, resolveMerchantAliasKey } from "./categoryResolver";
import { daysInMonth, isSameMonth, monthToParam } from "./dateUtils";
import { isInternalTransferMerchant } from "./internalTransferResolver";
import { resolveRecurringType } from "./recurringResolver";

/** 毎月定常費用の店名ごとの内訳。thisMonthActualが0の場合はまだ実績が計上されていない(先月実績を予想として採用) */
export interface RecurringMerchantProjection {
  merchant: string;
  /** 店名照合キー(エイリアス解決済み)。実績の取引と紐付ける際に使う */
  key: string;
  thisMonthActual: number;
  lastMonthActual: number;
  /** この店名の予想額(今月・先月の実績の大きい方) */
  projected: number;
  /** 今月すでに実績が計上されているか */
  posted: boolean;
  /**
   * 発生日(今月の日付、"YYYY-MM-DD")。実績計上済みならその実績の日付、
   * 未計上なら先月の発生日から推定した今月の想定日(過去の履歴が無い場合はnull)
   */
  expectedDate: string | null;
  /** expectedDateが実績由来(true)か、先月の履歴からの推定(false)かを示す */
  dateIsActual: boolean;
}

/** 該当月定常費用の店名ごとの内訳。posted=trueは実績額、falseは計画額(SpecificMonthPlan)をそのまま採用 */
export interface SpecificMerchantProjection {
  merchant: string;
  /** 店名照合キー(エイリアス解決済み)。実績の取引と紐付ける際に使う */
  key: string;
  amount: number;
  posted: boolean;
}

/** 比例費用のカテゴリ(大カテゴリ)ごとの内訳 */
export interface ProportionalCategoryBreakdown {
  majorCategoryID: string | null;
  majorCategoryName: string;
  /** そのカテゴリの日割り計算に用いた実績(前回取り込み日の前日分まで) */
  actual: number;
  /** そのカテゴリの実績を、全体と同じ日割り比率で月末まで延伸した予想額 */
  projected: number;
}

export interface MonthEndProjection {
  /** 毎月定常費用(電気代等)の予想額合計。店名ごとに今月/先月実績の大きい方を採用して合算する */
  recurringProjected: number;
  recurringBreakdown: RecurringMerchantProjection[];
  /** 該当月定常費用(美容院・お米等)の今月分合計。実績があれば実績額、無ければ計画額(SpecificMonthPlan) */
  specificProjected: number;
  specificBreakdown: SpecificMerchantProjection[];
  /** 比例費用(食費等、突発扱い)の、日割り計算に用いた実績(前回取り込み日の前日分まで) */
  proportionalActual: number;
  /** proportionalActualの内訳となる取引一覧(日付降順) */
  proportionalTransactions: Transaction[];
  /** 比例費用を月末まで延伸した予想額 */
  proportionalProjected: number;
  /** proportionalProjectedのカテゴリ(大カテゴリ)ごとの内訳。予想額の大きい順 */
  proportionalBreakdown: ProportionalCategoryBreakdown[];
  /**
   * 予算枠内費用(変動費でないカテゴリの突発扱い支出)の今月実績合計。
   * あらかじめ設定した予算枠内でやりくりする費用として、日割り延伸せず
   * 実績額をそのまま月末着地予想に計上する
   */
  fixedBudgetActual: number;
  /** fixedBudgetActualの内訳となる取引一覧(日付降順) */
  fixedBudgetTransactions: Transaction[];
  /** 定常予想 + 比例予想 + 該当月定常予想 + 予算枠内費用実績の合計予想額 */
  totalProjected: number;
}

/** 取り込んだ全取引の中から最後にインポートした日時を求める(データがなければnull) */
export function lastImportDate(transactions: Transaction[]): Date | null {
  let latest: Date | null = null;
  for (const t of transactions) {
    const imported = new Date(t.importedAt);
    if (!latest || imported.getTime() > latest.getTime()) latest = imported;
  }
  return latest;
}

/**
 * 表示・予想計算に用いる「実質的な前回取り込み日時」。新規取引が0件の
 * 取り込みは取引データに痕跡が残らないため、取引から求めた日時と、
 * 確定ボタンが押されるたびに更新される日時(lastImportConfirmedAt設定)の
 * 遅い方を採用する。
 */
export function effectiveLastImportDate(
  transactions: Transaction[],
  lastImportConfirmedAt: Date | null
): Date | null {
  const derived = lastImportDate(transactions);
  if (!derived) return lastImportConfirmedAt;
  if (!lastImportConfirmedAt) return derived;
  return lastImportConfirmedAt.getTime() > derived.getTime() ? lastImportConfirmedAt : derived;
}

/**
 * 今月の対予算・対収入の月末着地予想額を計算する(要件: 対予算・対収入のグラフに
 * 定常的な支出と比例的な支出を分けて色違いの目安線で示す)。
 *
 * ・毎月定常の支出(取引詳細画面で店名ごとに手動設定。lib/recurringResolver.ts)は
 *   日数に比例して増えるものではないため、店名ごとに先月の実績を目安とする
 *   (今月すでに先月を上回っていれば、より確からしい今月の実績を採用する。
 *   今月まだ実績が計上されていない店名は先月実績がそのまま予想額になる=未計上)
 * ・該当月定常の支出(取引詳細画面で店名ごとに設定。SpecificMonthPlanで
 *   対象月・金額を管理)は、今月すでに実績があればその実績額を、無ければ
 *   今月分の計画額をそのまま採用する(実績が発生済みの月は計画額と二重計上
 *   しないよう自動的に除外される)
 * ・実績側の店名表記が計画・毎月定常の設定時と異なり自動で一致しない場合に
 *   備え、予想内訳画面から実績の取引を直接指定して紐付けられる
 *   (MerchantAlias。一度登録すれば翌月以降も同じ表記の取引が自動的に
 *   統一先として扱われる)。該当月定常の計画には、当月限定の紐付けとして
 *   SpecificMonthPlan.transactionIDも使える(指定時は店名一致より優先)
 * ・それ以外(比例的な支出)は、カテゴリ(大カテゴリ)が変動費かどうかで
 *   扱いを分ける。変動費(isVariableExpense、未設定はtrue扱い)の
 *   カテゴリは、前回取り込み日の前日分までの実績を日割りで月末まで
 *   延伸する。「今日(または前回取り込み日)」当日はまだ取り込みが
 *   完了していない可能性があるため、実績の集計・日割り計算のいずれからも
 *   除外する(月末当日に実行しても、月末着地予想が実績と同額になって
 *   しまわないようにするため)。変動費でないカテゴリ(あらかじめ設定した
 *   予算枠内でやりくりする費用)は、日割り延伸せず今月の実績額をそのまま
 *   月末着地予想に計上する(fixedBudgetActual)
 *
 * 今月以外の月ではnullを返す(月末予想が意味を持たないため)。
 */
export function monthEndExpenseProjection(
  month: Date,
  transactions: Transaction[],
  recurringOverrides: RecurringOverride[],
  specificMonthPlans: SpecificMonthPlan[] = [],
  lastImportConfirmedAt: Date | null = null,
  merchantAliases: MerchantAlias[] = [],
  majorCategories: MajorCategory[] = [],
  subcategories: Subcategory[] = []
): MonthEndProjection | null {
  const today = new Date();
  if (!isSameMonth(month, today)) return null;

  const lastMonth = new Date(month.getFullYear(), month.getMonth() - 1, 1);

  function keyOf(t: Transaction): string {
    return resolveMerchantAliasKey(merchantMatchKey(t.merchant), merchantAliases);
  }

  function majorCategoryOf(t: Transaction): MajorCategory | undefined {
    if (t.subcategoryID == null) return undefined;
    const sub = subcategories.find((s) => s.id === t.subcategoryID);
    if (!sub) return undefined;
    return majorCategories.find((m) => m.id === sub.majorCategoryID);
  }

  function isVariableExpenseTransaction(t: Transaction): boolean {
    if (t.subcategoryID == null) return true;
    const sub = subcategories.find((s) => s.id === t.subcategoryID);
    if (!sub) return true;
    const major = majorCategories.find((m) => m.id === sub.majorCategoryID);
    return major?.isVariableExpense ?? true;
  }

  function isRelevantExpense(t: Transaction, target: Date): boolean {
    return (
      t.type === "expense" &&
      !t.excludedFromBudget &&
      !t.isBonusPayment &&
      isSameMonth(new Date(t.date), target)
    );
  }

  function typeOf(t: Transaction) {
    return resolveRecurringType(t.merchant, recurringOverrides, merchantAliases);
  }

  function displayNameForKey(key: string): string {
    const match = transactions
      .filter((t) => keyOf(t) === key)
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    return match?.merchant ?? key;
  }

  const monthlyThisMonth = transactions.filter(
    (t) => isRelevantExpense(t, month) && typeOf(t) === "monthly"
  );
  const monthlyLastMonth = transactions.filter(
    (t) => isRelevantExpense(t, lastMonth) && typeOf(t) === "monthly"
  );
  const monthlyKeys = new Set([
    ...monthlyThisMonth.map((t) => keyOf(t)),
    ...monthlyLastMonth.map((t) => keyOf(t)),
  ]);

  const totalDaysInMonth = daysInMonth(month);

  const recurringBreakdown: RecurringMerchantProjection[] = Array.from(monthlyKeys)
    .map((key) => {
      const thisMonthTx = monthlyThisMonth.filter((t) => keyOf(t) === key);
      const lastMonthTx = monthlyLastMonth.filter((t) => keyOf(t) === key);
      const thisMonthActual = thisMonthTx.reduce((sum, t) => sum + t.amount, 0);
      const lastMonthActual = lastMonthTx.reduce((sum, t) => sum + t.amount, 0);
      const posted = thisMonthActual > 0;

      let expectedDate: string | null = null;
      let dateIsActual = false;
      if (posted) {
        // 通常は月1回のみのはずだが、複数計上されていた場合は最新日を採用する
        const latest = [...thisMonthTx].sort((a, b) => b.date.localeCompare(a.date))[0];
        expectedDate = latest.date.slice(0, 10);
        dateIsActual = true;
      } else if (lastMonthTx.length > 0) {
        // 過去の履歴(先月の発生日)から、今月の想定発生日を推定する
        const latestLastMonth = [...lastMonthTx].sort((a, b) => b.date.localeCompare(a.date))[0];
        const day = Math.min(new Date(latestLastMonth.date).getDate(), totalDaysInMonth);
        expectedDate = `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
        dateIsActual = false;
      }

      return {
        merchant: displayNameForKey(key),
        key,
        thisMonthActual,
        lastMonthActual,
        projected: Math.max(thisMonthActual, lastMonthActual),
        posted,
        expectedDate,
        dateIsActual,
      };
    })
    .sort((a, b) => {
      if (a.expectedDate && b.expectedDate) return a.expectedDate.localeCompare(b.expectedDate);
      if (a.expectedDate) return -1;
      if (b.expectedDate) return 1;
      return b.projected - a.projected;
    });

  const recurringProjected = recurringBreakdown.reduce((sum, r) => sum + r.projected, 0);

  const totalDays = totalDaysInMonth;
  const importDate = effectiveLastImportDate(transactions, lastImportConfirmedAt);
  const referenceDate =
    importDate && isSameMonth(importDate, month) && importDate.getTime() <= today.getTime()
      ? importDate
      : today;
  const referenceDay = Math.min(referenceDate.getDate(), totalDays);
  // 参照日(前回取り込み日、無ければ今日)の当日分は取り込みが完了していない
  // 可能性があるため、実績・日割り計算のいずれからも除外し、前日分までを使う
  const daysElapsed = Math.max(1, referenceDay - 1);

  const monthParam = monthToParam(month);
  const specificPlansThisMonth = specificMonthPlans.filter((p) => p.month === monthParam);
  // 計画に手動で紐付けられた実績取引(当月限定のレガシーな紐付け)は、
  // 比例費用・店名一致による自動集計のどちらにも二重計上させないよう、
  // その取引IDをここで把握しておく
  const linkedTransactionIDs = new Set(
    specificPlansThisMonth.map((p) => p.transactionID).filter((id): id is string => !!id)
  );

  const spontaneousThisMonth = transactions.filter(
    (t) =>
      isRelevantExpense(t, month) && typeOf(t) === "spontaneous" && !linkedTransactionIDs.has(t.id)
  );

  const proportionalTransactions = spontaneousThisMonth
    .filter((t) => isVariableExpenseTransaction(t) && new Date(t.date).getDate() <= daysElapsed)
    .sort((a, b) => b.date.localeCompare(a.date));
  const proportionalActual = proportionalTransactions.reduce((sum, t) => sum + t.amount, 0);
  const proportionalProjected = (proportionalActual / daysElapsed) * totalDays;

  const proportionalActualByMajorCategory = new Map<string, number>();
  for (const t of proportionalTransactions) {
    const major = majorCategoryOf(t);
    const id = major?.id ?? "";
    proportionalActualByMajorCategory.set(
      id,
      (proportionalActualByMajorCategory.get(id) ?? 0) + t.amount
    );
  }
  const proportionalBreakdown: ProportionalCategoryBreakdown[] = Array.from(
    proportionalActualByMajorCategory.entries()
  )
    .map(([id, actual]) => ({
      majorCategoryID: id === "" ? null : id,
      majorCategoryName: id === "" ? "未分類" : (majorCategories.find((m) => m.id === id)?.name ?? id),
      actual,
      projected: (actual / daysElapsed) * totalDays,
    }))
    .sort((a, b) => b.projected - a.projected);

  const fixedBudgetTransactions = spontaneousThisMonth
    .filter((t) => !isVariableExpenseTransaction(t))
    .sort((a, b) => b.date.localeCompare(a.date));
  const fixedBudgetActual = fixedBudgetTransactions.reduce((sum, t) => sum + t.amount, 0);

  const specificActualThisMonth = transactions.filter(
    (t) => isRelevantExpense(t, month) && typeOf(t) === "specific" && !linkedTransactionIDs.has(t.id)
  );
  const specificActualByKey = new Map<string, number>();
  for (const t of specificActualThisMonth) {
    const key = keyOf(t);
    specificActualByKey.set(key, (specificActualByKey.get(key) ?? 0) + t.amount);
  }

  // 計画ごとに、当月限定の紐付け(あれば優先)→店名一致(エイリアス込み)の
  // 自動判定、の順で解決する
  const linkedBreakdown: SpecificMerchantProjection[] = [];
  const unlinkedPlans: SpecificMonthPlan[] = [];
  for (const p of specificPlansThisMonth) {
    const linkedTx = p.transactionID
      ? transactions.find((t) => t.id === p.transactionID)
      : undefined;
    if (linkedTx) {
      linkedBreakdown.push({
        merchant: linkedTx.merchant,
        key: keyOf(linkedTx),
        amount: linkedTx.amount,
        posted: true,
      });
    } else {
      unlinkedPlans.push(p);
    }
  }
  const unlinkedPlansWithoutActual = unlinkedPlans.filter(
    (p) => !specificActualByKey.has(resolveMerchantAliasKey(p.merchantKey, merchantAliases))
  );

  const specificBreakdown: SpecificMerchantProjection[] = [
    ...linkedBreakdown,
    ...Array.from(specificActualByKey.entries()).map(([key, amount]) => ({
      merchant: displayNameForKey(key),
      key,
      amount,
      posted: true,
    })),
    ...unlinkedPlansWithoutActual.map((p) => ({
      merchant: displayNameForKey(p.merchantKey),
      key: resolveMerchantAliasKey(p.merchantKey, merchantAliases),
      amount: p.amount,
      posted: false,
    })),
  ].sort((a, b) => b.amount - a.amount);

  const specificProjected = specificBreakdown.reduce((sum, v) => sum + v.amount, 0);

  return {
    recurringProjected,
    recurringBreakdown,
    specificProjected,
    specificBreakdown,
    proportionalActual,
    proportionalTransactions,
    proportionalProjected,
    proportionalBreakdown,
    fixedBudgetActual,
    fixedBudgetTransactions,
    totalProjected: recurringProjected + proportionalProjected + specificProjected + fixedBudgetActual,
  };
}

/** 一般・ボーナスの金額の内訳(店名ごとの明細1件分) */
export interface AmountBreakdownItem {
  merchant: string;
  amount: number;
  /** 対象月自体の実績ならconfirmed、過去の実績から見積もった金額ならestimated */
  status: "confirmed" | "estimated";
}

/** 確定済み(対象月自体の実績)と見込み(実績がまだ無いための推定)の内訳 */
export interface AmountBreakdown {
  /** 対象月自体にすでに実績がある場合の金額 */
  confirmed: number;
  /** 対象月の実績がまだ無いため、過去の実績等から見積もった金額 */
  estimated: number;
  /** 店名ごとの明細(タップして内容を確認できるようにするための内訳) */
  items: AmountBreakdownItem[];
}

/** 一般(ボーナス払いでない)/ボーナス(ボーナス払い指定)の内訳 */
export interface DebitCategoryBreakdown {
  general: AmountBreakdown;
  bonus: AmountBreakdown;
}

/** 銀行口座(取り込み元)ごとの、引き落とし予想。クレジットカード経由/銀行口座直接引き落としで
 * 分け、それぞれさらに一般/ボーナスに分けて金額を保持する */
export interface BankAccountDebitProjection {
  fundingSourceID: string;
  fundingSourceName: string;
  creditCard: DebitCategoryBreakdown;
  bankDirect: DebitCategoryBreakdown;
}

/** 毎月定常費用について、金額を推定する際にさかのぼる最大月数 */
const MONTHLY_LOOKBACK_MONTHS = 3;

/** 毎月定常のボーナス払いについて、金額を推定する際にさかのぼる最大月数。
 * ボーナス払いは半年に1回程度の周期になりがちなため、毎月定常費用より長めにする */
const BONUS_LOOKBACK_MONTHS = 7;

export interface DebitProjectionResult {
  accounts: BankAccountDebitProjection[];
  /** 引き落とし口座(linkedBankAccountID)が未設定のため集計から除外したクレジットカード名 */
  unlinkedCreditCards: string[];
}

/**
 * ホーム画面で表示中の月(month)に、銀行口座(取り込み元の種別がbankAccount)
 * から引き落とされると見込まれる費用の合計を、口座ごとに計算する(要件:
 * 電気代等の銀行口座直接引き落としは当月にいきなり引き落とされるため、
 * 前月以前の履歴から当月分を見越して、引き落とし用の口座にいくら入れて
 * おくべきか把握したい)。monthが実際の現在月でまだ途中の場合、その月の
 * うちすでに実績が計上済みの分はconfirmed、まだ計上されていない分は
 * 見込みとしてestimatedに分類する。
 *
 * 一般(ボーナス払いでない)/ボーナス(ボーナス払い指定)の振り分けは
 * isBonusPaymentフラグで判定し、銀行口座直接引き落とし・クレジットカード
 * のどちらにも共通して適用する。excludedFromBudget(予算実績の集計からは
 * 除外する設定)は、実際の口座引き落とし・カード請求額には影響しないため、
 * この予想では除外せずそのまま計上する。ただし、internalTransferMerchants
 * (重複・口座間移動として設定した店名。例: クレジットカードの引き落とし、
 * メイン・サブ口座間の資金移動)は、他の取引と重複する・実質的な支出では
 * ないため、ここでも除外する。
 *
 * 銀行口座直接引き落とし(bankDirect)/クレジットカード経由(creditCard)で
 * まず分け、それぞれの内訳として一般/ボーナスに分ける。
 *
 * ・毎月定常費用(取引詳細画面で店名ごとに「毎月定常」と設定、ボーナス払い
 *   でないもの)は、month自体にすでに実績があればその金額をconfirmed
 *   として採用する。実績が無ければ、monthの前月から最大
 *   MONTHLY_LOOKBACK_MONTHSヶ月さかのぼって直近の実績をestimatedとして
 *   採用し、bankDirect.generalに合算する
 * ・該当月定常費用(SpecificMonthPlan)も同様に、month自体の実績があれば
 *   confirmed、無ければ計画金額をestimatedとして採用し、bankDirect.general
 *   に合算する
 * ・銀行口座直接引き落としのボーナス払い指定分(店名ごとに「毎月定常」と
 *   設定されているもの)は、店名ごとに個別に判定する(他の店名の実績の
 *   有無に影響されないようにするため)。month自体に実績があればconfirmed、
 *   無ければボーナス払いは半年に1回程度の周期になりがちなことを踏まえ、
 *   monthの前月から最大BONUS_LOOKBACK_MONTHSヶ月さかのぼった直近の実績を
 *   estimatedとして採用し、bankDirect.bonusに合算する。「毎月定常」でない
 *   単発のボーナス払い銀行引き落としは、month自体に実績がある場合のみ
 *   confirmedとして反映し、見込みには含めない
 * ・銀行口座直接引き落とし(一般・ボーナスとも)は、その店名の直近の取引の
 *   取り込み元がbankAccount種別の場合のみ対象とする
 * ・クレジットカードの通常利用分(一般)は、カードの利用から引き落としまで
 *   1ヶ月かかるため、前月の確定済み利用額をconfirmedとしてそのまま採用し、
 *   カードごとに設定した引き落とし口座(FundingSource.linkedBankAccountID)の
 *   creditCard.generalに合算する
 * ・クレジットカードのボーナス払い指定分も、店名ごとに個別に判定し、
 *   銀行口座直接引き落としのボーナス払いと同様のロジック(月自体の実績を
 *   優先、無ければ毎月定常のみ最大BONUS_LOOKBACK_MONTHSヶ月さかのぼる)で
 *   creditCard.bonusに合算する
 * ・引き落とし口座が未設定のカードは集計できないため、unlinkedCreditCards
 *   で未設定であることを呼び出し元に伝える
 */
export function bankDebitProjection(
  month: Date,
  transactions: Transaction[],
  recurringOverrides: RecurringOverride[],
  specificMonthPlans: SpecificMonthPlan[],
  merchantAliases: MerchantAlias[],
  fundingSources: FundingSource[],
  internalTransferMerchants: InternalTransferMerchant[] = []
): DebitProjectionResult {
  const priorMonth = new Date(month.getFullYear(), month.getMonth() - 1, 1);
  const monthParam = monthToParam(month);

  function keyOf(t: Transaction): string {
    return resolveMerchantAliasKey(merchantMatchKey(t.merchant), merchantAliases);
  }

  // excludedFromBudgetは予算実績の集計から除外する設定だが、実際に口座から
  // 引き落とされる金額には影響しないため、ここでは除外しない。一方、重複・
  // 口座間移動として設定した店名(クレジットカードの引き落とし等、他の取引と
  // 重複する取引)は、二重計上を避けるためここでも除外する
  function isRelevantExpense(t: Transaction): boolean {
    return (
      t.type === "expense" &&
      !t.isBonusPayment &&
      !isInternalTransferMerchant(t.merchant, internalTransferMerchants, merchantAliases)
    );
  }

  function isMonthlyRecurring(t: Transaction): boolean {
    return resolveRecurringType(t.merchant, recurringOverrides, merchantAliases) === "monthly";
  }

  function displayNameForKey(key: string): string {
    const match = transactions
      .filter((t) => keyOf(t) === key)
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    return match?.merchant ?? key;
  }

  /** 取引一覧を店名ごとに合算し、内訳明細として追加する */
  function addItems(breakdown: AmountBreakdown, txs: Transaction[], status: "confirmed" | "estimated") {
    const byKey = new Map<string, { merchant: string; amount: number }>();
    for (const t of txs) {
      const k = keyOf(t);
      const existing = byKey.get(k);
      if (existing) {
        existing.amount += t.amount;
      } else {
        byKey.set(k, { merchant: t.merchant, amount: t.amount });
      }
    }
    for (const { merchant, amount } of byKey.values()) {
      breakdown.items.push({ merchant, amount, status });
    }
  }

  /** その店名キーが銀行口座引き落としとみなせる場合、対応する取り込み元を返す */
  function bankFundingSourceFor(key: string): FundingSource | undefined {
    const latest = transactions
      .filter((t) => isRelevantExpense(t) && keyOf(t) === key)
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    if (!latest) return undefined;
    const source = fundingSources.find((f) => f.id === latest.sourceInstitutionID);
    return source?.kind === "bankAccount" ? source : undefined;
  }

  const buckets = new Map<string, BankAccountDebitProjection>();
  function getBucket(source: FundingSource): BankAccountDebitProjection {
    let bucket = buckets.get(source.id);
    if (!bucket) {
      bucket = {
        fundingSourceID: source.id,
        fundingSourceName: source.displayName,
        creditCard: {
          general: { confirmed: 0, estimated: 0, items: [] },
          bonus: { confirmed: 0, estimated: 0, items: [] },
        },
        bankDirect: {
          general: { confirmed: 0, estimated: 0, items: [] },
          bonus: { confirmed: 0, estimated: 0, items: [] },
        },
      };
      buckets.set(source.id, bucket);
    }
    return bucket;
  }

  const monthlyKeys = new Set(
    transactions
      .filter((t) => isRelevantExpense(t))
      .filter((t) => isMonthlyRecurring(t))
      .map((t) => keyOf(t))
  );

  for (const key of monthlyKeys) {
    const source = bankFundingSourceFor(key);
    if (!source) continue;

    const monthActual = transactions.filter(
      (t) => isRelevantExpense(t) && keyOf(t) === key && isSameMonth(new Date(t.date), month)
    );
    if (monthActual.length > 0) {
      const bucket = getBucket(source);
      bucket.bankDirect.general.confirmed += monthActual.reduce((sum, t) => sum + t.amount, 0);
      addItems(bucket.bankDirect.general, monthActual, "confirmed");
      continue;
    }

    let matched: Transaction[] = [];
    for (let back = 0; back < MONTHLY_LOOKBACK_MONTHS; back++) {
      const target = new Date(priorMonth.getFullYear(), priorMonth.getMonth() - back, 1);
      const inTarget = transactions.filter(
        (t) => isRelevantExpense(t) && keyOf(t) === key && isSameMonth(new Date(t.date), target)
      );
      if (inTarget.length > 0) {
        matched = inTarget;
        break;
      }
    }
    if (matched.length === 0) continue;
    const bucket = getBucket(source);
    bucket.bankDirect.general.estimated += matched.reduce((sum, t) => sum + t.amount, 0);
    addItems(bucket.bankDirect.general, matched, "estimated");
  }

  // ボーナス払い指定の銀行口座直接引き落とし(クレジットカード経由ではないもの)。
  // isRelevantExpenseはボーナス払いを除外しているため、ここでは別途ボーナス払いのみを対象にする
  function isRelevantBonusExpense(t: Transaction): boolean {
    return (
      t.type === "expense" &&
      t.isBonusPayment &&
      !isInternalTransferMerchant(t.merchant, internalTransferMerchants, merchantAliases)
    );
  }

  /** その店名キーのボーナス払いが銀行口座引き落としとみなせる場合、対応する取り込み元を返す */
  function bankFundingSourceForBonus(key: string): FundingSource | undefined {
    const latest = transactions
      .filter((t) => isRelevantBonusExpense(t) && keyOf(t) === key)
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    if (!latest) return undefined;
    const source = fundingSources.find((f) => f.id === latest.sourceInstitutionID);
    return source?.kind === "bankAccount" ? source : undefined;
  }

  const bonusMonthlyKeys = new Set(
    transactions
      .filter((t) => isRelevantBonusExpense(t))
      .filter((t) => isMonthlyRecurring(t))
      .map((t) => keyOf(t))
  );

  for (const key of bonusMonthlyKeys) {
    const source = bankFundingSourceForBonus(key);
    if (!source) continue;

    const monthActual = transactions.filter(
      (t) => isRelevantBonusExpense(t) && keyOf(t) === key && isSameMonth(new Date(t.date), month)
    );
    if (monthActual.length > 0) {
      const bucket = getBucket(source);
      bucket.bankDirect.bonus.confirmed += monthActual.reduce((sum, t) => sum + t.amount, 0);
      addItems(bucket.bankDirect.bonus, monthActual, "confirmed");
      continue;
    }

    let matched: Transaction[] = [];
    for (let back = 0; back < BONUS_LOOKBACK_MONTHS; back++) {
      const target = new Date(priorMonth.getFullYear(), priorMonth.getMonth() - back, 1);
      const inTarget = transactions.filter(
        (t) => isRelevantBonusExpense(t) && keyOf(t) === key && isSameMonth(new Date(t.date), target)
      );
      if (inTarget.length > 0) {
        matched = inTarget;
        break;
      }
    }
    if (matched.length === 0) continue;
    const bucket = getBucket(source);
    bucket.bankDirect.bonus.estimated += matched.reduce((sum, t) => sum + t.amount, 0);
    addItems(bucket.bankDirect.bonus, matched, "estimated");
  }

  // 毎月定常でない単発のボーナス払い銀行引き落としは、対象月自体の実績のみ反映する(見込みには含めない)
  for (const t of transactions) {
    if (!isRelevantBonusExpense(t) || isMonthlyRecurring(t) || !isSameMonth(new Date(t.date), month)) continue;
    const source = fundingSources.find((f) => f.id === t.sourceInstitutionID);
    if (source?.kind !== "bankAccount") continue;
    const bucket = getBucket(source);
    bucket.bankDirect.bonus.confirmed += t.amount;
    addItems(bucket.bankDirect.bonus, [t], "confirmed");
  }

  const specificPlansThisMonth = specificMonthPlans.filter((p) => p.month === monthParam);
  for (const plan of specificPlansThisMonth) {
    const resolvedKey = resolveMerchantAliasKey(plan.merchantKey, merchantAliases);
    const source = bankFundingSourceFor(resolvedKey);
    if (!source) continue;

    const monthActual = transactions.filter(
      (t) => isRelevantExpense(t) && keyOf(t) === resolvedKey && isSameMonth(new Date(t.date), month)
    );
    const bucket = getBucket(source);
    if (monthActual.length > 0) {
      bucket.bankDirect.general.confirmed += monthActual.reduce((sum, t) => sum + t.amount, 0);
      addItems(bucket.bankDirect.general, monthActual, "confirmed");
    } else {
      bucket.bankDirect.general.estimated += plan.amount;
      bucket.bankDirect.general.items.push({
        merchant: displayNameForKey(resolvedKey),
        amount: plan.amount,
        status: "estimated",
      });
    }
  }

  // excludedFromBudgetは予算実績の集計から除外する設定だが、カード請求額には
  // そのまま計上されるため、ここでは除外しない
  function isConfirmedCardExpense(t: Transaction): boolean {
    return (
      t.type === "expense" &&
      !isInternalTransferMerchant(t.merchant, internalTransferMerchants, merchantAliases)
    );
  }

  const unlinkedCreditCards: string[] = [];
  const creditCardSources = fundingSources.filter((f) => f.kind === "creditCard");
  for (const card of creditCardSources) {
    // 通常分: カード利用から引き落としまで1ヶ月かかるため、前月の確定済み利用額をそのまま採用する
    const regularTx = transactions.filter(
      (t) =>
        isConfirmedCardExpense(t) &&
        !t.isBonusPayment &&
        t.sourceInstitutionID === card.id &&
        isSameMonth(new Date(t.date), priorMonth)
    );
    const regularConfirmed = regularTx.reduce((sum, t) => sum + t.amount, 0);

    const cardBonusTx = transactions.filter(
      (t) => isConfirmedCardExpense(t) && t.isBonusPayment && t.sourceInstitutionID === card.id
    );

    let bonusConfirmed = 0;
    let bonusEstimated = 0;
    const bonusConfirmedTx: Transaction[] = [];
    const bonusEstimatedTx: Transaction[] = [];

    // 毎月定常と設定されているボーナス払いは、店名ごとに個別に確定/見込みを判定する
    // (他の店名の実績の有無に影響されないようにするため、まとめて判定しない)
    const bonusRecurringKeys = new Set(cardBonusTx.filter((t) => isMonthlyRecurring(t)).map((t) => keyOf(t)));
    for (const key of bonusRecurringKeys) {
      const monthActual = cardBonusTx.filter(
        (t) => keyOf(t) === key && isSameMonth(new Date(t.date), month)
      );
      if (monthActual.length > 0) {
        bonusConfirmed += monthActual.reduce((sum, t) => sum + t.amount, 0);
        bonusConfirmedTx.push(...monthActual);
        continue;
      }
      for (let back = 0; back < BONUS_LOOKBACK_MONTHS; back++) {
        const target = new Date(priorMonth.getFullYear(), priorMonth.getMonth() - back, 1);
        const inTarget = cardBonusTx.filter((t) => keyOf(t) === key && isSameMonth(new Date(t.date), target));
        if (inTarget.length > 0) {
          bonusEstimated += inTarget.reduce((sum, t) => sum + t.amount, 0);
          bonusEstimatedTx.push(...inTarget);
          break;
        }
      }
    }

    // 毎月定常でないボーナス払い(単発の大型出費等)は、見込みには含めず、
    // 対象月自体に実績が計上されている分のみ確定額として反映する
    const bonusNonRecurringTx = cardBonusTx.filter(
      (t) => !isMonthlyRecurring(t) && isSameMonth(new Date(t.date), month)
    );
    bonusConfirmed += bonusNonRecurringTx.reduce((sum, t) => sum + t.amount, 0);
    bonusConfirmedTx.push(...bonusNonRecurringTx);

    if (regularConfirmed === 0 && bonusConfirmed === 0 && bonusEstimated === 0) continue;

    const bankAccount = card.linkedBankAccountID
      ? fundingSources.find((f) => f.id === card.linkedBankAccountID && f.kind === "bankAccount")
      : undefined;
    if (!bankAccount) {
      unlinkedCreditCards.push(card.displayName);
      continue;
    }

    const bucket = getBucket(bankAccount);
    bucket.creditCard.general.confirmed += regularConfirmed;
    addItems(bucket.creditCard.general, regularTx, "confirmed");
    bucket.creditCard.bonus.confirmed += bonusConfirmed;
    addItems(bucket.creditCard.bonus, bonusConfirmedTx, "confirmed");
    bucket.creditCard.bonus.estimated += bonusEstimated;
    addItems(bucket.creditCard.bonus, bonusEstimatedTx, "estimated");
  }

  function categoryTotal(category: DebitCategoryBreakdown): number {
    return category.general.confirmed + category.general.estimated + category.bonus.confirmed + category.bonus.estimated;
  }

  const accounts = Array.from(buckets.values()).sort((a, b) => {
    const totalA = categoryTotal(a.creditCard) + categoryTotal(a.bankDirect);
    const totalB = categoryTotal(b.creditCard) + categoryTotal(b.bankDirect);
    return totalB - totalA;
  });

  return { accounts, unlinkedCreditCards };
}
