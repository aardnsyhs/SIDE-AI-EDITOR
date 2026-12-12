import { Component } from 'react';
import { colors, radii } from '../theme';

/** Catches render-time exceptions in Highlight Review and renders a recoverable fallback. */
export default class ReviewErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error: error || new Error('Unknown render error') };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const message = error?.message || String(error);
    return (
      <div
        data-testid="review-error-boundary"
        role="alert"
        style={{
          padding: 32,
          margin: 24,
          background: colors.surface,
          border: `1px solid ${colors.border}`,
          borderRadius: radii.md,
          color: colors.text,
        }}
      >
        <h2 style={{ margin: '0 0 8px 0', fontSize: 16 }}>
          Highlight Review failed to render
        </h2>
        <p style={{ margin: '0 0 16px 0', color: colors.textMuted, fontSize: 13 }}>
          {message}
        </p>
        <button
          type="button"
          data-testid="review-error-retry"
          onClick={() => this.setState({ error: null })}
          style={{
            padding: '8px 14px',
            borderRadius: radii.sm,
            border: `1px solid ${colors.border}`,
            background: colors.text,
            color: colors.background,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          Retry
        </button>
      </div>
    );
  }
}
