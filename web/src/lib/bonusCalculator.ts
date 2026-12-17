import type { BonusCategoryPlan, BonusPeriod, Subcategory, Transaction } from "../types/models";

/**
 * ボーナス払いの集計・予実ロジック。ボーナス収入(実績)を原資とし、
 * カテゴリ別使用計画がそこからどれだけ配分されているかを示す
 * 「収入 → 割り当て → 残金」の考え方で管理する。
 */

/** 指定した年における、その期間の実際の開始日・終了日(終了日は翌月1日=排他的上限)を返す */
export function bonusPeriodRange(period: BonusPeriod, year: number): { start: Date; end: Date } {
  const start = new Date(year, period.startMonth - 1, 1);
  const end = new Date(year, period.endMonth, 1);
  return { start, end };
}

/** 指定した月(1-12)が属するボーナス集計期間を返す(例: 7月なら7-12月の期間) */
export function findBonusPeriodForMonth(
  periods: BonusPeriod[],
  monthNumber: number
): BonusPeriod | undefined {
  return periods.find((p) => p.startMonth <= monthNumber && monthNumber <= p.endMonth);
}

/**
 * 指定した日付に最も近い開始日を持つボーナス期間(とその年)を求める。
 * 賞与は各期間の開始直前・直後に振り込まれることが多いため、「日付が期間の
 * 範囲に入っているか」ではなく「どの期間の開始に一番近いか」で対応する期間を
 * 決める(例: 12月に受け取った賞与は、7-12月期間の終わり際の収入ではなく、
 * 翌年の1-6月期間の開始直前の収入として扱う。これにより7-12月期間の対収入が
 * 7月分と12月分の二重計上になるのを防ぐ)
 */
export function nearestBonusPeriodOccurrence(
  date: Date,
  periods: BonusPeriod[]
): { period: BonusPeriod; year: number } | undefined {
  let best: { period: BonusPeriod; year: number; diff: number } | undefined;
  for (const period of periods) {
    for (const yearOffset of [-1, 0, 1]) {
      const year = date.getFullYear() + yearOffset;
      const candidateStart = new Date(year, period.startMonth - 1, 1);
      const diff = Math.abs(candidateStart.getTime() - date.getTime());
      if (!best || diff < best.diff) {
        best = { period, year, diff };
      }
    }
  }
  return best ? { period: best.period, year: best.year } : undefined;
}

/**
 * 指定したボーナス期間・年に対応するボーナス収入の実績額を集計する。
 * 対応する期間は、取引日に最も開始日が近い期間(nearestBonusPeriodOccurrence)
 * で判定するため、期間の範囲(start/end)ではなく期間一覧全体を受け取る。
 */
export function bonusIncomeActualAmount(
  targetPeriod: BonusPeriod,
  targetYear: number,
  periods: BonusPeriod[],
  transactions: Transaction[]
): number {
  return transactions
    .filter((t) => t.type === "income" && t.isBonusIncome)
    .filter((t) => {
      const occurrence = nearestBonusPeriodOccurrence(new Date(t.date), periods);
      return occurrence?.period.id === targetPeriod.id && occurrence.year === targetYear;
    })
    .reduce((sum, t) => sum + t.amount, 0);
}

/** 指定した期間内のボーナス払い案件(支出)の実績額を集計する */
export function bonusActualAmount(
  start: Date,
  end: Date,
  transactions: Transaction[]
): number {
  return transactions
    .filter(
      (t) =>
        t.type === "expense" &&
        t.isBonusPayment &&
        !t.excludedFromBudget &&
        new Date(t.date) >= start &&
        new Date(t.date) < end
    )
    .reduce((sum, t) => sum + t.amount, 0);
}

/**
 * ボーナスの使用用途計画(要件: 消費カテゴリと同じ項目でボーナスの使い道を
 * 計画できるように)。期間は毎年繰り返されるため年ごとに独立して管理する。
 * 大カテゴリ全体への計画(subcategoryID=null)を対象とする。
 */
export function bonusCategoryPlanAmount(
  bonusPeriodID: string,
  year: number,
  majorCategoryID: string,
  plans: BonusCategoryPlan[]
): number | undefined {
  return plans.find(
    (p) =>
      p.bonusPeriodID === bonusPeriodID &&
      p.year === year &&
      p.majorCategoryID === majorCategoryID &&
      p.subcategoryID == null
  )?.plannedAmount;
}

/** 特定の小カテゴリへの使用計画額を求める */
export function bonusSubcategoryPlanAmount(
  bonusPeriodID: string,
  year: number,
  subcategoryID: string,
  plans: BonusCategoryPlan[]
): number | undefined {
  return plans.find(
    (p) => p.bonusPeriodID === bonusPeriodID && p.year === year && p.subcategoryID === subcategoryID
  )?.plannedAmount;
}

