import type {
  FundingSource,
  MerchantAlias,
  RecurringOverride,
  SpecificMonthPlan,
  Transaction,
} from "../types/models";
import { merchantMatchKey, resolveMerchantAliasKey } from "./categoryResolver";
import { daysInMonth, isSameMonth, monthToParam } from "./dateUtils";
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
  /** 定常予想 + 比例予想 + 該当月定常予想の合計予想額 */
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
 * ・それ以外(比例的な支出)は、前回取り込み日の前日分までの実績を日割りで
 *   月末まで延伸する。「今日(または前回取り込み日)」当日はまだ取り込みが
 *   完了していない可能性があるため、実績の集計・日割り計算のいずれからも
 *   除外する(月末当日に実行しても、月末着地予想が実績と同額になって
 *   しまわないようにするため)
 *
 * 今月以外の月ではnullを返す(月末予想が意味を持たないため)。
 */
export function monthEndExpenseProjection(
  month: Date,
  transactions: Transaction[],
  recurringOverrides: RecurringOverride[],
  specificMonthPlans: SpecificMonthPlan[] = [],
  lastImportConfirmedAt: Date | null = null,
  merchantAliases: MerchantAlias[] = []
): MonthEndProjection | null {
  const today = new Date();
  if (!isSameMonth(month, today)) return null;

  const lastMonth = new Date(month.getFullYear(), month.getMonth() - 1, 1);

  function keyOf(t: Transaction): string {
    return resolveMerchantAliasKey(merchantMatchKey(t.merchant), merchantAliases);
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

  const proportionalTransactions = transactions
    .filter(
      (t) =>
        isRelevantExpense(t, month) &&
        typeOf(t) === "spontaneous" &&
        !linkedTransactionIDs.has(t.id) &&
        new Date(t.date).getDate() <= daysElapsed
    )
    .sort((a, b) => b.date.localeCompare(a.date));
  const proportionalActual = proportionalTransactions.reduce((sum, t) => sum + t.amount, 0);
  const proportionalProjected = (proportionalActual / daysElapsed) * totalDays;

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
    totalProjected: recurringProjected + proportionalProjected + specificProjected,
  };
}

/** 確定済み(対象月自体の実績)と見込み(実績がまだ無いための推定)の内訳 */
export interface NextMonthAmountBreakdown {
  /** 翌月(予想対象月)自体にすでに実績がある場合の金額 */
  confirmed: number;
  /** 翌月の実績がまだ無いため、過去の実績等から見積もった金額 */
  estimated: number;
}

/** 銀行口座(取り込み元)ごとの、翌月の引き落とし予想。一般(定常費用の銀行引き落とし+カード通常分)と
 * ボーナス(カードのボーナス払い指定分)を分けて金額のみ保持する */
export interface NextMonthBankAccountDebitProjection {
  fundingSourceID: string;
  fundingSourceName: string;
  general: NextMonthAmountBreakdown;
  bonus: NextMonthAmountBreakdown;
}

/** 毎月定常費用・ボーナス払いについて、来月分の金額を推定する際にさかのぼる最大月数 */
const MONTHLY_LOOKBACK_MONTHS = 3;

export interface NextMonthDebitProjectionResult {
  accounts: NextMonthBankAccountDebitProjection[];
  /** 引き落とし口座(linkedBankAccountID)が未設定のため集計から除外したクレジットカード名 */
  unlinkedCreditCards: string[];
}

