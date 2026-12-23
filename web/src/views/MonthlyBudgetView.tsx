import { Link, useNavigate, useParams } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../lib/db";
import {
  actualAmount,
  budgetAmount,
  expectedPaceRatio,
  unclassifiedActualAmount,
} from "../lib/budgetCalculator";
import { formatRemaining, formatYen, isSameMonth, monthToParam, parseMonthParam } from "../lib/dateUtils";
import BudgetProgressBar from "../components/BudgetProgressBar";
import MonthPicker from "../components/MonthPicker";
import TransactionRow from "../components/TransactionRow";

/** 月次収支確認機能(カテゴリ別 予算・実績)(要件定義書 4.5) */
export default function MonthlyBudgetView() {
  const { month: monthParam } = useParams();
  const month = parseMonthParam(monthParam);
  const navigate = useNavigate();

  function handleMonthChange(newMonth: Date) {
    navigate(`/budget/${monthToParam(newMonth)}`, { replace: true });
  }

  const majorCategories = useLiveQuery(
    () => db.majorCategories.orderBy("displayOrder").toArray(),
    []
  );
  const subcategories = useLiveQuery(() => db.subcategories.toArray(), []);
  const budgetSettings = useLiveQuery(() => db.categoryBudgetSettings.toArray(), []);
  const transactions = useLiveQuery(() => db.transactions.toArray(), []);
  const fundingSources = useLiveQuery(() => db.fundingSources.toArray(), []);

  if (!majorCategories || !subcategories || !budgetSettings || !transactions || !fundingSources) {
    return <p className="muted">読み込み中...</p>;
  }

  const paceRatio = expectedPaceRatio(month);

  const totalBudget = majorCategories.reduce(
    (sum, major) => sum + (budgetAmount(major.id, month, budgetSettings) ?? 0),
    0
  );
  const unclassifiedActual = unclassifiedActualAmount(month, transactions);
  const totalActual =
    majorCategories.reduce(
      (sum, major) => sum + actualAmount(major.id, month, transactions, subcategories),
      0
    ) + unclassifiedActual;
  const totalOver = totalBudget > 0 && totalActual > totalBudget;

  const excludedTx = transactions
    .filter((t) => isSameMonth(new Date(t.date), month) && t.excludedFromBudget)
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  const excludedTotal = excludedTx
    .filter((t) => t.type === "expense")
    .reduce((sum, t) => sum + t.amount, 0);

  return (
    <div>
      <Link to="/" className="back-link">
        ‹ ホームへ戻る
      </Link>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h1 className="screen-title">月次予実</h1>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => navigate(`/budget/${monthParam}/graph`)}
        >
          グラフ表示
        </button>
      </div>
      <MonthPicker month={month} onChange={handleMonthChange} />
      <p className="muted">
        ▲は予算額、バー内の縦線は本日時点で消化しているべき目安(日割りペース)を示します。月末には両者は一致します。
      </p>

      <div className="section card">
        <div style={{ display: "flex", justifyContent: "space-between" }}>
          <strong>トータル</strong>
          <span className={totalOver ? "amount over-budget" : "amount"}>{formatYen(totalActual)}</span>
        </div>
        {totalBudget > 0 ? (
          <>
            <BudgetProgressBar
              actual={totalActual}
              threshold={totalBudget}
              paceValue={paceRatio !== null ? paceRatio * totalBudget : undefined}
            />
            <span className="muted">
              予算 {formatYen(totalBudget)} / {formatRemaining(totalBudget - totalActual)}
            </span>
          </>
        ) : (
          <span className="muted">予算未設定</span>
        )}
      </div>

      <div className="list">
        {majorCategories.map((major) => {
          const budget = budgetAmount(major.id, month, budgetSettings);
          const actual = actualAmount(major.id, month, transactions, subcategories);
          const over = budget !== undefined && actual > budget;

          return (
            <Link
              key={major.id}
              to={`/budget/${monthParam}/${major.id}`}
              className="list-row"
              style={{ flexDirection: "column", alignItems: "stretch" }}
            >
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>{major.name}</span>
                <span className={over ? "amount over-budget" : "amount"}>{formatYen(actual)}</span>
              </div>
              {budget !== undefined ? (
                <>
                  <BudgetProgressBar
                    actual={actual}
                    threshold={budget}
                    paceValue={paceRatio !== null ? paceRatio * budget : undefined}
                  />
                  <span className="muted">
                    予算 {formatYen(budget)} / {formatRemaining(budget - actual)}
                  </span>
                </>
              ) : (
                <span className="muted">予算未設定</span>
              )}
            </Link>
          );
        })}
        {unclassifiedActual > 0 && (
          <Link
            to={`/budget/${monthParam}/unclassified`}
            className="list-row"
            style={{ flexDirection: "column", alignItems: "stretch" }}
          >
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span>未分類</span>
              <span className="amount">{formatYen(unclassifiedActual)}</span>
            </div>
            <span className="muted">カテゴリが設定されていない支出</span>
          </Link>
        )}
      </div>

      {excludedTx.length > 0 && (
        <div className="section card">
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <strong>実績に含めない費用</strong>
            <span className="amount">{formatYen(excludedTotal)}</span>
          </div>
          <p className="muted">
            予算実績・月次サマリーの集計からは除外していますが、実際に口座から引き落とされる・
            カードに請求される金額には含まれます
          </p>
          <div className="list">
            {excludedTx.map((t) => (
              <TransactionRow key={t.id} transaction={t} fundingSources={fundingSources} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
