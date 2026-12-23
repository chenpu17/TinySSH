import Markdown, { defaultUrlTransform } from "react-markdown";
import gfm from "remark-gfm";
import { t } from "../i18n";

// 文档来自不受信任的终端。禁用 HTML，也不让文档自动发起请求。
export default function MarkdownPreview({ text, follow }: { text: string; follow: (path: string) => void }) {
  return (
    <article className="ap-markdown" data-testid="preview-markdown">
      <Markdown
        skipHtml
        urlTransform={(url) => (/^[\w.-]+\.[\w]+:\d+(?::\d+)?$/u.test(url) ? url : defaultUrlTransform(url))}
        remarkPlugins={[gfm]}
        components={{
          img: ({ alt, src }) =>
            typeof src === "string" && src && !/^(?:[a-z]+:|\/\/)/i.test(src) ? (
              <button className="ghost" title={src} onClick={() => follow(src)}>
                {alt || src}
              </button>
            ) : (
              <span>
                {t("未加载外部图片")} {alt}
              </span>
            ),
          a: ({ href, children }) =>
            href && !href.startsWith("#") && !/^(?:[a-z]+:|\/\/)/i.test(href) ? (
              <button className="ghost" title={href} onClick={() => follow(href)}>
                {children}
              </button>
            ) : (
              <span title={href}>
                {children} {href}
              </span>
            ),
        }}
      >
        {text}
      </Markdown>
    </article>
  );
}
