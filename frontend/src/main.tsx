import { Component, StrictMode } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "./index.css";
import App from "./App";

const queryClient = new QueryClient();

// Anything that crashes while rendering must not leave a blank page.
class Fallback extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="page" style={{ paddingTop: "6rem" }}>
        <p className="notice notice-warn">
          Something went wrong while showing this page. Your funds are safe in the escrow contracts.{" "}
          <button className="link-button" onClick={() => location.reload()}>Reload</button>
        </p>
      </main>
    );
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Fallback>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </Fallback>
  </StrictMode>
);
