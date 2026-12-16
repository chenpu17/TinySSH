import { useState } from "react";
import { IconX } from "../icons";
import { t } from "../i18n";

type Template = { name: string; text: string };
const key = "ui.draftTemplates.v1";

function read(): Template[] {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(data)) return [];
    return data.filter(item => item && typeof item.name === "string" && typeof item.text === "string"
      && item.name.trim() && item.name.length <= 48 && item.text.trim() && item.text.length <= 16384).slice(0, 24);
  } catch { return []; }
}

export function DraftTemplates({ text, insert }: { text: string; insert: (value: string) => void }) {
  const [templates, setTemplates] = useState(read);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState<number>();
  const save = (next: Template[]) => {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setTemplates(next);
      setError("");
      setName("");
      setDeleting(undefined);
    } catch { setError(t("本机存储不可用，未更改模板。")); }
  };
  const duplicate = templates.some(item => item.name === name.trim());
  return <section className="draft-templates" aria-label={t("草稿模板")}>
    <div className="draft-template-list">
      {templates.map((item, i) => <div key={item.name}>
        <button type="button" className="ghost" data-testid="draft-insert" title={item.name}
          onClick={() => insert(item.text)}><bdi>{item.name}</bdi></button>
        <button type="button" className="ghost" data-testid="draft-delete" aria-label={t("删除模板 {0}", item.name)}
          onClick={() => deleting === i ? save(templates.filter((_, j) => i !== j)) : setDeleting(i)}>
          {deleting === i ? t("确认删除") : <IconX size={13} />}
        </button>
      </div>)}
    </div>
    <div className="draft-template-save">
      <input data-testid="draft-name" maxLength={48} value={name} onChange={e => setName(e.target.value)}
        placeholder={t("模板名称")} aria-label={t("模板名称")} />
      <button type="button" className="ghost" data-testid="draft-save"
        disabled={duplicate || !name.trim() || !text.trim() || templates.length >= 24 || text.length > 16384}
        onClick={() => save([...templates, { name: name.trim(), text }])}>{t("将草稿存为模板")}</button>
    </div>
    <small role="status">{error || (duplicate ? t("此名称已使用") :
      templates.length >= 24 || text.length > 16384 ? t("最多 24 个模板，每个最多 16384 个字符。") :
      t("模板以明文保存在本机，所有会话可用。请勿保存密钥或敏感内容。"))}</small>
  </section>;
}
