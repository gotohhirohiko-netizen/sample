// データモデル(docs/design.md 2章)を実装したもの。
// IDはDexie(IndexedDB)の主キーとして文字列(UUID)を使う。

/** 収入・支出の区分(要件定義書 4.2) */
export type TransactionType = "income" | "expense";

/** 取り込み元の種別(要件定義書 3章・4.8) */
export type FundingSourceKind = "bankAccount" | "creditCard";

/** 取り込み元をタップした時の起動方法。未指定(既存データ)は"url"として扱う */
export type FundingSourceLaunchType = "url" | "shortcut";

/**
 * 大カテゴリ(自由入力ではなく、あらかじめ定義された一覧から選択する。要件定義書 4.3/4.6)
 * 予算(CategoryBudgetSetting)はこの大カテゴリ単位で設定する。
 */
export interface MajorCategory {
  id: string;
  name: string; // 例: "食費"
  displayOrder: number;
  /**
   * 変動費かどうか(未設定はtrue扱い)。falseの場合、月末着地予想の
   * 比例費用(日割り延伸)の対象外とし、あらかじめ設定した予算枠内で
   * やりくりする費用として、実績額をそのまま(延伸せず)月末着地予想に
   * 計上する
   */
  isVariableExpense?: boolean;
}

/** 小カテゴリ(大カテゴリに紐づく。初期データは docs/requirements.md 8章を参照) */
export interface Subcategory {
  id: string;
  majorCategoryID: string;
  name: string; // 例: "食料品"、"カフェ"
  displayOrder: number;
}

/**
 * カテゴリ(大カテゴリ)ごとの月次予算設定。
 * 1つのカテゴリに複数の予算計画を持てる(例: 4月〜9月は多め、10月〜は通常額)。
 * 上書きはせず追加のみで管理し、effectiveFrom〜effectiveTo(未指定なら無期限)の
 * 範囲に属する月にのみ適用される。過去月の予実評価には遡って影響しない
 * (要件定義書 4.6)。
 */
export interface CategoryBudgetSetting {
  id: string;
  majorCategoryID: string;
  monthlyAmount: number;
  effectiveFrom: string; // ISO日付文字列(月初)。この月から適用開始
  effectiveTo: string | null; // ISO日付文字列(月初)。この月まで適用(null=無期限)
}

/**
 * 店名 → カテゴリ の学習マッピング(要件定義書 4.9)。
 * ユーザーが手動でカテゴリを修正するとmerchantKeyをキーにupsertされる。
 */
export interface MerchantCategoryMapping {
  id: string;
  merchantKey: string; // 店名の類似判定キー(lib/categoryResolver#merchantMatchKeyでスペース手前を抽出)
  subcategoryID: string;
  updatedAt: string; // ISO日時文字列
}

/**
 * 店名ごとに「カテゴリが一意に決まらない(都度変わる)」ことを示すフラグ
 * (例: Yahoo!ショッピングのように何を買うかで支出カテゴリが変わる店)。
 * 立っている店名は、学習マッピングによるカテゴリ自動反映・複数取引への
 * 一括反映の対象外とする。ユーザーが手動で設定するほか、同じ店名で異なる
 * 小カテゴリが設定された履歴を検知した時点で自動的に立てる。
 */
export interface MerchantAmbiguousFlag {
  id: string;
  merchantKey: string; // 店名の類似判定キー(lib/categoryResolver#merchantMatchKey)
  updatedAt: string; // ISO日時文字列
}

/**
 * 店名ごとに「家計に含めないかどうかが一意に決まらない」ことを示すフラグ
 * (例: 同じ店名でも購入内容によって家計対象外にしたい場合とそうでない
 * 場合がある店)。立っている店名は、同じ店名の他の取引への一括反映の
 * 対象外とし、取引ごとに個別に「家計に含めない」を設定できるようにする。
 */
export interface MerchantExclusionAmbiguousFlag {
  id: string;
  merchantKey: string; // 店名の類似判定キー(lib/categoryResolver#merchantMatchKey)
  updatedAt: string; // ISO日時文字列
}

/**
 * 店名の表記揺れの別名登録(定常費用の予想内訳画面で、計画・毎月定常の
 * 想定店名と実績の表記が一致しない取引を手動で紐付けた際に作られる)。
 * aliasKeyをmerchantMatchKeyの代わりに使う箇所では、事前にこのテーブルで
 * canonicalKeyへ変換してから照合する(lib/categoryResolver#resolveMerchantAliasKey)。
 * 一度登録すれば、翌月以降も同じ表記の取引が自動的に統一先として扱われる。
 */
