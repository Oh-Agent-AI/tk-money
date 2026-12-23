import { Component, type ErrorInfo, type ReactNode } from 'react'

export class ConversationErrorBoundary extends Component<
  { children: ReactNode },
  { error: string | null }
> {
  state: { error: string | null } = { error: null }

  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) }
  }

  componentDidCatch(_error: unknown, _info: ErrorInfo): void {}

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="m-4 rounded-lg border border-danger-fg/30 bg-danger-surface p-3 text-xs text-danger-fg" role="alert">
          <p>会话消息渲染失败：{this.state.error}</p>
          <button
            type="button"
            onClick={() => this.setState({ error: null })}
            className="mt-2 underline cursor-pointer"
          >
            重试渲染
          </button>
        </div>
      )
    }
    return this.props.children
  }
}
