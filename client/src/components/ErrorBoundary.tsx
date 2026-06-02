import { Component, ErrorInfo, ReactNode } from 'react';

interface Props {
  children?: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
    errorInfo: null,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error, errorInfo: null };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught error:', error, errorInfo);
    this.setState({ errorInfo });
  }

  public render() {
    if (this.state.hasError) {
      return (
        <div className="glass p-8 rounded-2xl border border-red-900/50 bg-red-950/10 max-w-3xl mx-auto my-8 text-slate-200">
          <h2 className="text-xl font-bold text-red-400 mb-3">Player Render Crash</h2>
          <p className="text-xs text-slate-300 font-mono bg-black/40 p-4 rounded-xl border border-slate-800 overflow-auto max-h-60 mb-4 whitespace-pre-wrap">
            {this.state.error?.stack}
            {this.state.errorInfo?.componentStack}
          </p>
          <button
            onClick={() => window.location.reload()}
            className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-xl text-sm font-semibold transition-colors"
          >
            Reload Page
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
