import { Link, useNavigate, useParams } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../lib/db";
import {
  bonusActualAmount,
  bonusCategoryActualAmount,
  bonusCategoryPlanTotal,
  bonusExpenseForecast,
  bonusPeriodRange,
  bonusSubcategoryActualAmount,
  bonusUncoveredTransactions,
} from "../lib/bonusCalculator";
import { formatRemaining, formatYen } from "../lib/dateUtils";

/** ボーナス予実画面。計画しているカテゴリごとに、計画額に対する実績額を表示する */
export default function BonusActualView() {
  const { periodId, year: yearParam } = useParams<{ periodId: string; year: string }>();
  const navigate = useNavigate();
  const year = Number(yearParam);

  const bonusPeriods = useLiveQuery(() => db.bonusPeriods.orderBy("displayOrder").toArray(), []);
  const bonusCategoryPlans = useLiveQuery(() => db.bonusCategoryPlans.toArray(), []);
  const majorCategories = useLiveQuery(
    () => db.majorCategories.orderBy("displayOrder").toArray(),
    []
  );
  const subcategories = useLiveQuery(() => db.subcategories.toArray(), []);
  const transactions = useLiveQuery(() => db.transactions.toArray(), []);

  if (!bonusPeriods || !bonusCategoryPlans || !majorCategories || !subcategories || !transactions) {
    return <p className="muted">読み込み中...</p>;
  }

  const period = bonusPeriods.find((p) => p.id === periodId);
  if (!period) {
    return (
      <div>
        <p className="muted">ボーナス計画が見つかりません。</p>
        <Link to="/" className="back-link">
          ‹ ホームへ戻る
        </Link>
      </div>
    );
  }

  // 「1-6月」「7-12月」のように、1年を複数のボーナス期間に分けて運用している
  // 場合に、矢印で年単位ではなく期間単位(半年ごと)に送れるようにする。
  // 開始月の早い順に並べ、最後の期間の次は翌年の最初の期間、最初の期間の前は
  // 前年の最後の期間に送る(期間が1つしか無ければ従来通り年の前後移動になる)。
  const sortedPeriods = [...bonusPeriods].sort((a, b) => a.startMonth - b.startMonth);
  const currentPeriodIndex = sortedPeriods.findIndex((p) => p.id === period.id);

  function goToAdjacentPeriod(direction: -1 | 1) {
    const targetIndex = currentPeriodIndex + direction;
    if (targetIndex >= 0 && targetIndex < sortedPeriods.length) {
      navigate(`/bonus-actual/${sortedPeriods[targetIndex].id}/${year}`, { replace: true });
    } else if (targetIndex < 0) {
      const last = sortedPeriods[sortedPeriods.length - 1];
      navigate(`/bonus-actual/${last.id}/${year - 1}`, { replace: true });
    } else {
      const first = sortedPeriods[0];
      navigate(`/bonus-actual/${first.id}/${year + 1}`, { replace: true });
    }
  }

  const { start, end } = bonusPeriodRange(period, year);
  const plans = bonusCategoryPlans.filter((p) => p.bonusPeriodID === period.id && p.year === year);
  const totalPlanned = bonusCategoryPlanTotal(period.id, year, bonusCategoryPlans);
  const totalActual = bonusActualAmount(start, end, transactions);
  const totalOver = totalPlanned > 0 && totalActual > totalPlanned;
  const totalRate = totalPlanned > 0 ? Math.min(totalActual / totalPlanned, 1) : 0;
  const forecastTotal = bonusExpenseForecast(
    period.id,
    year,
    bonusCategoryPlans,
    start,
    end,
    transactions,
    subcategories
  );
  const forecastOver = totalPlanned > 0 && forecastTotal > totalPlanned;

  const otherItems = bonusUncoveredTransactions(start, end, transactions, plans, subcategories);
  const otherTotal = otherItems.reduce((sum, t) => sum + t.amount, 0);

  return (
    <div>
      <Link to="/" className="back-link">
        ‹ ホームへ戻る
      </Link>
      <h1 className="screen-title">ボーナス予実</h1>

      <div className="month-picker">
        <button type="button" aria-label="前の期間" onClick={() => goToAdjacentPeriod(-1)}>
          ‹
        </button>
        <strong>
          {period.label}({year}年)
        </strong>
        <button type="button" aria-label="次の期間" onClick={() => goToAdjacentPeriod(1)}>
          ›
        </button>
      </div>

      <div className="section card">
        <div style={{ display: "flex", justifyContent: "space-between" }}>
          <strong>トータル</strong>
          <span className={totalOver ? "amount over-budget" : "amount"}>{formatYen(totalActual)}</span>
        </div>
        {totalPlanned > 0 ? (
          <>
            <div className={`progress ${totalOver ? "over" : ""}`}>
              <div className="progress-fill" style={{ width: `${totalRate * 100}%` }} />
            </div>
            <span className="muted">
              計画 {formatYen(totalPlanned)} / {formatRemaining(totalPlanned - totalActual)}
            </span>
            <div style={{ display: "flex", justifyContent: "space-between", marginTop: 4 }}>
              <span className="muted">想定着地額(超過分を含む)</span>
              <span className={forecastOver ? "amount over-budget" : "amount"}>
                {formatYen(forecastTotal)}
              </span>
            </div>
          </>
        ) : (
          <span className="muted">使用計画未設定</span>
        )}
      </div>

      <div className="list">
        {plans.map((plan) => {
          const major = majorCategories.find((m) => m.id === plan.majorCategoryID);
          const sub = plan.subcategoryID
            ? subcategories.find((s) => s.id === plan.subcategoryID)
            : undefined;
          const planLabel = sub ? `${major?.name ?? "不明"} / ${sub.name}` : major?.name ?? "不明";
          const actual = plan.subcategoryID
            ? bonusSubcategoryActualAmount(plan.subcategoryID, start, end, transactions)
            : bonusCategoryActualAmount(plan.majorCategoryID, start, end, transactions, subcategories);
          const over = actual > plan.plannedAmount;
          const rate = plan.plannedAmount > 0 ? Math.min(actual / plan.plannedAmount, 1) : 0;

          return (
            <button
              key={plan.id}
              type="button"
              className="list-row"
              style={{ flexDirection: "column", alignItems: "stretch" }}
              onClick={() => navigate(`/bonus-actual/${period.id}/${year}/${plan.id}`)}
            >
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>{planLabel}</span>
                <span className={over ? "amount over-budget" : "amount"}>{formatYen(actual)}</span>
              </div>
              <div className={`progress ${over ? "over" : ""}`}>
                <div className="progress-fill" style={{ width: `${rate * 100}%` }} />
              </div>
              <span className="muted">
                計画 {formatYen(plan.plannedAmount)} / {formatRemaining(plan.plannedAmount - actual)}
              </span>
            </button>
          );
        })}
        {otherItems.length > 0 && (
          <button
            type="button"
            className="list-row"
            style={{ flexDirection: "column", alignItems: "stretch" }}
            onClick={() => navigate(`/bonus-actual/${period.id}/${year}/other`)}
          >
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span>その他</span>
              <span className="amount">{formatYen(otherTotal)}</span>
            </div>
            <span className="muted">計画に割り当てられていないボーナス払い</span>
          </button>
        )}
      </div>
      {plans.length === 0 && otherItems.length === 0 && (
        <p className="muted">この年の使用計画はまだありません</p>
      )}
    </div>
  );
}
