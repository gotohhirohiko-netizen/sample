import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../lib/db";
import { loadAutoBackupOnImport, saveLastImportConfirmedAt } from "../lib/keyStorage";
import type { ExtractionResult, FileForExtraction } from "../lib/claudeExtractionService";
import { tryParseSeparateColumnBankCsv, tryParseSignedAmountBankCsv } from "../lib/bankCsvParser";
import { tryParseMarkdownTransactionTable } from "../lib/markdownTableParser";
import { tryParsePayPayCardPdf } from "../lib/paypayCardPdfParser";
import { tryParseRakutenCardPdf } from "../lib/rakutenCardPdfParser";
import { tryParseRakutenCardCsv } from "../lib/rakutenCardCsvParser";
import { tryParseSaisonCardCsv } from "../lib/saisonCardCsvParser";
import { tryParseRakutenCardEnaviMobilePaste } from "../lib/rakutenCardEnaviMobilePasteParser";
import { tryParsePayPayCardUsageCsv } from "../lib/paypayCardUsageCsvParser";
import { tryParsePayPayTransactionCsv } from "../lib/paypayTransactionCsvParser";
import {
  isLikelySameMerchant,
  isMerchantAmbiguous,
  isMerchantExclusionAmbiguous,
  merchantMatchKey,
  resolveCategory,
} from "../lib/categoryResolver";
import { formatYen, isSameDay } from "../lib/dateUtils";
import { downloadBackup, exportBackup } from "../lib/backup";
import { matchesBonusIncomeSchedule, suggestBonusIncome } from "../lib/bonusIncomeHeuristic";
import { RECURRING_OVERRIDE_TYPE_LABELS, resolveRecurringType } from "../lib/recurringResolver";
import { computeSplitShare } from "../lib/splitBillCalculator";
import type { FundingSource, RecurringOverrideType, Transaction } from "../types/models";

interface LocationState {
  sourceId: string;
  file: FileForExtraction;
}

interface PreviewItem {
  key: string;
  date: string;
  merchant: string;
  amount: number;
  type: Transaction["type"];
  subcategoryID: string | null;
  isDuplicate: boolean;
  excludedFromBudget: boolean;
  isBonusIncome: boolean;
  isBonusPayment: boolean;
  isSplitBill: boolean;
  splitOriginalAmount: number | null;
  /** 割り勘の金額入力方法。"calc"は合計金額÷人数で自己負担額を自動計算、"free"は自己負担額を直接入力 */
  splitMode: "calc" | "free";
  splitPeopleCount: number; // splitMode="calc"の場合の人数(自分を含む)。計算に使う確定値
  /** 人数入力欄の表示文字列。入力途中(空文字など)もそのまま保持できるようにするため
   * splitPeopleCountとは別に持つ(直接splitPeopleCountに丸めてしまうと、入力済みの
   * 桁を消せなくなる) */
  splitPeopleCountInput: string;
  /** 定常費用の区分(店名単位の設定。未設定はnull=比例費用) */
  recurringType: RecurringOverrideType | null;
}