/**
 * ホーム画面で表示中の月(month)の翌月に、銀行口座(取り込み元の種別が
 * bankAccount)から引き落とされると見込まれる費用の合計を、口座ごとに
 * 計算する(要件: 電気代等の銀行口座直接引き落としは当月にいきなり
 * 引き落とされるため、前月以前の履歴から来月分を見越して、引き落とし用の
 * 口座にいくら入れておくべきか把握したい)。monthが実際の現在月でなくても
 * (過去・未来の月を見ていても)その月の翌月を対象に計算する。
 *
 * ・毎月定常費用(取引詳細画面で店名ごとに「毎月定常」と設定)は、翌月
 *   自体にすでに実績があればその金額をconfirmedとして採用する(時間が
 *   経過して翌月の実績が計上済みの場合)。実績が無ければ、monthより前へ
 *   最大MONTHLY_LOOKBACK_MONTHSヶ月さかのぼって直近の実績をestimatedとして
 *   採用する
 * ・該当月定常費用(SpecificMonthPlan)も同様に、翌月自体の実績があれば
 *   confirmed、無ければ計画金額をestimatedとして採用する
 * ・いずれも、その店名の直近の取引の取り込み元がbankAccount種別の場合のみ
 *   対象とし、generalに合算する
 * ・クレジットカードの通常利用分は、翌月自体にすでに実績があればconfirmed、
 *   無ければmonth(表示中の月)の確定済み利用額をestimatedとして採用し、
 *   カードごとに設定した引き落とし口座(FundingSource.linkedBankAccountID)の
 *   generalに合算する
 * ・クレジットカードのボーナス払い指定分は、翌月自体にすでに実績があれば
 *   confirmed、無ければ購入月と引き落とし月がずれやすいことを踏まえ
 *   monthより前へ最大MONTHLY_LOOKBACK_MONTHSヶ月さかのぼった直近の実績を
 *   estimatedとして採用し、同じ口座のbonusに合算する
 * ・引き落とし口座が未設定のカードは集計できないため、unlinkedCreditCards
 *   で未設定であることを呼び出し元に伝える
 */
