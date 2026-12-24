import { cloneElement, isValidElement } from 'react'
import type {
  AnchorHTMLAttributes,
  HTMLAttributes,
  ImgHTMLAttributes,
  InputHTMLAttributes,
  JSX,
  LiHTMLAttributes,
  ReactElement,
  ReactNode,
  TableHTMLAttributes,
  TdHTMLAttributes,
  ThHTMLAttributes
} from 'react'
import { cjk } from '@streamdown/cjk'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { Streamdown } from 'streamdown/core'
import type { Components } from 'streamdown/core'
import { normalizeChatMarkdownText } from './chat-markdown'

export interface ChatMarkdownProps {
  text: string
  /** 实时流式正文为 true。只在根元素加 data-streaming="true"，不改变任何渲染结果。 */
  streaming?: boolean
  className?: string
  testId?: string
}

/** 正文允许的链接协议；其余协议一律降级为纯文本。 */
const ALLOWED_LINK_PROTOCOLS = new Set(['http', 'https', 'mailto'])

/** 正文链接样式：沿用仓库既有的 info-fg 令牌。 */
const LINK_CLASS = 'text-info-fg underline underline-offset-2 break-words hover:opacity-80'

/** 围栏代码块：等宽、横向滚动、无复制/下载按钮、无行号。 */
const PRE_CLASS =
  'overflow-x-auto rounded-lg border border-border bg-surface p-3 font-mono text-xs leading-relaxed whitespace-pre'

type MarkdownNode = {
  tagName?: string
  properties?: Record<string, unknown>
}

type NodeProps = { node?: MarkdownNode }
type TextProps = NodeProps & HTMLAttributes<HTMLElement>
type AnchorProps = NodeProps & AnchorHTMLAttributes<HTMLAnchorElement>
type ImageProps = NodeProps & ImgHTMLAttributes<HTMLImageElement>
type CodeProps = NodeProps & HTMLAttributes<HTMLElement> & { 'data-block'?: string }
type TableProps = NodeProps & TableHTMLAttributes<HTMLTableElement>
type CellProps = NodeProps & TdHTMLAttributes<HTMLTableCellElement>
type HeadCellProps = NodeProps & ThHTMLAttributes<HTMLTableCellElement>
type RowProps = NodeProps & HTMLAttributes<HTMLTableRowElement>
type SectionProps = NodeProps & HTMLAttributes<HTMLElement>
type ListProps = NodeProps & HTMLAttributes<HTMLElement>
type ItemProps = NodeProps & LiHTMLAttributes<HTMLLIElement>
type DividerProps = NodeProps & HTMLAttributes<HTMLHRElement>
type InputProps = NodeProps & InputHTMLAttributes<HTMLInputElement>

/** 只放行 http / https / mailto；其它协议（含相对地址）不产出真实链接。 */
function isAllowedLinkUrl(url: string | undefined): boolean {
  if (!url) return false
  const matched = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url.trim())
  if (!matched) return false
  return ALLOWED_LINK_PROTOCOLS.has(matched[1].toLowerCase())
}

/** 图片不自动加载：允许的协议降级成带 alt 文案的链接，其余为纯文本。 */
function renderImageLabel(src: string | undefined, alt: string | undefined): ReactNode {
  const label = alt && alt.trim() ? alt : (src ?? '')
  if (!isAllowedLinkUrl(src)) return <span>{label}</span>
  return (
    <a href={src} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
      {label}
    </a>
  )
}

