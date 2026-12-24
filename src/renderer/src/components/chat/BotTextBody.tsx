import { parseBotRichBlocks, type ChatInlineSegment } from './chat-helpers'

function InlineSegments({ segments }: { segments: ChatInlineSegment[] }) {
  return (
    <>
      {segments.map((segment, idx) => {
        if (segment.kind === 'bold') {
          return (
            <strong key={idx} className="font-semibold text-foreground">
              {segment.text}
            </strong>
          )
        }
        if (segment.kind === 'code') {
          return (
            <code
              key={idx}
              className="font-mono text-[11px] bg-surface border border-border text-foreground px-1 py-0.5 rounded"
            >
              {segment.text}
            </code>
          )
        }
        return <span key={idx}>{segment.text}</span>
      })}
    </>
  )
}

export function BotTextBody({ text }: { text: string }) {
  const blocks = parseBotRichBlocks(text)
  if (blocks.length === 0) return null
  return (
    <div className="chat-body space-y-1.5 break-words text-chat-foreground-strong">
      {blocks.map((block, idx) => {
        if (block.kind === 'table') {
          return (
            <div
              key={idx}
              className="my-1.5 overflow-x-auto rounded-lg border border-border bg-card"
            >
              <table className="w-full text-xs border-collapse">
                <thead className="bg-surface border-b border-border">
                  <tr>
                    {block.headers.map((headerCells, colIdx) => (
                      <th
                        key={colIdx}
                        className="px-2.5 py-1.5 text-left font-semibold text-foreground border-r border-border last:border-r-0"
                      >
                        <InlineSegments segments={headerCells} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIdx) => (
                    <tr
                      key={rowIdx}
                      className="border-b border-border last:border-b-0"
                    >
                      {row.map((cellSegments, colIdx) => (
                        <td
                          key={colIdx}
                          className="px-2.5 py-1.5 text-fg-subtle border-r border-border last:border-r-0 align-top"
                        >
                          <InlineSegments segments={cellSegments} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }

        if (block.kind === 'bullet') {
          return (
            <div key={idx} className="flex gap-2">
              <span className="text-fg-muted shrink-0">•</span>
              <span className="flex-1 min-w-0">
                <InlineSegments segments={block.segments} />
              </span>
            </div>
          )
        }

        return (
          <p key={idx} className="whitespace-pre-wrap">
            <InlineSegments segments={block.segments} />
          </p>
        )
      })}
    </div>
  )
}