export interface MerchantAlias {
  id: string;
  aliasKey: string; // 実績側の表記から求めたキー(表記揺れの別名)
  canonicalKey: string; // 統一先の基準キー(定常費用として設定済みの店名のキー)
  updatedAt: string; // ISO日時文字列
}

/** 取引データ */
export interface Transaction {
  id: string;
  date: string; // ISO日付文字列
  merchant: string; // 店名・利用先(収入の場合は振込元等の摘要)
  amount: number; // 支出は基本プラス。カード返金等の例外時はマイナス。収入は常にプラス
  type: TransactionType;
  subcategoryID: string | null; // 支出のみ設定対象。未設定は「未分類」(収入では使用しない)
  sourceInstitutionID: string; // どの取り込み元から来たか
  memo: string | null;
  importedAt: string; // ISO日時文字列(重複検知の補助情報)
  /** 取り込み時に明細から読み取った元々の日付(ISO日付文字列)。
   * 計上月調整のため取引詳細画面で「日付」を後から変更しても、この値は
   * 書き換えない。同じ明細を誤って再度取り込んだ際の重複検知は、変更され得る
   * dateではなく、こちらの元の日付で判定する(過去データにはnullが入り得る) */
  importedDate: string | null;
  excludedFromBudget: boolean; // trueの場合、予算実績・月次サマリーの集計に含めない
  isBonusPayment: boolean; // ボーナス払い(クレジットカード)の案件かどうか
  isBonusIncome: boolean; // ボーナス収入(賞与等)かどうか。trueの場合、月次サマリーの収入集計から除外する
  isSplitBill: boolean; // 割り勘(複数人で費用を分担した支払い)かどうか
  splitOriginalAmount: number | null; // 割り勘前の合計金額(参考情報。家計の集計にはamount=自己負担分を使用する)
  /** 割り勘の金額入力方法。"calc"は合計金額÷人数で自己負担額を自動計算、"free"は自己負担額を直接入力。
   * isSplitBillのON/OFFや画面の開き直しをまたいで選択内容を覚えておけるよう、取引自体に保存する */
  splitMode: "calc" | "free" | null;
  splitPeopleCount: number | null; // splitMode="calc"の場合の人数(自分を含む)
}

/**
 * ボーナス払いの集計期間の定義(例: 1-6月、7-12月)。
 * 年をまたいで毎年繰り返される期間として扱う(年ごとの実際の日付範囲は
 * lib/bonusCalculator#bonusPeriodRangeで計算する)。
 */
export interface BonusPeriod {
  id: string;
  label: string; // 例: "1-6月"
  startMonth: number; // 1-12
  endMonth: number; // 1-12(startMonth <= endMonthを想定)
  displayOrder: number;
}

/**
 * ボーナス収入の振込スケジュール(要件: 振込先口座・振込日が決まっている
 * 場合はそれで判定する)。日付は毎年同じ月日として扱い、実際の振込が
 * 銀行の非営業日回避で前倒しになる可能性を考慮して判定する
 * (lib/bonusIncomeHeuristic.ts#matchesBonusIncomeSchedule参照)。
 */
export interface BonusIncomeSchedule {
  id: string;
  fundingSourceID: string;
  month: number; // 1-12
  day: number; // 1-31
}

/**
 * ボーナス期間・年ごとの、カテゴリ別の使用計画(要件: ボーナスの使用用途を
 * 消費カテゴリと同じ項目で計画できるようにする)。期間は毎年繰り返される
 * ため、年ごとに独立した計画として管理する(前の期の計画が翌年に
 * 引き継がれて混乱しないように)。
 */
export interface BonusCategoryPlan {
  id: string;
  bonusPeriodID: string;
  year: number;
  majorCategoryID: string;
  subcategoryID: string | null; // null=大カテゴリ全体への計画。指定時はその小カテゴリのみへの計画
  plannedAmount: number;
}

/**
 * 家計に含めない店名の学習(要件定義書 4.9と同様の仕組み)。
 * ユーザーが取引を「家計に含めない」に設定すると、この店名を持つ
 * 取引は以降の取り込みでも自動的に除外対象になる。
 */
export interface MerchantExclusion {
  id: string;
  merchantKey: string; // 店名の類似判定キー(lib/categoryResolver#merchantMatchKey)
  updatedAt: string; // ISO日時文字列
}

/**
 * 店名に手動設定できる定常費用の区分。
 * ・monthly: 毎月定常(電気代等。日割りせず先月/今月実績の大きい方を採用)
 * ・specific: 該当月定常(お米・美容院等、毎月ではないが特定の月に発生する。
 *   発生する対象月をSpecificMonthPlanで個別に管理する)
 */