/** 指定した期間・年の使用計画の合計額(割り当て済み額)を求める */
export function bonusCategoryPlanTotal(
  bonusPeriodID: string,
  year: number,
  plans: BonusCategoryPlan[]
): number {
  return plans
    .filter((p) => p.bonusPeriodID === bonusPeriodID && p.year === year)
    .reduce((sum, p) => sum + p.plannedAmount, 0);
}

/** 指定した期間・大カテゴリ(配下の全小カテゴリ)のボーナス払い案件(支出)の実績額を集計する */
export function bonusCategoryActualAmount(
  majorCategoryID: string,
  start: Date,
  end: Date,
  transactions: Transaction[],
  subcategories: Subcategory[]
): number {
  const subcategoryIDs = new Set(
    subcategories.filter((s) => s.majorCategoryID === majorCategoryID).map((s) => s.id)
  );
  return transactions
    .filter(
      (t) =>
        t.type === "expense" &&
        t.isBonusPayment &&
        !t.excludedFromBudget &&
        t.subcategoryID != null &&
        subcategoryIDs.has(t.subcategoryID) &&
        new Date(t.date) >= start &&
        new Date(t.date) < end
    )
    .reduce((sum, t) => sum + t.amount, 0);
}

/** 指定した期間・小カテゴリのボーナス払い案件(支出)の実績額を集計する */
export function bonusSubcategoryActualAmount(
  subcategoryID: string,
  start: Date,
  end: Date,
  transactions: Transaction[]
): number {
  return transactions
    .filter(
      (t) =>
        t.type === "expense" &&
        t.isBonusPayment &&
        !t.excludedFromBudget &&
        t.subcategoryID === subcategoryID &&
        new Date(t.date) >= start &&
        new Date(t.date) < end
    )
    .reduce((sum, t) => sum + t.amount, 0);
}

/** ある取引が、使用計画のいずれか(小カテゴリ指定または大カテゴリ全体指定)に該当するか */
export function isBonusTransactionCoveredByPlan(
  transaction: Transaction,
  plans: BonusCategoryPlan[],
  subcategories: Subcategory[]
): boolean {
  if (transaction.subcategoryID == null) return false;
  const subcategory = subcategories.find((s) => s.id === transaction.subcategoryID);
  return plans.some(
    (p) =>
      p.subcategoryID === transaction.subcategoryID ||
      (p.subcategoryID == null && subcategory != null && p.majorCategoryID === subcategory.majorCategoryID)
  );
}

/**
 * 指定した期間内のボーナス払い案件(支出)のうち、どの使用計画にも
 * 割り当てられていないもの(「その他」)を返す
 */
export function bonusUncoveredTransactions(
  start: Date,
  end: Date,
  transactions: Transaction[],
  plans: BonusCategoryPlan[],
  subcategories: Subcategory[]
): Transaction[] {
  return transactions.filter(
    (t) =>
      t.type === "expense" &&
      t.isBonusPayment &&
      !t.excludedFromBudget &&
      new Date(t.date) >= start &&
      new Date(t.date) < end &&
      !isBonusTransactionCoveredByPlan(t, plans, subcategories)
  );
}

/**
 * 計画に対する残り(トータルの計画額-実績額)だけでは、あるカテゴリの超過が
 * 別カテゴリの余りで相殺されて見えなくなってしまう。そのため、カテゴリごとに
 * 「計画額と実績額の大きい方(既に超過していれば実績、未使用ならこのまま
 * 計画通り使う想定)」を積み上げた、超過分を含めた今後の想定着地額を求める。
 * 計画の無い「その他」の実績は、既に発生済みの金額としてそのまま加算する。
 */
export function bonusExpenseForecast(
  bonusPeriodID: string,
  year: number,
  plans: BonusCategoryPlan[],
  start: Date,
  end: Date,
  transactions: Transaction[],
  subcategories: Subcategory[]
): number {
  const periodPlans = plans.filter((p) => p.bonusPeriodID === bonusPeriodID && p.year === year);
  const plannedForecast = periodPlans.reduce((sum, p) => {
    const actual = p.subcategoryID
      ? bonusSubcategoryActualAmount(p.subcategoryID, start, end, transactions)
      : bonusCategoryActualAmount(p.majorCategoryID, start, end, transactions, subcategories);
    return sum + Math.max(p.plannedAmount, actual);
  }, 0);
  const otherActual = bonusUncoveredTransactions(start, end, transactions, periodPlans, subcategories).reduce(
    (sum, t) => sum + t.amount,
    0
  );
  return plannedForecast + otherActual;
}
