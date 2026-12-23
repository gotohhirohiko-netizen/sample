import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../lib/db";
import { monthlySummary } from "../lib/budgetCalculator";
import {
  bankDebitProjection,
  effectiveLastImportDate,
  monthEndExpenseProjection,
  type AmountBreakdown,
  type AmountBreakdownItem,
  type DebitCategoryBreakdown,
} from "../lib/projectionCalculator";
import {
  bonusActualAmount,
  bonusCategoryPlanTotal,
  bonusIncomeActualAmount,
  bonusPeriodRange,
  findBonusPeriodForMonth,
} from "../lib/bonusCalculator";
import { formatYearMonth, formatYen, isSameMonth, monthToParam, startOfMonth } from "../lib/dateUtils";
import { isInternalTransferMerchant } from "../lib/internalTransferResolver";
import { loadLastBackupAt, loadLastImportConfirmedAt } from "../lib/keyStorage";
import { buildBudgetShareText } from "../lib/shareSummary";
import BudgetProgressBar from "../components/BudgetProgressBar";
import MonthPicker from "../components/MonthPicker";
import TransactionRow from "../components/TransactionRow";

const BACKUP_REMINDER_DAYS = 7;

/** ホーム画面: 対予算・対収入サマリー(要件定義書 4.7) */
export default function HomeView() {
  const navigate = useNavigate();
  const [month, setMonth] = useState(() => new Date());
  const [lastBackupAt, setLastBackupAt] = useState<Date | null | undefined>(undefined);
  const [importConfirmedAt, setImportConfirmedAt] = useState<Date | null>(null);
  const [shareMessage, setShareMessage] = useState<string | null>(null);
  const [expandedDebitDetail, setExpandedDebitDetail] = useState<string | null>(null);
  const [excludedListExpanded, setExcludedListExpanded] = useState(false);

  useEffect(() => {
    loadLastBackupAt().then(setLastBackupAt);
    loadLastImportConfirmedAt().then(setImportConfirmedAt);
  }, []);

  const transactions = useLiveQuery(() => db.transactions.toArray(), []);
  const budgetSettings = useLiveQuery(() => db.categoryBudgetSettings.toArray(), []);
  const majorCategories = useLiveQuery(
    () => db.majorCategories.orderBy("displayOrder").toArray(),
    []
  );
  const subcategories = useLiveQuery(() => db.subcategories.toArray(), []);
  const recurringOverrides = useLiveQuery(() => db.recurringOverrides.toArray(), []);
  const bonusPeriods = useLiveQuery(() => db.bonusPeriods.orderBy("displayOrder").toArray(), []);
  const bonusCategoryPlans = useLiveQuery(() => db.bonusCategoryPlans.toArray(), []);
  const specificMonthPlans = useLiveQuery(() => db.specificMonthPlans.toArray(), []);
  const budgetAdjustments = useLiveQuery(() => db.budgetAdjustments.toArray(), []);
  const merchantAliases = useLiveQuery(() => db.merchantAliases.toArray(), []);
  const fundingSources = useLiveQuery(() => db.fundingSources.toArray(), []);
  const internalTransferMerchants = useLiveQuery(() => db.internalTransferMerchants.toArray(), []);

  if (
    !transactions ||
    !budgetSettings ||
    !majorCategories ||
    !subcategories ||
    !recurringOverrides ||
    !bonusPeriods ||
    !bonusCategoryPlans ||
    !specificMonthPlans ||
    !budgetAdjustments ||
    !merchantAliases ||
    !fundingSources ||
    !internalTransferMerchants
  ) {
    return <p className="muted">読み込み中...</p>;
  }

  const summary = monthlySummary(month, transactions, budgetSettings, majorCategories, budgetAdjustments);
  const monthParam = monthToParam(month);
  const projection = monthEndExpenseProjection(
    month,
    transactions,
    recurringOverrides,
    specificMonthPlans,
    importConfirmedAt,
    merchantAliases,
    majorCategories,
    subcategories
  );
  const debitTargetMonth = new Date(month.getFullYear(), month.getMonth() + 1, 1);
  const debitProjection = bankDebitProjection(
    debitTargetMonth,
    transactions,
    recurringOverrides,
    specificMonthPlans,
    merchantAliases,
    fundingSources,
    internalTransferMerchants
  );
  const importDate = effectiveLastImportDate(transactions, importConfirmedAt);
  const debitMonthFullyElapsed = debitTargetMonth.getTime() < startOfMonth(new Date()).getTime();

  const excludedTx = transactions
    .filter(
      (t) =>
        isSameMonth(new Date(t.date), month) &&
        t.excludedFromBudget &&
        !isInternalTransferMerchant(t.merchant, internalTransferMerchants, merchantAliases)
    )
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  const excludedTotal = excludedTx
    .filter((t) => t.type === "expense")
    .reduce((sum, t) => sum + t.amount, 0);

  const currentBonusPeriod = findBonusPeriodForMonth(bonusPeriods, month.getMonth() + 1);
  const bonusSummary = currentBonusPeriod
    ? (() => {
        const { start, end } = bonusPeriodRange(currentBonusPeriod, month.getFullYear());
        const actual = bonusActualAmount(start, end, transactions);
        const income = bonusIncomeActualAmount(
          currentBonusPeriod,
          month.getFullYear(),
          bonusPeriods,
          transactions
        );
        const allocated = bonusCategoryPlanTotal(currentBonusPeriod.id, month.getFullYear(), bonusCategoryPlans);
        return {
          period: currentBonusPeriod,
          actual,
          income,
          allocated,
          budgetUsageRate: allocated > 0 ? actual / allocated : undefined,
          incomeUsageRate: income > 0 ? actual / income : undefined,
        };
      })()
    : null;

  const daysSinceBackup = lastBackupAt
    ? (Date.now() - lastBackupAt.getTime()) / (1000 * 60 * 60 * 24)
    : null;
  const needsBackupReminder =
    lastBackupAt !== undefined && (lastBackupAt === null || daysSinceBackup! >= BACKUP_REMINDER_DAYS);

  async function handleShare() {
    const text = buildBudgetShareText(
      month,
      summary,
      majorCategories!,
      budgetSettings!,
      transactions!,
      subcategories!,
      projection,
      recurringOverrides!,
      merchantAliases!
    );
    if (navigator.share) {
      try {
        await navigator.share({ text });
      } catch {
        // ユーザーによるキャンセル等は何もしない
      }
      return;
    }
    await navigator.clipboard.writeText(text);
    setShareMessage("クリップボードにコピーしました。メッセージアプリ等に貼り付けて送信してください");
    setTimeout(() => setShareMessage(null), 4000);
  }

  return (
    <div>
      <h1 className="screen-title">ホーム</h1>

      {needsBackupReminder && (
        <div className="section card">
          <p className="muted">
            {lastBackupAt
              ? `最終バックアップから${Math.floor(daysSinceBackup!)}日経過しています`
              : "まだバックアップを取っていません"}
          </p>
          <Link to="/settings/backup">バックアップ/復元へ</Link>
        </div>
      )}

      <MonthPicker month={month} onChange={setMonth} />

      <div className="section card">
        <div
          className="section-title"
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}
        >
          <span>対予算・対収入</span>
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {importDate && (
              <span className="muted">
                前回取り込み {importDate.getMonth() + 1}/{importDate.getDate()}
              </span>
            )}
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: "4px 10px" }}
              onClick={() => navigate(`/transactions/new/${monthParam}`)}
            >
              手動追加
            </button>
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: "4px 10px" }}
              onClick={handleShare}
            >
              共有
            </button>
          </span>
        </div>
        {shareMessage && <p className="muted">{shareMessage}</p>}
        {summary.budgetUsageRate !== undefined && (
          <p>対予算 {Math.round(summary.budgetUsageRate * 100)}%</p>
        )}
        {summary.incomeUsageRate !== undefined && (
          <p>対収入 {Math.round(summary.incomeUsageRate * 100)}%</p>
        )}
        {summary.budgetUsageRate !== undefined || summary.incomeUsageRate !== undefined ? (
          <>
            <BudgetProgressBar
              actual={summary.totalExpense}
              threshold={summary.totalBudget}
              secondaryThreshold={
                summary.totalIncome > 0 ? { value: summary.totalIncome } : undefined
              }
              markers={
                projection
                  ? [
                      {
                        key: "recurring",
                        value: projection.recurringProjected,
                        className: "progress-marker-recurring",
                      },
                      {
                        key: "total",
                        value: projection.totalProjected,
                        className: "progress-marker-proportional",
                      },
                    ]
                  : []
              }
            />
            <p className="muted threshold-legend">
              <span className="threshold-legend-budget">▲</span>予算
              {summary.totalIncome > 0 && (
                <span className="threshold-legend-income">▲収入</span>
              )}
            </p>
            <span className="muted">
              {formatYen(summary.totalExpense)}
              {summary.totalBudget > 0 && ` / 予算 ${formatYen(summary.totalBudget)}`}
              {summary.budgetAdjustmentTotal !== 0 &&
                ` (調整 ${summary.budgetAdjustmentTotal > 0 ? "+" : ""}${formatYen(summary.budgetAdjustmentTotal)})`}
              {summary.totalIncome > 0 && ` / 収入 ${formatYen(summary.totalIncome)}`}
            </span>
          </>
        ) : (
          <p className="muted">予算・収入データなし</p>
        )}
        {projection && (
          <button
            type="button"
            className="list-row"
            style={{ flexDirection: "column", alignItems: "stretch", marginTop: 8 }}
            onClick={() => navigate(`/projection/${monthParam}`)}
          >
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span>
                <span className="legend-recurring">■</span>定常費用の予想
              </span>
              <span>{formatYen(projection.recurringProjected)}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span>
                <span className="legend-proportional">■</span>月末着地予想
              </span>
              <span>{formatYen(projection.totalProjected)}</span>
            </div>
            <span className="muted" style={{ textAlign: "right" }}>
              内訳 ›
            </span>
          </button>
        )}

        <div className="list" style={{ marginTop: 8 }}>
          <button
            type="button"
            className="list-row"
            onClick={() => navigate(`/adjustments/${monthParam}`)}
          >
            <span>当月の計画・予算調整</span>
            <span className="muted">›</span>
          </button>
          <button type="button" className="list-row" onClick={() => navigate(`/daily/${monthParam}`)}>
            <span>日次収支リスト</span>
            <span className="muted">›</span>
          </button>
          <button type="button" className="list-row" onClick={() => navigate(`/budget/${monthParam}`)}>
            <span>月次予実(カテゴリ別)</span>
            <span className="muted">›</span>
          </button>
        </div>
      </div>

      {excludedTx.length > 0 && (
        <div className="section card">
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <strong>実績に含めない費用</strong>
            <button
              type="button"
              className="amount amount-button"
              onClick={() => setExcludedListExpanded((expanded) => !expanded)}
            >
              {formatYen(excludedTotal)}
            </button>
          </div>
          <p className="muted">
            予算実績・月次サマリーの集計からは除外していますが、実際に口座から引き落とされる・
            カードに請求される金額には含まれます。クレジットカードの引き落としや口座間の資金移動など、
            重複・無駄な項目は取引詳細画面から「重複・口座間移動」に設定すると、この一覧から除外できます。
            金額をタップすると内訳を確認できます
          </p>
          {excludedListExpanded && (
            <div className="list">
              {excludedTx.map((t) => (
                <TransactionRow key={t.id} transaction={t} fundingSources={fundingSources} />
              ))}
            </div>
          )}
        </div>
      )}

      {bonusSummary && (
        <div className="section card">
          <div className="section-title">
            ボーナス対予算・対収入({bonusSummary.period.label})
          </div>
          {bonusSummary.budgetUsageRate !== undefined ? (
            <>
              <p>対予算 {Math.round(bonusSummary.budgetUsageRate * 100)}%</p>
              <div className={`progress ${bonusSummary.budgetUsageRate > 1 ? "over" : ""}`}>
                <div
                  className="progress-fill"
                  style={{ width: `${Math.min(bonusSummary.budgetUsageRate * 100, 100)}%` }}
                />
              </div>
              <span className="muted">
                {formatYen(bonusSummary.actual)} / 割り当て {formatYen(bonusSummary.allocated)}
              </span>
            </>
          ) : (
            <p className="muted">使用計画未設定</p>
          )}
          {bonusSummary.incomeUsageRate !== undefined ? (
            <>
              <p>対収入 {Math.round(bonusSummary.incomeUsageRate * 100)}%</p>
              <div className={`progress ${bonusSummary.incomeUsageRate > 1 ? "over" : ""}`}>
                <div
                  className="progress-fill"
                  style={{ width: `${Math.min(bonusSummary.incomeUsageRate * 100, 100)}%` }}
                />
              </div>
              <span className="muted">
                {formatYen(bonusSummary.actual)} / 収入 {formatYen(bonusSummary.income)}
              </span>
            </>
          ) : (
            <p className="muted">ボーナス収入なし</p>
          )}
          <div className="list" style={{ marginTop: 8 }}>
            <button
              type="button"
              className="list-row"
              onClick={() => navigate(`/bonus-actual/${bonusSummary.period.id}/${month.getFullYear()}`)}
            >
              <span>ボーナス予実</span>
              <span className="muted">›</span>
            </button>
          </div>
        </div>
      )}

      {debitProjection && (
        <div className="section card">
          <div className="section-title">引き落とし予想({formatYearMonth(debitTargetMonth)})</div>
          {debitProjection.accounts.length === 0 ? (
            <p className="muted">予想できる費用がありません</p>
          ) : (
            <>
              <p className="muted">
                電気代等の毎月定常費用とクレジットカードの利用額を、引き落とし口座ごとに「クレジットカード分」「銀行引き落とし分」、さらにそれぞれ「一般」「ボーナス」に分けて見積もったものです。
                <span className="projection-debited">グレー字</span>はすでに引き落とし済みの金額、
                <span className="projection-posted">黒字</span>
                は実績はあるがまだ引き落とされていない金額(クレジットカードの請求額等)、
                <span className="projection-pending">オレンジ字</span>
                は過去の実績から見積もった金額です。金額をタップすると内訳を確認できます
              </p>
              {debitProjection.accounts.map((bucket) => {
                const creditCardConfirmed = bucket.creditCard.general.confirmed + bucket.creditCard.bonus.confirmed;
                const debited =
                  bucket.bankDirect.general.confirmed +
                  bucket.bankDirect.bonus.confirmed +
                  (debitMonthFullyElapsed ? creditCardConfirmed : 0);
                const total =
                  bucket.creditCard.general.confirmed +
                  bucket.creditCard.general.estimated +
                  bucket.creditCard.bonus.confirmed +
                  bucket.creditCard.bonus.estimated +
                  bucket.bankDirect.general.confirmed +
                  bucket.bankDirect.general.estimated +
                  bucket.bankDirect.bonus.confirmed +
                  bucket.bankDirect.bonus.estimated;
                const upcoming = total - debited;
                return (
                <div key={bucket.fundingSourceID} style={{ marginTop: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                    <strong>{bucket.fundingSourceName}</strong>
                    <span className="muted" style={{ fontSize: "0.9em" }}>
                      済み <span className="projection-debited">{formatYen(debited)}</span>
                      {" / "}
                      これから <span className="projection-posted">{formatYen(upcoming)}</span>
                    </span>
                  </div>
                  {!isCategoryEmpty(bucket.creditCard) && (
                    <>
                      <div className="muted" style={{ marginTop: 6 }}>
                        クレジットカード分
                      </div>
                      <div className="list" style={{ marginTop: 2 }}>
                        <DebitCategoryRow
                          label="一般"
                          breakdown={bucket.creditCard.general}
                          detailKey={`${bucket.fundingSourceID}:creditCard:general`}
                          expandedDetail={expandedDebitDetail}
                          onToggle={setExpandedDebitDetail}
                          alreadyDebited={debitMonthFullyElapsed}
                        />
                        <DebitCategoryRow
                          label="ボーナス"
                          breakdown={bucket.creditCard.bonus}
                          detailKey={`${bucket.fundingSourceID}:creditCard:bonus`}
                          expandedDetail={expandedDebitDetail}
                          onToggle={setExpandedDebitDetail}
                          alreadyDebited={debitMonthFullyElapsed}
                        />
                      </div>
                    </>
                  )}
                  {!isCategoryEmpty(bucket.bankDirect) && (
                    <>
                      <div className="muted" style={{ marginTop: 6 }}>
                        銀行引き落とし分
                      </div>
                      <div className="list" style={{ marginTop: 2 }}>
                        <DebitCategoryRow
                          label="一般"
                          breakdown={bucket.bankDirect.general}
                          detailKey={`${bucket.fundingSourceID}:bankDirect:general`}
                          expandedDetail={expandedDebitDetail}
                          onToggle={setExpandedDebitDetail}
                          alreadyDebited
                        />
                        <DebitCategoryRow
                          label="ボーナス"
                          breakdown={bucket.bankDirect.bonus}
                          detailKey={`${bucket.fundingSourceID}:bankDirect:bonus`}
                          expandedDetail={expandedDebitDetail}
                          onToggle={setExpandedDebitDetail}
                          alreadyDebited
                        />
                      </div>
                    </>
                  )}
                </div>
                );
              })}
            </>
          )}
          {debitProjection.unlinkedCreditCards.length > 0 && (
            <p className="muted" style={{ marginTop: 12 }}>
              {debitProjection.unlinkedCreditCards.join("、")}は引き落とし口座が未設定のため、この見積もりに含まれていません。
              <Link to="/settings/sources">取り込み元管理</Link>で引き落とし口座を設定してください。
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function isCategoryEmpty(category: DebitCategoryBreakdown): boolean {
  return (
    category.general.confirmed === 0 &&
    category.general.estimated === 0 &&
    category.bonus.confirmed === 0 &&
    category.bonus.estimated === 0
  );
}

/** 確定済み金額の表示色クラス。実際に引き落とし済みとみなせる場合はグレー、
 * 実績はあるがまだ引き落とされていない(クレジットカードの請求額等)場合は黒字 */
function confirmedClassName(alreadyDebited: boolean): string {
  return alreadyDebited ? "projection-debited" : "projection-posted";
}

function DebitAmountDisplay({
  confirmed,
  estimated,
  alreadyDebited,
}: {
  confirmed: number;
  estimated: number;
  alreadyDebited: boolean;
}) {
  if (confirmed > 0 && estimated > 0) {
    return (
      <>
        <span className={confirmedClassName(alreadyDebited)}>{formatYen(confirmed)}</span>
        {" + "}
        <span className="projection-pending">{formatYen(estimated)}</span>
      </>
    );
  }
  if (confirmed > 0) {
    return <span className={confirmedClassName(alreadyDebited)}>{formatYen(confirmed)}</span>;
  }
  if (estimated > 0) {
    return <span className="projection-pending">{formatYen(estimated)}</span>;
  }
  return <span className="muted">{formatYen(0)}</span>;
}

function DebitCategoryRow({
  label,
  breakdown,
  detailKey,
  expandedDetail,
  onToggle,
  alreadyDebited,
}: {
  label: string;
  breakdown: AmountBreakdown;
  detailKey: string;
  expandedDetail: string | null;
  onToggle: (key: string | ((current: string | null) => string | null)) => void;
  alreadyDebited: boolean;
}) {
  return (
    <>
      <div className="list-row" style={{ justifyContent: "space-between" }}>
        <span>{label}</span>
        <button
          type="button"
          className="amount amount-button"
          onClick={() => onToggle((current) => (current === detailKey ? null : detailKey))}
        >
          <DebitAmountDisplay
            confirmed={breakdown.confirmed}
            estimated={breakdown.estimated}
            alreadyDebited={alreadyDebited}
          />
        </button>
      </div>
      {expandedDetail === detailKey && (
        <DebitDetailList items={breakdown.items} alreadyDebited={alreadyDebited} />
      )}
    </>
  );
}

function DebitDetailList({ items, alreadyDebited }: { items: AmountBreakdownItem[]; alreadyDebited: boolean }) {
  if (items.length === 0) {
    return <p className="muted" style={{ marginTop: 2, marginBottom: 4 }}>内訳はありません</p>;
  }
  const sorted = [...items].sort((a, b) => b.amount - a.amount);
  return (
    <div className="list" style={{ marginTop: 2, marginBottom: 4, marginLeft: 12 }}>
      {sorted.map((item, i) => {
        const className = item.status === "estimated" ? "projection-pending" : confirmedClassName(alreadyDebited);
        return (
          <div key={i} className="list-row" style={{ justifyContent: "space-between", fontSize: "0.9em" }}>
            <span className={className}>
              {item.merchant}
              {item.status === "estimated" && <span> (見込み)</span>}
            </span>
            <span className={className}>{formatYen(item.amount)}</span>
          </div>
        );
      })}
    </div>
  );
}