export type RecurringOverrideType = "monthly" | "specific";

/**
 * 定常費用区分の解決結果。RecurringOverrideTypeに加えて、オーバーライドが
 * 無い店名の既定値であるspontaneous(突発。日割りで月末まで延伸する比例費用)を含む。
 */
export type RecurringType = RecurringOverrideType | "spontaneous";

/**
 * 店名ごとの定常費用区分の手動設定(取引詳細画面から設定)。
 * 出現頻度による自動判定は行わない(日用品や食品店のように毎月何度も利用する
 * 店を誤って定常と判定してしまうため)。オーバーライドの無い店名は全て
 * spontaneous(比例費用)として扱う。
 */
export interface RecurringOverride {
  id: string;
  merchantKey: string; // 店名の類似判定キー(lib/categoryResolver#merchantMatchKey)
  type: RecurringOverrideType;
  updatedAt: string; // ISO日時文字列
}

/**
 * 「重複・口座間移動」として設定した店名一覧(クレジットカードの引き落としや
 * メイン・サブ口座間の資金移動等、他の取引と重複する・家計上の実質的な
 * 支出ではない取引)。ホーム画面の「実績に含めない費用」一覧や引き落とし
 * 予想の集計から除外する目的で使う(家計に含めない設定とは独立して管理する)。
 */
export interface InternalTransferMerchant {
  id: string;
  merchantKey: string; // 店名の類似判定キー(lib/categoryResolver#merchantMatchKey)
  updatedAt: string; // ISO日時文字列
}

/**
 * 該当月定常(RecurringType="specific")の店名について、発生が見込まれる
 * 対象月と金額を個別に登録する(要件定義書関連の追加機能)。取引詳細画面から
 * 店名ごとに追加・編集する。金額は過去実績を初期値として編集できる。
 * 対象月に実績(Transaction)が既に記録されていれば、二重計上を避けるため
 * 月末着地予想の計算からはその月の計画額を除外する(lib/projectionCalculator.ts)。
 * 店名の表記が実績側と一致せず自動で紐付かない場合に備え、取引を手動で
 * 直接指定できるtransactionIDも持つ(指定時はmerchantKeyでの自動判定より優先する)。
 */
export interface SpecificMonthPlan {
  id: string;
  merchantKey: string; // 店名の類似判定キー(lib/categoryResolver#merchantMatchKey)
  month: string; // "YYYY-MM"形式。発生が見込まれる対象月
  amount: number;
  /** 手動で紐付けた実績取引のID(未設定はnull。設定時はmerchantKey一致より優先) */
  transactionID: string | null;
}

/**
 * 当月の予算合計を一時的に増減させる手動調整(該当月のみ有効。
 * カテゴリ別予算設定(CategoryBudgetSetting)とは異なり、以降の月には影響しない)。
 */
export interface BudgetAdjustment {
  id: string;
  month: string; // "YYYY-MM"形式。対象の月
  memo: string; // 増減の理由(任意入力)
  amount: number; // 正で増額、負で減額
}

/** 取り込み元(金融機関・カード)の設定 */
export interface FundingSource {
  id: string;
  displayName: string; // 例: "三菱UFJ 普通口座(給与用)"
  kind: FundingSourceKind;
  launchType?: FundingSourceLaunchType; // 未指定は"url"扱い
  statementDeepLinkURL: string; // launchType="url"の場合、明細ページへの直リンク
  shortcutName?: string; // launchType="shortcut"の場合、shortcuts://run-shortcutで起動するショートカット名
  displayOrder: number; // 取り込み元選択画面・管理画面での並び順
  /** kind="creditCard"の場合、このカードの請求(通常分・ボーナス払い分とも)が引き落とされる
   * 銀行口座(別のFundingSource.id)。翌月の引き落とし予想でカード請求額をどの口座に合算するかの
   * 判定に使う(未設定は紐付けなし) */
  linkedBankAccountID?: string;
}

/** 月次サマリー(対予算・対収入。docs/design.md 3.3) */
export interface MonthlySummary {
  totalExpense: number;
  totalIncome: number;
  totalBudget: number; // カテゴリ別予算の合計 + 当月の手動調整(budgetAdjustmentTotal)
  budgetAdjustmentTotal: number; // 当月の手動調整額の合計(BudgetAdjustment)
  budgetUsageRate: number | undefined; // 支出 ÷ 予算合計
  incomeUsageRate: number | undefined; // 支出 ÷ 収入合計
  savings: number; // 収入 - 支出
}
