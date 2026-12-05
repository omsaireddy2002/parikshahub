import { Component, type ErrorInfo, type ReactNode } from 'react';

/**
 * Catches a rendering error anywhere in a page, so a crash shows a message
 * with a way back instead of a blank screen. Keyed by the page (see App), so
 * moving to another page starts fresh.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Kept in the browser console for whoever debugs it; the page shows a friendly message.
    console.error('Page crashed', error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="card crash" role="alert">
        <h2>Something went wrong on this page. Please refresh or go back.</h2>
        <div className="row">
          <button type="button" onClick={() => window.history.back()}>
            Back
          </button>
          <button type="button" className="secondary" onClick={() => window.location.reload()}>
            Refresh
          </button>
        </div>
      </section>
    );
  }
}