const markdownComponents = {
  p: ({ node: _node, children, ...rest }: TextProps) => (
    <p {...rest} className="whitespace-pre-wrap">
      {children}
    </p>
  ),
  strong: ({ node: _node, children, ...rest }: TextProps) => (
    <strong {...rest} className="font-semibold text-foreground">
      {children}
    </strong>
  ),
  em: ({ node: _node, children, ...rest }: TextProps) => (
    <em {...rest} className="italic">
      {children}
    </em>
  ),
  del: ({ node: _node, children, ...rest }: TextProps) => (
    <del {...rest} className="line-through">
      {children}
    </del>
  ),
  a: ({ node: _node, href, children, ...rest }: AnchorProps) => {
    if (!isAllowedLinkUrl(href)) return <span>{children}</span>
    return (
      <a {...rest} href={href} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
        {children}
      </a>
    )
  },
  img: ({ node: _node, src, alt }: ImageProps) => renderImageLabel(src, alt),
  // Streamdown 靠默认 pre 给代码子节点打 data-block 标记来区分围栏块与行内码；
  // 覆盖 pre 时必须自己补上这个标记，否则围栏块会被当成行内码渲染。
  pre: ({ node: _node, children, ...rest }: CodeProps) => (
    <pre {...rest} className={PRE_CLASS}>
      {isValidElement(children)
        ? cloneElement(children as ReactElement<Record<string, unknown>>, {
            'data-block': 'true'
          })
        : children}
    </pre>
  ),
  code: ({ node: _node, children, 'data-block': _block, ...rest }: CodeProps) => (
    <code {...rest} className="font-mono text-xs">
      {children}
    </code>
  ),
  inlineCode: ({ node: _node, children, ...rest }: CodeProps) => (
    <code
      {...rest}
      className="font-mono text-[11px] bg-surface border border-border text-foreground px-1 py-0.5 rounded"
    >
      {children}
    </code>
  ),
  table: ({ node: _node, children, ...rest }: TableProps) => (
    <div className="my-1.5 overflow-x-auto rounded-lg border border-border bg-card">
      <table {...rest} className="w-full text-xs border-collapse">
        {children}
      </table>
    </div>
  ),
  thead: ({ node: _node, children, ...rest }: SectionProps) => (
    <thead {...rest} className="bg-surface border-b border-border">
      {children}
    </thead>
  ),
  tbody: ({ node: _node, children, ...rest }: SectionProps) => (
    <tbody {...rest} className="align-top">
      {children}
    </tbody>
  ),
  tr: ({ node: _node, children, ...rest }: RowProps) => (
    <tr {...rest} className="border-b border-border last:border-b-0">
      {children}
    </tr>
  ),
  th: ({ node: _node, children, ...rest }: HeadCellProps) => (
    <th
      {...rest}
      className="px-2.5 py-1.5 text-left font-semibold text-foreground border-r border-border last:border-r-0"
    >
      {children}
    </th>
  ),
  td: ({ node: _node, children, ...rest }: CellProps) => (
    <td
      {...rest}
      className="px-2.5 py-1.5 text-fg-subtle border-r border-border last:border-r-0 align-top"
    >
      {children}
    </td>
  ),
  ul: ({ node: _node, children, ...rest }: ListProps) => (
    <ul {...rest} className="list-disc pl-5">
      {children}
    </ul>
  ),
  ol: ({ node: _node, children, ...rest }: ListProps) => (
    <ol {...rest} className="list-decimal pl-5">
      {children}
    </ol>
  ),
  li: ({ node: _node, children, ...rest }: ItemProps) => (
    <li {...rest} className="my-0.5">
      {children}
    </li>
  ),
  blockquote: ({ node: _node, children, ...rest }: SectionProps) => (
    <blockquote {...rest} className="border-l-2 border-border pl-3 text-fg-muted leading-relaxed">
      {children}
    </blockquote>
  ),
  h1: ({ node: _node, children, ...rest }: TextProps) => (
    <h1
      {...rest}
      className="mt-1 mb-0.5 text-[length:var(--chat-text-body)] font-semibold text-foreground"
    >
      {children}
    </h1>
  ),
  h2: ({ node: _node, children, ...rest }: TextProps) => (
    <h2
      {...rest}
      className="mt-1 mb-0.5 text-[length:var(--chat-text-body)] font-semibold text-foreground"
    >
      {children}
    </h2>
  ),
  h3: ({ node: _node, children, ...rest }: TextProps) => (
    <h3
      {...rest}
      className="mt-1 mb-0.5 text-[length:var(--chat-text-label)] font-semibold text-foreground"
    >
      {children}
    </h3>
  ),
  h4: ({ node: _node, children, ...rest }: TextProps) => (
    <h4
      {...rest}
      className="mt-1 mb-0.5 text-[length:var(--chat-text-caption)] font-semibold text-fg-subtle"
    >
      {children}
    </h4>
  ),
  h5: ({ node: _node, children, ...rest }: TextProps) => (
    <h5
      {...rest}
      className="mt-1 mb-0.5 text-[length:var(--chat-text-caption)] font-semibold text-fg-subtle"
    >
      {children}
    </h5>
  ),
  h6: ({ node: _node, children, ...rest }: TextProps) => (
    <h6
      {...rest}
      className="mt-1 mb-0.5 text-[length:var(--chat-text-caption)] font-semibold text-fg-subtle"
    >
      {children}
    </h6>
  ),
  hr: ({ node: _node, ...rest }: DividerProps) => <hr {...rest} className="my-2 border-t border-border" />,
  section: ({ node: _node, children, ...rest }: SectionProps) => (
    <section {...rest} className="my-1">
      {children}
    </section>
  ),
  sub: ({ node: _node, children, ...rest }: TextProps) => (
    <sub {...rest} className="text-xs">
      {children}
    </sub>
  ),
  sup: ({ node: _node, children, ...rest }: TextProps) => (
    <sup {...rest} className="text-xs">
      {children}
    </sup>
  ),
  input: ({ node: _node, type: _type, checked, disabled: _disabled, ...rest }: InputProps) => (
    <input
      {...rest}
      type="checkbox"
      checked={checked === true}
      disabled
      readOnly
      className="mr-1 align-middle accent-primary"
    />
  )
} as unknown as Components

/** 显式传插件：Streamdown 传 remarkPlugins 会替换默认插件，漏传会让表格与删除线失效。 */
const REMARK_PLUGINS = [remarkGfm, remarkBreaks]

/** 去掉默认的 sanitize/harden：协议白名单由本组件自己实现。 */
const REHYPE_PLUGINS: never[] = []

export function ChatMarkdown({
  text,
  streaming,
  className,
  testId
}: ChatMarkdownProps): JSX.Element | null {
  if (!text || !text.trim()) return null
  const rootClass = className
    ? `chat-body break-words ${className}`
    : 'chat-body break-words text-chat-foreground-strong'
  return (
    <div
      className={rootClass}
      data-testid={testId}
      data-streaming={streaming ? 'true' : undefined}
    >
      <Streamdown
        mode="streaming"
        parseIncompleteMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        plugins={{ cjk }}
        components={markdownComponents}
        className="space-y-1.5"
      >
        {normalizeChatMarkdownText(text)}
      </Streamdown>
    </div>
  )
}
