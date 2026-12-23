import { useState } from "react";
import { Link } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../lib/db";
import type { FundingSource, FundingSourceKind, FundingSourceLaunchType } from "../types/models";

/** 取り込み元管理画面(要件定義書 4.8) */
export default function FundingSourceManageView() {
  const fundingSources = useLiveQuery(() => db.fundingSources.orderBy("displayOrder").toArray(), []);

  const [displayName, setDisplayName] = useState("");
  const [kind, setKind] = useState<FundingSourceKind>("creditCard");
  const [launchType, setLaunchType] = useState<FundingSourceLaunchType>("url");
  const [url, setUrl] = useState("");
  const [shortcutName, setShortcutName] = useState("");
  const [linkedBankAccountID, setLinkedBankAccountID] = useState("");
  const [linkedBonusBankAccountID, setLinkedBonusBankAccountID] = useState("");

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDisplayName, setEditDisplayName] = useState("");
  const [editKind, setEditKind] = useState<FundingSourceKind>("creditCard");
  const [editLaunchType, setEditLaunchType] = useState<FundingSourceLaunchType>("url");
  const [editUrl, setEditUrl] = useState("");
  const [editShortcutName, setEditShortcutName] = useState("");
  const [editLinkedBankAccountID, setEditLinkedBankAccountID] = useState("");
  const [editLinkedBonusBankAccountID, setEditLinkedBonusBankAccountID] = useState("");

  const bankAccountSources = (fundingSources ?? []).filter((s) => s.kind === "bankAccount");

  async function addSource() {
    if (displayName.trim() === "") return;
    if (launchType === "url" && url.trim() === "") return;
    if (launchType === "shortcut" && shortcutName.trim() === "") return;
    const order = Math.max(-1, ...(fundingSources ?? []).map((s) => s.displayOrder)) + 1;
    await db.fundingSources.add({
      id: crypto.randomUUID(),
      displayName: displayName.trim(),
      kind,
      launchType,
      statementDeepLinkURL: url.trim(),
      shortcutName: shortcutName.trim() === "" ? undefined : shortcutName.trim(),
      displayOrder: order,
      linkedBankAccountID: kind === "creditCard" && linkedBankAccountID !== "" ? linkedBankAccountID : undefined,
      linkedBonusBankAccountID:
        kind === "creditCard" && linkedBonusBankAccountID !== "" ? linkedBonusBankAccountID : undefined,
    });
    setDisplayName("");
    setUrl("");
    setShortcutName("");
    setLinkedBankAccountID("");
    setLinkedBonusBankAccountID("");
  }

  async function removeSource(id: string) {
    if (!confirm("この取り込み元を削除しますか?")) return;
    await db.fundingSources.delete(id);
  }

  async function moveSource(index: number, direction: -1 | 1) {
    if (!fundingSources) return;
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= fundingSources.length) return;
    const a = fundingSources[index];
    const b = fundingSources[targetIndex];
    await db.fundingSources.update(a.id, { displayOrder: b.displayOrder });
    await db.fundingSources.update(b.id, { displayOrder: a.displayOrder });
  }

  function startEdit(source: FundingSource) {
    setEditingId(source.id);
    setEditDisplayName(source.displayName);
    setEditKind(source.kind);
    setEditLaunchType(source.launchType ?? "url");
    setEditUrl(source.statementDeepLinkURL);
    setEditShortcutName(source.shortcutName ?? "");
    setEditLinkedBankAccountID(source.linkedBankAccountID ?? "");
    setEditLinkedBonusBankAccountID(source.linkedBonusBankAccountID ?? "");
  }

  function cancelEdit() {
    setEditingId(null);
  }

  async function saveEdit() {
    if (!editingId || editDisplayName.trim() === "") return;
    if (editLaunchType === "url" && editUrl.trim() === "") return;
    if (editLaunchType === "shortcut" && editShortcutName.trim() === "") return;
    await db.fundingSources.update(editingId, {
      displayName: editDisplayName.trim(),
      kind: editKind,
      launchType: editLaunchType,
      statementDeepLinkURL: editUrl.trim(),
      shortcutName: editShortcutName.trim() === "" ? undefined : editShortcutName.trim(),
      linkedBankAccountID:
        editKind === "creditCard" && editLinkedBankAccountID !== "" ? editLinkedBankAccountID : undefined,
      linkedBonusBankAccountID:
        editKind === "creditCard" && editLinkedBonusBankAccountID !== ""
          ? editLinkedBonusBankAccountID
          : undefined,
    });
    setEditingId(null);
  }

  return (
    <div>
      <Link to="/settings" className="back-link">
        ‹ 設定へ戻る
      </Link>
      <h1 className="screen-title">取り込み元管理</h1>

      <div className="list">
        {fundingSources?.map((source, index) =>
          editingId === source.id ? (
            <div key={source.id} className="card">
              <div className="form-row">
                <label>表示名</label>
                <input value={editDisplayName} onChange={(e) => setEditDisplayName(e.target.value)} />
              </div>
              <div className="form-row">
                <label>種別</label>
                <select value={editKind} onChange={(e) => setEditKind(e.target.value as FundingSourceKind)}>
                  <option value="bankAccount">銀行口座</option>
                  <option value="creditCard">クレジットカード</option>
                </select>
              </div>
              <div className="form-row">
                <label>起動方法</label>
                <select
                  value={editLaunchType}
                  onChange={(e) => setEditLaunchType(e.target.value as FundingSourceLaunchType)}
                >
                  <option value="url">URL(明細ページを開く)</option>
                  <option value="shortcut">ショートカット(直接実行)</option>
                </select>
              </div>
              {editLaunchType === "url" ? (
                <div className="form-row">
                  <label>明細ページURL</label>
                  <input value={editUrl} onChange={(e) => setEditUrl(e.target.value)} />
                </div>
              ) : (
                <div className="form-row">
                  <label>ショートカット名</label>
                  <input
                    value={editShortcutName}
                    onChange={(e) => setEditShortcutName(e.target.value)}
                    placeholder="例: 楽天カード読み込み"
                  />
                </div>
              )}
              {editKind === "creditCard" && (
                <>
                  <div className="form-row">
                    <label>引き落とし口座</label>
                    <select
                      value={editLinkedBankAccountID}
                      onChange={(e) => setEditLinkedBankAccountID(e.target.value)}
                    >
                      <option value="">(未設定)</option>
                      {bankAccountSources.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.displayName}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="form-row">
                    <label>ボーナス払い引き落とし口座</label>
                    <select
                      value={editLinkedBonusBankAccountID}
                      onChange={(e) => setEditLinkedBonusBankAccountID(e.target.value)}
                    >
                      <option value="">(未設定・通常と同じ口座)</option>
                      {bankAccountSources.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.displayName}
                        </option>
                      ))}
                    </select>
                  </div>
                </>
              )}
              <div className="button-row">
                <button type="button" className="btn-primary" onClick={saveEdit}>
                  保存
                </button>
                <button type="button" className="btn-secondary" onClick={cancelEdit}>
                  キャンセル
                </button>
              </div>
            </div>
          ) : (
            <div key={source.id} className="card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                <div>
                  <div>{source.displayName}</div>
                  <div className="muted">{source.kind === "bankAccount" ? "銀行口座" : "クレジットカード"}</div>
                  <div className="muted" style={{ wordBreak: "break-all" }}>
                    {(source.launchType ?? "url") === "shortcut"
                      ? `ショートカット: ${source.shortcutName}`
                      : source.statementDeepLinkURL}
                  </div>
                  {source.kind === "creditCard" && (
                    <>
                      <div className="muted">
                        引き落とし口座:{" "}
                        {source.linkedBankAccountID
                          ? (bankAccountSources.find((s) => s.id === source.linkedBankAccountID)?.displayName ??
                            "不明")
                          : "未設定"}
                      </div>
                      <div className="muted">
                        ボーナス払い引き落とし口座:{" "}
                        {source.linkedBonusBankAccountID
                          ? (bankAccountSources.find((s) => s.id === source.linkedBonusBankAccountID)
                              ?.displayName ?? "不明")
                          : "未設定(通常と同じ口座)"}
                      </div>
                    </>
                  )}
                </div>
                <div className="button-row" style={{ marginBottom: 0 }}>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={index === 0}
                    onClick={() => moveSource(index, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={index === fundingSources.length - 1}
                    onClick={() => moveSource(index, 1)}
                  >
                    ↓
                  </button>
                </div>
              </div>
              <div className="button-row">
                <button type="button" className="btn-secondary" onClick={() => startEdit(source)}>
                  編集
                </button>
                <button type="button" className="btn-secondary" onClick={() => removeSource(source.id)}>
                  削除
                </button>
              </div>
            </div>
          )
        )}
      </div>

      <div className="section" style={{ marginTop: 16 }}>
        <div className="section-title">取り込み元を追加</div>
        <div className="form-row">
          <label>表示名</label>
          <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="例: 楽天カード" />
        </div>
        <div className="form-row">
          <label>種別</label>
          <select value={kind} onChange={(e) => setKind(e.target.value as FundingSourceKind)}>
            <option value="bankAccount">銀行口座</option>
            <option value="creditCard">クレジットカード</option>
          </select>
        </div>
        <div className="form-row">
          <label>起動方法</label>
          <select value={launchType} onChange={(e) => setLaunchType(e.target.value as FundingSourceLaunchType)}>
            <option value="url">URL(明細ページを開く)</option>
            <option value="shortcut">ショートカット(直接実行)</option>
          </select>
        </div>
        {launchType === "url" ? (
          <div className="form-row">
            <label>明細ページURL</label>
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://..." />
          </div>
        ) : (
          <div className="form-row">
            <label>ショートカット名</label>
            <input
              value={shortcutName}
              onChange={(e) => setShortcutName(e.target.value)}
              placeholder="例: 楽天カード読み込み"
            />
          </div>
        )}
        {kind === "creditCard" && (
          <>
            <div className="form-row">
              <label>引き落とし口座</label>
              <select value={linkedBankAccountID} onChange={(e) => setLinkedBankAccountID(e.target.value)}>
                <option value="">(未設定)</option>
                {bankAccountSources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.displayName}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-row">
              <label>ボーナス払い引き落とし口座</label>
              <select
                value={linkedBonusBankAccountID}
                onChange={(e) => setLinkedBonusBankAccountID(e.target.value)}
              >
                <option value="">(未設定・通常と同じ口座)</option>
                {bankAccountSources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.displayName}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}
        <button type="button" className="btn-primary" onClick={addSource}>
          追加
        </button>
      </div>
    </div>
  );
}