/** 抽出結果プレビュー画面(要件定義書 4.2/4.9、docs/design.md 4.4/5章) */
export default function ExtractionPreviewView() {
  const location = useLocation();
  const navigate = useNavigate();
  const state = location.state as LocationState | null;

  const majorCategories = useLiveQuery(
    () => db.majorCategories.orderBy("displayOrder").toArray(),
    []
  );
  const subcategories = useLiveQuery(() => db.subcategories.toArray(), []);
  const mappings = useLiveQuery(() => db.merchantCategoryMappings.toArray(), []);
  const exclusions = useLiveQuery(() => db.merchantExclusions.toArray(), []);
  const ambiguousFlags = useLiveQuery(() => db.merchantAmbiguousFlags.toArray(), []);
  const exclusionAmbiguousFlags = useLiveQuery(
    () => db.merchantExclusionAmbiguousFlags.toArray(),
    []
  );
  const existingTransactions = useLiveQuery(() => db.transactions.toArray(), []);
  const bonusIncomeSchedules = useLiveQuery(() => db.bonusIncomeSchedules.toArray(), []);
  const recurringOverrides = useLiveQuery(() => db.recurringOverrides.toArray(), []);
  const merchantAliases = useLiveQuery(() => db.merchantAliases.toArray(), []);
  const fundingSource = useLiveQuery<FundingSource | undefined>(
    () => (state ? db.fundingSources.get(state.sourceId) : undefined),
    [state?.sourceId]
  );

  const [items, setItems] = useState<PreviewItem[] | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [excludeDuplicates, setExcludeDuplicates] = useState(true);
  const [hideDuplicates, setHideDuplicates] = useState(true);
  const [unclassifiedOnly, setUnclassifiedOnly] = useState(false);
  const [isCommitting, setIsCommitting] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const hasStartedExtractionRef = useRef(false);

  useEffect(() => {
    // mappings/exclusions/existingTransactionsは確定処理自身の書き込みでも
    // 変化するため、これらを依存配列に含めたまま毎回再実行すると、確定処理の
    // 途中で抽出処理全体(PDF解析含む)が再度走ってしまい、コミット中の画面が
    // 中途半端な状態のプレビューに戻ってしまう。抽出は最初の1回だけ実行する。
    if (hasStartedExtractionRef.current) return;
    if (
      !state ||
      !fundingSource ||
      !majorCategories ||
      !subcategories ||
      !mappings ||
      !exclusions ||
      !existingTransactions ||
      !bonusIncomeSchedules ||
      !ambiguousFlags ||
      !exclusionAmbiguousFlags ||
      !recurringOverrides ||
      !merchantAliases
    ) {
      return;
    }
    hasStartedExtractionRef.current = true;
    let cancelled = false;

    (async () => {
      try {
        const parsedCsv =
          state.file.mimeType === "text/csv" && fundingSource.kind === "bankAccount"
            ? (tryParseSignedAmountBankCsv(state.file.data) ??
              tryParseSeparateColumnBankCsv(state.file.data))
            : null;
        const parsedCreditCardCsv =
          !parsedCsv && state.file.mimeType === "text/csv" && fundingSource.kind === "creditCard"
            ? (tryParseRakutenCardCsv(state.file.data) ??
              tryParseRakutenCardEnaviMobilePaste(state.file.data) ??
              tryParsePayPayCardUsageCsv(state.file.data) ??
              tryParsePayPayTransactionCsv(state.file.data) ??
              tryParseSaisonCardCsv(state.file.data))
            : null;
        const parsedMarkdown =
          !parsedCsv && !parsedCreditCardCsv && state.file.mimeType === "text/csv"
            ? tryParseMarkdownTransactionTable(state.file.data)
            : null;
        const parsedCreditCardPdf =
          !parsedCsv &&
          !parsedCreditCardCsv &&
          !parsedMarkdown &&
          state.file.mimeType === "application/pdf" &&
          fundingSource.kind === "creditCard"
            ? ((await tryParsePayPayCardPdf(state.file.data)) ??
              (await tryParseRakutenCardPdf(state.file.data)))
            : null;

        let result: ExtractionResult;
        if (parsedCsv) {
          // 列構成が既知の形式(取引日・符号付き入出金額・入出金内容、または
          // 支払い/預かり分離の2列形式)に一致する場合、金額からコード側で
          // 確実にtypeを判定する。
          result = {
            transactions: parsedCsv.map((row) => ({
              date: row.date,
              merchant: row.merchant,
              amount: row.amount,
              type: row.type,
              majorCategory: null,
              subcategory: null,
            })),
          };
        } else if (parsedCreditCardCsv) {
          // クレジットカードの当月未確定分CSV(楽天カード(e-NAVI)の「当月請求額」列、
          // e-NAVIモバイル版のご利用明細画面からの貼り付け、PayPayカードの
          // 「ご利用明細」等、列構成・書式が既知の形式)は、キャンセル等が
          // 反映済みのネット金額を使ってコード側で解析する。
          result = {
            transactions: parsedCreditCardCsv.map((row) => ({
              date: row.date,
              merchant: row.merchant,
              amount: row.amount,
              type: row.type,
              majorCategory: null,
              subcategory: null,
            })),
          };
        } else if (parsedMarkdown) {
          // 「日付・内容・金額・区分」のmarkdownテーブル(statement-fetcherスキル等の
          // 出力形式)に一致する場合は、コード側でそのまま解析する。
          result = {
            transactions: parsedMarkdown.map((row) => ({
              date: row.date,
              merchant: row.merchant,
              amount: row.amount,
              type: row.type,
              majorCategory: null,
              subcategory: null,
            })),
          };
        } else if (parsedCreditCardPdf) {
          // PayPayカード・楽天カードの請求明細PDF(既知のテンプレート)は
          // コード側で解析し、明細書内の「ご請求金額」との検算にも成功した場合のみ
          // ここに来る。
          result = {
            transactions: parsedCreditCardPdf.map((row) => ({
              date: row.date,
              merchant: row.merchant,
              amount: row.amount,
              type: row.type,
              majorCategory: null,
              subcategory: null,
            })),
          };
        } else {
          throw new Error("対応していないファイル形式です。CSVまたはPDFの内容をご確認ください。");
        }

        const resolved: PreviewItem[] = [];
        result.transactions.forEach((item, index) => {
          const date = item.date;
          const subcategoryID = resolveCategory(
            item.merchant,
            item.majorCategory,
            item.subcategory,
            mappings,
            subcategories,
            majorCategories,
            ambiguousFlags
          );
          const isDuplicate = existingTransactions.some(
            (t) =>
              t.sourceInstitutionID === state.sourceId &&
              // 計上月調整のために取引詳細画面で「日付」を変更している場合があるため、
              // 重複判定は変更され得るdateではなく、取り込み時点の元の日付
              // (importedDate、過去データ等でnullの場合はdateにフォールバック)で行う
              isSameDay(new Date(t.importedDate ?? t.date), new Date(date)) &&
              isLikelySameMerchant(t.merchant, item.merchant) &&
              // 割り勘登録済みの取引はamountが自己負担分に書き換わっているため、
              // 取り込み時の金額と比較する際はsplitOriginalAmount(割り勘前の
              // 合計金額)があればそちらを使う。無ければ通常通りamountで比較する
              (t.splitOriginalAmount ?? t.amount) === item.amount
          );
          const excludedFromBudget =
            !isMerchantExclusionAmbiguous(item.merchant, exclusionAmbiguousFlags) &&
            exclusions.some((e) => e.merchantKey === merchantMatchKey(item.merchant));
          const isBonusIncome =
            item.type === "income" &&
            (matchesBonusIncomeSchedule(item.date, state.sourceId, bonusIncomeSchedules) ||
              suggestBonusIncome(item.merchant, item.amount, existingTransactions));
          const resolvedRecurringType = resolveRecurringType(
            item.merchant,
            recurringOverrides,
            merchantAliases
          );
          resolved.push({
            key: `${index}-${item.merchant}-${item.amount}`,
            date,
            merchant: item.merchant,
            amount: item.amount,
            type: item.type,
            subcategoryID,
            isDuplicate,
            excludedFromBudget,
            isBonusIncome,
            isBonusPayment: false,
            isSplitBill: false,
            splitOriginalAmount: null,
            splitMode: "calc",
            splitPeopleCount: 2,
            splitPeopleCountInput: "2",
            recurringType: resolvedRecurringType === "spontaneous" ? null : resolvedRecurringType,
          });
        });

        if (!cancelled) setItems(resolved);
      } catch (err) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : "抽出に失敗しました";
          const stack = err instanceof Error ? err.stack : undefined;
          setError(stack ? `${message}\n\n${stack}` : message);
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    state,
    fundingSource,
    majorCategories,
    subcategories,
    mappings,
    exclusions,
    existingTransactions,
    bonusIncomeSchedules,
    ambiguousFlags,
    exclusionAmbiguousFlags,
    recurringOverrides,
  ]);

  if (!state) {
    return (
      <div>
        <p className="muted">取り込み情報がありません。</p>
        <Link to="/import">‹ 取り込み元選択へ戻る</Link>
      </div>
    );
  }

  function updateItem(key: string, patch: Partial<PreviewItem>) {
    setItems((prev) => prev?.map((it) => (it.key === key ? { ...it, ...patch } : it)) ?? prev);
  }

  async function handleCopyError() {
    if (!error) return;
    await navigator.clipboard.writeText(error);
  }

  async function handleCommit() {
    if (!items || !state || isCommitting) return;
    setIsCommitting(true);
    const now = new Date().toISOString();
    const itemsToCommit = excludeDuplicates ? items.filter((i) => !i.isDuplicate) : items;

    for (const item of itemsToCommit) {
      const id = crypto.randomUUID();
      const transaction: Transaction = {
        id,
        date: item.date,
        merchant: item.merchant,
        amount: item.amount,
        type: item.type,
        subcategoryID: item.subcategoryID,
        sourceInstitutionID: state.sourceId,
        memo: null,
        importedAt: now,
        importedDate: item.date,
        excludedFromBudget: item.excludedFromBudget,
        isBonusPayment: item.isBonusPayment,
        isBonusIncome: item.isBonusIncome,
        isSplitBill: item.isSplitBill,
        splitOriginalAmount: item.splitOriginalAmount,
        splitMode: item.isSplitBill ? item.splitMode : null,
        splitPeopleCount: item.isSplitBill ? item.splitPeopleCount : null,
      };
      await db.transactions.add(transaction);

      if (item.type === "expense") {
        const currentResolved = resolveRecurringType(
          item.merchant,
          recurringOverrides ?? [],
          merchantAliases ?? []
        );
        const currentType = currentResolved === "spontaneous" ? null : currentResolved;
        if (item.recurringType !== currentType) {
          const recurringKey = merchantMatchKey(item.merchant);
          const existingOverride = await db.recurringOverrides
            .where("merchantKey")
            .equals(recurringKey)
            .first();
          if (item.recurringType === null) {
            if (existingOverride) await db.recurringOverrides.delete(existingOverride.id);
          } else if (existingOverride) {
            await db.recurringOverrides.update(existingOverride.id, {
              type: item.recurringType,
              updatedAt: now,
            });
          } else {
            await db.recurringOverrides.add({
              id: crypto.randomUUID(),
              merchantKey: recurringKey,
              type: item.recurringType,
              updatedAt: now,
            });
          }
        }
      }

      if (item.subcategoryID && !isMerchantAmbiguous(item.merchant, ambiguousFlags ?? [])) {
        const key = merchantMatchKey(item.merchant);
        const existing = await db.merchantCategoryMappings
          .where("merchantKey")
          .equals(key)
          .first();
        if (existing) {
          await db.merchantCategoryMappings.update(existing.id, {
            subcategoryID: item.subcategoryID,
            updatedAt: now,
          });
        } else {
          await db.merchantCategoryMappings.add({
            id: crypto.randomUUID(),
            merchantKey: key,
            subcategoryID: item.subcategoryID,
            updatedAt: now,
          });
        }
      }

      if (!isMerchantExclusionAmbiguous(item.merchant, exclusionAmbiguousFlags ?? [])) {
        const exclusionKey = merchantMatchKey(item.merchant);
        const existingExclusion = await db.merchantExclusions
          .where("merchantKey")
          .equals(exclusionKey)
          .first();
        if (item.excludedFromBudget) {
          if (existingExclusion) {
            await db.merchantExclusions.update(existingExclusion.id, { updatedAt: now });
          } else {
            await db.merchantExclusions.add({
              id: crypto.randomUUID(),
              merchantKey: exclusionKey,
              updatedAt: now,
            });
          }
        } else if (existingExclusion) {
          await db.merchantExclusions.delete(existingExclusion.id);
        }
      }
    }

    // 新規取引が0件(すべて重複と判断された場合等)でも、確定操作が行われた
    // という事実自体は前回取り込み日時として記録する
    await saveLastImportConfirmedAt(new Date(now));

    if (itemsToCommit.length > 0 && (await loadAutoBackupOnImport())) {
      const payload = await exportBackup();
      downloadBackup(payload);
    }

    navigate("/");
  }

  return (
    <div>
      <Link to="/import" className="back-link">
        ‹ キャンセル
      </Link>
      <h1 className="screen-title">抽出結果</h1>

      {isLoading && <p className="muted">解析中...</p>}
      {error && (
        <div>
          <p style={{ color: "var(--danger)", whiteSpace: "pre-wrap" }}>{error}</p>
          <button type="button" onClick={handleCopyError}>
            エラー内容をコピー
          </button>
        </div>
      )}

      {items && majorCategories && subcategories && (
        <>
          {items.some((i) => i.isDuplicate) && (
            <>
              <label className="filter-row">
                <input
                  type="checkbox"
                  checked={excludeDuplicates}
                  onChange={(e) => setExcludeDuplicates(e.target.checked)}
                />
                重複と判断した項目を取り込まない
              </label>
              <label className="filter-row">
                <input
                  type="checkbox"
                  checked={hideDuplicates}
                  onChange={(e) => setHideDuplicates(e.target.checked)}
                />
                重複していないものだけ表示
              </label>
            </>
          )}

          {items.some((i) => i.type === "expense" && i.subcategoryID == null) && (
            <label className="filter-row">
              <input
                type="checkbox"
                checked={unclassifiedOnly}
                onChange={(e) => setUnclassifiedOnly(e.target.checked)}
              />
              未分類のみ表示
            </label>
          )}

          <div className="list">
            {items
              .filter((item) => !hideDuplicates || !item.isDuplicate)
              .filter(
                (item) => !unclassifiedOnly || (item.type === "expense" && item.subcategoryID == null)
              )
              .map((item) => {
              const willBeExcluded = excludeDuplicates && item.isDuplicate;
              const expanded = expandedKey === item.key;
              return (
              <div key={item.key} className="card" style={willBeExcluded ? { opacity: 0.5 } : undefined}>
                <button
                  type="button"
                  className="category-toggle"
                  onClick={() => setExpandedKey((k) => (k === item.key ? null : item.key))}
                >
                  <span>
                    <strong>{item.merchant}</strong>
                    <p className="muted" style={{ margin: "2px 0 0" }}>
                      {item.date} ・ {item.type === "income" ? "収入" : "支出"}
                    </p>
                  </span>
                  <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className={`amount ${item.type === "income" ? "income" : "expense"}`}>
                      {item.type === "income" ? "+" : "-"}
                      {formatYen(item.amount)}
                    </span>
                    <span className="muted">{expanded ? "▴" : "▾"}</span>
                  </span>
                </button>
                {item.isDuplicate && (
                  <p style={{ color: "var(--danger)" }}>
                    重複の可能性があります{willBeExcluded && "(取り込まれません)"}
                  </p>
                )}

                {expanded && (
                  <div style={{ marginTop: 8 }}>
                    <label className="filter-row">
                      <input
                        type="checkbox"
                        checked={item.excludedFromBudget}
                        onChange={(e) =>
                          updateItem(item.key, { excludedFromBudget: e.target.checked })
                        }
                      />
                      家計に含めない
                    </label>
                    {item.type === "income" && (
                      <label className="filter-row">
                        <input
                          type="checkbox"
                          checked={item.isBonusIncome}
                          onChange={(e) =>
                            updateItem(item.key, { isBonusIncome: e.target.checked })
                          }
                        />
                        ボーナス収入(賞与等)
                        {item.isBonusIncome && <span className="muted">(自動推定)</span>}
                      </label>
                    )}
                    {item.type === "expense" && (
                      <>
                        <label className="filter-row">
                          <input
                            type="checkbox"
                            checked={item.isBonusPayment}
                            onChange={(e) =>
                              updateItem(item.key, { isBonusPayment: e.target.checked })
                            }
                          />
                          ボーナス払い
                        </label>
                        <label className="filter-row">
                          <input
                            type="checkbox"
                            checked={item.isSplitBill}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              const total = item.splitOriginalAmount ?? item.amount;
                              updateItem(item.key, {
                                isSplitBill: checked,
                                splitOriginalAmount: checked ? total : null,
                                splitPeopleCountInput: String(item.splitPeopleCount),
                                amount:
                                  checked && item.splitMode === "calc"
                                    ? computeSplitShare(total, item.splitPeopleCount)
                                    : item.amount,
                              });
                            }}
                          />
                          割り勘
                        </label>
                        {item.isSplitBill && (
                          <div className="form-row">
                            <label>金額の入力方法</label>
                            <div className="button-row">
                              <button
                                type="button"
                                className={item.splitMode === "calc" ? "btn-primary" : "btn-secondary"}
                                onClick={() =>
                                  updateItem(item.key, {
                                    splitMode: "calc",
                                    splitPeopleCountInput: String(item.splitPeopleCount),
                                    amount: computeSplitShare(
                                      item.splitOriginalAmount ?? item.amount,
                                      item.splitPeopleCount
                                    ),
                                  })
                                }
                              >
                                人数で計算
                              </button>
                              <button
                                type="button"
                                className={item.splitMode === "free" ? "btn-primary" : "btn-secondary"}
                                onClick={() => updateItem(item.key, { splitMode: "free" })}
                              >
                                自由入力
                              </button>
                            </div>

                            <label htmlFor={`split-original-${item.key}`}>合計金額</label>
                            <input
                              id={`split-original-${item.key}`}
                              type="number"
                              value={item.splitOriginalAmount ?? item.amount}
                              onChange={(e) => {
                                const total = Number(e.target.value);
                                updateItem(item.key, {
                                  splitOriginalAmount: total,
                                  amount:
                                    item.splitMode === "calc"
                                      ? computeSplitShare(total, item.splitPeopleCount)
                                      : item.amount,
                                });
                              }}
                            />

                            {item.splitMode === "calc" ? (
                              <>
                                <label htmlFor={`split-people-${item.key}`}>人数(自分を含む)</label>
                                <input
                                  id={`split-people-${item.key}`}
                                  type="number"
                                  min={1}
                                  value={item.splitPeopleCountInput}
                                  onChange={(e) => {
                                    const text = e.target.value;
                                    const parsed = Number(text);
                                    const patch: Partial<PreviewItem> = { splitPeopleCountInput: text };
                                    if (Number.isFinite(parsed) && parsed >= 1) {
                                      const people = Math.floor(parsed);
                                      patch.splitPeopleCount = people;
                                      patch.amount = computeSplitShare(
                                        item.splitOriginalAmount ?? item.amount,
                                        people
                                      );
                                    }
                                    updateItem(item.key, patch);
                                  }}
                                  onBlur={() => {
                                    const parsed = Number(item.splitPeopleCountInput);
                                    if (!Number.isFinite(parsed) || parsed < 1) {
                                      updateItem(item.key, {
                                        splitPeopleCountInput: String(item.splitPeopleCount),
                                      });
                                    }
                                  }}
                                />
                                <p className="muted">
                                  自己負担額: {formatYen(item.amount)}(合計金額 ÷ 人数、1円未満四捨五入。家計簿にはこの金額が登録されます)
                                </p>
                              </>
                            ) : (
                              <>
                                <label htmlFor={`split-share-${item.key}`}>
                                  自己負担額(家計に計上する金額)
                                </label>
                                <input
                                  id={`split-share-${item.key}`}
                                  type="number"
                                  value={item.amount}
                                  onChange={(e) =>
                                    updateItem(item.key, { amount: Number(e.target.value) })
                                  }
                                />
                              </>
                            )}
                          </div>
                        )}
                        <div className="form-row">
                          <label>カテゴリ</label>
                          <select
                            value={item.subcategoryID ?? ""}
                            onChange={(e) =>
                              updateItem(item.key, {
                                subcategoryID: e.target.value === "" ? null : e.target.value,
                              })
                            }
                          >
                            <option value="">未分類</option>
                            {majorCategories.map((major) => (
                              <optgroup key={major.id} label={major.name}>
                                {subcategories
                                  .filter((s) => s.majorCategoryID === major.id)
                                  .map((sub) => (
                                    <option key={sub.id} value={sub.id}>
                                      {sub.name}
                                    </option>
                                  ))}
                              </optgroup>
                            ))}
                          </select>
                        </div>
                        <div className="form-row">
                          <label>定常費用の区分</label>
                          <div className="button-row">
                            {(["monthly", "specific"] as RecurringOverrideType[]).map((type) => (
                              <button
                                key={type}
                                type="button"
                                className={item.recurringType === type ? "btn-primary" : "btn-secondary"}
                                onClick={() =>
                                  updateItem(item.key, {
                                    recurringType: item.recurringType === type ? null : type,
                                  })
                                }
                              >
                                {RECURRING_OVERRIDE_TYPE_LABELS[type]}
                              </button>
                            ))}
                          </div>
                          <p className="muted">
                            未設定の店名は比例費用(突発)として扱われます。同じ店名の他の取引にも適用されます。
                            選択中のボタンをもう一度押すと解除できます。
                          </p>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
              );
            })}
          </div>

          <button
            type="button"
            className="btn-primary"
            disabled={items.length === 0 || isCommitting}
            onClick={handleCommit}
            style={{ marginTop: 16 }}
          >
            {isCommitting
              ? "登録中..."
              : `確定 (${(excludeDuplicates ? items.filter((i) => !i.isDuplicate) : items).length}件)`}
          </button>
        </>
      )}
    </div>
  );
}