export function nextMonthBankDebitProjection(
  month: Date,
  transactions: Transaction[],
  recurringOverrides: RecurringOverride[],
  specificMonthPlans: SpecificMonthPlan[],
  merchantAliases: MerchantAlias[],
  fundingSources: FundingSource[]
): NextMonthDebitProjectionResult {
  const nextMonth = new Date(month.getFullYear(), month.getMonth() + 1, 1);
  const nextMonthParam = monthToParam(nextMonth);

  function keyOf(t: Transaction): string {
    return resolveMerchantAliasKey(merchantMatchKey(t.merchant), merchantAliases);
  }

  function isRelevantExpense(t: Transaction): boolean {
    return t.type === "expense" && !t.excludedFromBudget && !t.isBonusPayment;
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

  const buckets = new Map<string, NextMonthBankAccountDebitProjection>();
  function getBucket(source: FundingSource): NextMonthBankAccountDebitProjection {
    let bucket = buckets.get(source.id);
    if (!bucket) {
      bucket = {
        fundingSourceID: source.id,
        fundingSourceName: source.displayName,
        general: { confirmed: 0, estimated: 0 },
        bonus: { confirmed: 0, estimated: 0 },
      };
      buckets.set(source.id, bucket);
    }
    return bucket;
  }

  const monthlyKeys = new Set(
    transactions
      .filter((t) => isRelevantExpense(t))
      .filter((t) => resolveRecurringType(t.merchant, recurringOverrides, merchantAliases) === "monthly")
      .map((t) => keyOf(t))
  );

  for (const key of monthlyKeys) {
    const source = bankFundingSourceFor(key);
    if (!source) continue;

    const nextMonthActual = transactions.filter(
      (t) => isRelevantExpense(t) && keyOf(t) === key && isSameMonth(new Date(t.date), nextMonth)
    );
    if (nextMonthActual.length > 0) {
      getBucket(source).general.confirmed += nextMonthActual.reduce((sum, t) => sum + t.amount, 0);
      continue;
    }

    let matched: Transaction[] = [];
    for (let back = 0; back < MONTHLY_LOOKBACK_MONTHS; back++) {
      const target = new Date(month.getFullYear(), month.getMonth() - back, 1);
      const inTarget = transactions.filter(
        (t) => isRelevantExpense(t) && keyOf(t) === key && isSameMonth(new Date(t.date), target)
      );
      if (inTarget.length > 0) {
        matched = inTarget;
        break;
      }
    }
    if (matched.length === 0) continue;
    getBucket(source).general.estimated += matched.reduce((sum, t) => sum + t.amount, 0);
  }

  const specificPlansNextMonth = specificMonthPlans.filter((p) => p.month === nextMonthParam);
  for (const plan of specificPlansNextMonth) {
    const resolvedKey = resolveMerchantAliasKey(plan.merchantKey, merchantAliases);
    const source = bankFundingSourceFor(resolvedKey);
    if (!source) continue;

    const nextMonthActual = transactions.filter(
      (t) => isRelevantExpense(t) && keyOf(t) === resolvedKey && isSameMonth(new Date(t.date), nextMonth)
    );
    const bucket = getBucket(source);
    if (nextMonthActual.length > 0) {
      bucket.general.confirmed += nextMonthActual.reduce((sum, t) => sum + t.amount, 0);
    } else {
      bucket.general.estimated += plan.amount;
    }
  }

  function isConfirmedCardExpense(t: Transaction): boolean {
    return t.type === "expense" && !t.excludedFromBudget;
  }

  const unlinkedCreditCards: string[] = [];
  const creditCardSources = fundingSources.filter((f) => f.kind === "creditCard");
  for (const card of creditCardSources) {
    const nextMonthRegularActual = transactions.filter(
      (t) =>
        isConfirmedCardExpense(t) &&
        !t.isBonusPayment &&
        t.sourceInstitutionID === card.id &&
        isSameMonth(new Date(t.date), nextMonth)
    );
    let regularConfirmed = 0;
    let regularEstimated = 0;
    if (nextMonthRegularActual.length > 0) {
      regularConfirmed = nextMonthRegularActual.reduce((sum, t) => sum + t.amount, 0);
    } else {
      regularEstimated = transactions
        .filter(
          (t) =>
            isConfirmedCardExpense(t) &&
            !t.isBonusPayment &&
            t.sourceInstitutionID === card.id &&
            isSameMonth(new Date(t.date), month)
        )
        .reduce((sum, t) => sum + t.amount, 0);
    }

    const nextMonthBonusActual = transactions.filter(
      (t) =>
        isConfirmedCardExpense(t) &&
        t.isBonusPayment &&
        t.sourceInstitutionID === card.id &&
        isSameMonth(new Date(t.date), nextMonth)
    );
    let bonusConfirmed = 0;
    let bonusEstimated = 0;
    if (nextMonthBonusActual.length > 0) {
      bonusConfirmed = nextMonthBonusActual.reduce((sum, t) => sum + t.amount, 0);
    } else {
      for (let back = 0; back < MONTHLY_LOOKBACK_MONTHS; back++) {
        const target = new Date(month.getFullYear(), month.getMonth() - back, 1);
        const inTarget = transactions.filter(
          (t) =>
            isConfirmedCardExpense(t) &&
            t.isBonusPayment &&
            t.sourceInstitutionID === card.id &&
            isSameMonth(new Date(t.date), target)
        );
        if (inTarget.length > 0) {
          bonusEstimated = inTarget.reduce((sum, t) => sum + t.amount, 0);
          break;
        }
      }
    }

    if (regularConfirmed === 0 && regularEstimated === 0 && bonusConfirmed === 0 && bonusEstimated === 0) {
      continue;
    }

    const bankAccount = card.linkedBankAccountID
      ? fundingSources.find((f) => f.id === card.linkedBankAccountID && f.kind === "bankAccount")
      : undefined;
    if (!bankAccount) {
      unlinkedCreditCards.push(card.displayName);
      continue;
    }

    const bucket = getBucket(bankAccount);
    bucket.general.confirmed += regularConfirmed;
    bucket.general.estimated += regularEstimated;
    bucket.bonus.confirmed += bonusConfirmed;
    bucket.bonus.estimated += bonusEstimated;
  }

  const accounts = Array.from(buckets.values()).sort((a, b) => {
    const totalA = a.general.confirmed + a.general.estimated + a.bonus.confirmed + a.bonus.estimated;
    const totalB = b.general.confirmed + b.general.estimated + b.bonus.confirmed + b.bonus.estimated;
    return totalB - totalA;
  });

  return { accounts, unlinkedCreditCards };
}
