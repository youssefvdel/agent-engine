import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./index.css";

interface ErrorBoundaryState {
  error: Error | null;
}

class ErrorBoundary extends Component<
  { children: ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="mx-auto max-w-xl px-6 py-16 text-sm text-[#e6edf3]">
          <div className="rounded-md border border-[#f85149]/40 bg-[#f85149]/10 p-5">
            <h1 className="text-base font-semibold text-[#ff7b72]">
              Dashboard render error
            </h1>
            <p className="font-mono-data mt-2 break-words text-xs text-[#e6edf3]">
              {this.state.error.message}
            </p>
            <button
              type="button"
              onClick={() => {
                window.location.href = "/";
              }}
              className="gh-btn mt-4"
            >
              Back to repositories
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root element");
}

createRoot(rootEl).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
