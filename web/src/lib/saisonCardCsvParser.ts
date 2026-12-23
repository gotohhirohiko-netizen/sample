import { parseCsvDateCell, splitCsvLine } from "./csvUtils";

/**
 * セゾンカード(三井ショッピングパークカード等、セゾン系列カード共通の
 * 会員サイトからダウンロードできる利用明細CSV)を解析する。
 *
 * ファイル冒頭に「カード名称」「お支払日」「今回ご請求額」等の前置き行が
 * あり、1行空けてから「利用日,ご利用店名及び商品名,...」のヘッダー行、
 * その後に明細行が続く。文字コードはShift-JISだが、ファイル読み込み側で
 * UTF-8に変換済みの前提でこの関数にはテキストが渡ってくる。
 *
 * 前置き行の「今回ご請求額」(例: "0000042042"のようにゼロ埋め)が見つかる
 * 場合は、明細行の利用金額の合計と一致するかを検算し、一致しない場合は
 * 列のずれ等を疑ってnullを返す(呼び出し元はClaude APIにフォールバックする)。
 */
export interface ParsedSaisonCardCsvRow {
  date: string; // "YYYY-MM-DD"
  merchant: string;
  amount: number; // 支出は正、キャンセル等はマイナス
  type: "expense";
}

const DATE_HEADER = "利用日";
const MERCHANT_HEADER = "ご利用店名及び商品名";
const AMOUNT_HEADER = "利用金額";
const TOTAL_LABEL = "今回ご請求額";

const HEADER_SCAN_LIMIT = 10;

interface HeaderMatch {
  delimiter: string;
  lineIndex: number;
  dateIndex: number;
  merchantIndex: number;
  amountIndex: number;
}

function findHeader(lines: string[]): HeaderMatch | null {
  const scanLimit = Math.min(lines.length, HEADER_SCAN_LIMIT);
  for (let i = 0; i < scanLimit; i++) {
    for (const delimiter of [",", "\t"]) {
      const cells = splitCsvLine(lines[i], delimiter);
      const dateIndex = cells.indexOf(DATE_HEADER);
      const merchantIndex = cells.indexOf(MERCHANT_HEADER);
      const amountIndex = cells.indexOf(AMOUNT_HEADER);
      if (dateIndex !== -1 && merchantIndex !== -1 && amountIndex !== -1) {
        return { delimiter, lineIndex: i, dateIndex, merchantIndex, amountIndex };
      }
    }
  }
  return null;
}

/** 前置き行から「今回ご請求額」の金額を探す(見つからなければnull) */
function findDeclaredTotal(lines: string[], headerLineIndex: number, delimiter: string): number | null {
  for (const line of lines.slice(0, headerLineIndex)) {
    const cells = splitCsvLine(line, delimiter === "\t" ? "\t" : ",");
    const labelIndex = cells.findIndex((c) => c.includes(TOTAL_LABEL));
    if (labelIndex !== -1 && cells.length > labelIndex + 1) {
      const amount = Number(cells[labelIndex + 1].replace(/,/g, ""));
      if (Number.isFinite(amount)) return amount;
    }
  }
  return null;
}

export function tryParseSaisonCardCsv(text: string): ParsedSaisonCardCsvRow[] | null {
  const lines = text.split(/\r\n|\r|\n/).filter((line) => line.trim() !== "");
  if (lines.length < 2) return null;

  const header = findHeader(lines);
  if (!header) return null;
  const { delimiter, lineIndex, dateIndex, merchantIndex, amountIndex } = header;
  const maxIndex = Math.max(dateIndex, merchantIndex, amountIndex);

  const rows: ParsedSaisonCardCsvRow[] = [];
  for (const line of lines.slice(lineIndex + 1)) {
    const cells = splitCsvLine(line, delimiter);
    if (cells.length <= maxIndex) continue;

    const date = parseCsvDateCell(cells[dateIndex]);
    const merchant = cells[merchantIndex].trim();
    const amount = Number(cells[amountIndex].replace(/,/g, ""));
    if (!date || !merchant || !Number.isFinite(amount) || amount === 0) continue;

    rows.push({ date, merchant, amount, type: "expense" });
  }

  if (rows.length === 0) return null;

  const declaredTotal = findDeclaredTotal(lines, lineIndex, delimiter);
  if (declaredTotal !== null) {
    const sum = rows.reduce((total, row) => total + row.amount, 0);
    if (sum !== declaredTotal) return null;
  }

  return rows;
}
