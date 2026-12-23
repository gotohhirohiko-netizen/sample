import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../lib/db";
import { formatYearMonth, isSameMonth, monthToParam, parseMonthParam } from "../lib/dateUtils";

/**
 * 取引の手動追加画面。ホーム画面の「対予算・対収入」から遷移する。
 * PayPay等、明細をCSVで取り込めない支払いを直接登録する用途を想定し、
 * 必要最小限の項目のみ扱う。家計に含めない・重複口座間移動等の詳細設定は
 * 登録後に遷移する取引詳細画面で行う。
 */
export default function NewTransactionView() {
  const { month: monthParam } = useParams<{ month: string }>();
  const month = parseMonthParam(monthParam);
  const navigate = useNavigate();

  const majorCategories = useLiveQuery(
    () => db.majorCategories.orderBy("displayOrder").toArray(),
    []
  );
  const subcategories = useLiveQuery(() => db.subcategories.toArray(), []);
  const fundingSources = useLiveQuery(
    () => db.fundingSources.orderBy("displayOrder").toArray(),
    []
  );

  const defaultDate = isSameMonth(month, new Date())
    ? new Date().toISOString().slice(0, 10)
    : `${monthToParam(month)}-01`;

  const [date, setDate] = useState(defaultDate);
  const [type, setType] = useState<"expense" | "income">("expense");
  const [merchant, setMerchant] = useState("");
  const [amount, setAmount] = useState("");
  const [subcategoryID, setSubcategoryID] = useState("");
  const [sourceID, setSourceID] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [error, setError] = useState("");

  if (!majorCategories || !subcategories || !fundingSources) {
    return <p className="muted">読み込み中...</p>;
  }

  const currentSubcategory = subcategories.find((s) => s.id === subcategoryID);
  const currentMajorCategory = currentSubcategory
    ? majorCategories.find((m) => m.id === currentSubcategory.majorCategoryID)
    : undefined;
  const categoryLabel = currentSubcategory
    ? currentMajorCategory
      ? `${currentMajorCategory.name} / ${currentSubcategory.name}`
      : currentSubcategory.name
    : "未分類";

  async function handleSubmit() {
    const parsedAmount = Number(amount);
    if (merchant.trim() === "") {
      setError("店名・内容を入力してください");
      return;
    }
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      setError("金額を正しく入力してください");
      return;
    }
    if (sourceID === "") {
      setError("口座・カードを選択してください");
      return;
    }
    const id = crypto.randomUUID();
    await db.transactions.add({
      id,
      date: new Date(date).toISOString(),
      merchant: merchant.trim(),
      amount: parsedAmount,
      type,
      subcategoryID: type === "expense" && subcategoryID !== "" ? subcategoryID : null,
      sourceInstitutionID: sourceID,
      memo: null,
      importedAt: new Date().toISOString(),
      importedDate: null,
      excludedFromBudget: false,
      isBonusPayment: false,
      isBonusIncome: false,
      isSplitBill: false,
      splitOriginalAmount: null,
      splitMode: null,
      splitPeopleCount: null,
    });
    navigate(`/transactions/${id}`);
  }

  return (
    <div>
      <Link to="/" className="back-link">
        ‹ ホームへ戻る
      </Link>
      <h1 className="screen-title">取引を手動追加({formatYearMonth(month)})</h1>
      <p className="muted">
        PayPay払い等、明細を取り込めない支払いを直接登録できます。登録後は取引詳細画面で
        「家計に含めない」等の詳細設定ができます。
      </p>

      <div className="section card">
        <div className="form-row">
          <label>種別</label>
          <div className="button-row">
            <button
              type="button"
              className={type === "expense" ? "btn-primary" : "btn-secondary"}
              onClick={() => setType("expense")}
            >
              支出
            </button>
            <button
              type="button"
              className={type === "income" ? "btn-primary" : "btn-secondary"}
              onClick={() => setType("income")}
            >
              収入
            </button>
          </div>
        </div>

        <div className="form-row">
          <label>日付</label>
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>

        <div className="form-row">
          <label>店名・内容</label>
          <input
            value={merchant}
            onChange={(e) => setMerchant(e.target.value)}
            placeholder="例: PayPay(QRコード決済)"
          />
        </div>

        <div className="form-row">
          <label>金額</label>
          <input
            type="number"
            min={0}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="円"
          />
        </div>

        <div className="form-row">
          <label>口座・カード</label>
          <select value={sourceID} onChange={(e) => setSourceID(e.target.value)}>
            <option value="">選択してください</option>
            {fundingSources.map((source) => (
              <option key={source.id} value={source.id}>
                {source.displayName}
              </option>
            ))}
          </select>
        </div>

        {type === "expense" && (
          <div className="form-row">
            <label>カテゴリ</label>
            <button
              type="button"
              className="btn-secondary category-toggle"
              onClick={() => setPickerOpen((v) => !v)}
            >
              {categoryLabel} {pickerOpen ? "▴" : "▾"}
            </button>

            {pickerOpen && (
              <div className="category-picker">
                <button
                  type="button"
                  className={`list-row ${subcategoryID === "" ? "selected" : ""}`}
                  onClick={() => {
                    setSubcategoryID("");
                    setPickerOpen(false);
                  }}
                >
                  未分類
                </button>
                {majorCategories.map((major) => (
                  <div className="section" key={major.id}>
                    <div className="section-title">{major.name}</div>
                    <div className="list">
                      {subcategories
                        .filter((s) => s.majorCategoryID === major.id)
                        .map((sub) => (
                          <button
                            key={sub.id}
                            type="button"
                            className={`list-row ${sub.id === subcategoryID ? "selected" : ""}`}
                            onClick={() => {
                              setSubcategoryID(sub.id);
                              setPickerOpen(false);
                            }}
                          >
                            {sub.name}
                          </button>
                        ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {error && (
          <p className="muted" style={{ color: "var(--danger)" }}>
            {error}
          </p>
        )}

        <div className="button-row" style={{ marginTop: 8 }}>
          <button type="button" className="btn-primary" onClick={handleSubmit}>
            追加
          </button>
        </div>
      </div>
    </div>
  );
}
