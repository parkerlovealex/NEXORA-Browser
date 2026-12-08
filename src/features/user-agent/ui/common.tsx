import { Component, Fragment, type ReactNode } from "react";
import { Button, Card } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";

/** User-Agent Studio error boundaries (v2.3.0 Stage 3C). A render
 *  failure inside the Studio stays inside the Studio: the page
 *  boundary swaps the whole section for a retry card, the card
 *  boundaries swap one card, the results boundary swaps the list.
 *  Error reporting names only the surface and the error itself —
 *  never catalog contents, version values or a generated string.
 *  Same shape as the NodeMaven boundary; the Studio owns its own
 *  copy of it. */

function reportSurfaceError(id: string, error: unknown) {
  const name = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[user-agent] surface "${id}" failed to render (${name}: ${message})`);
}

class UaBoundaryCore extends Component<
  { id: string; fallback: (retry: () => void) => ReactNode; children: ReactNode },
  { error: unknown; attempt: number }
> {
  state = { error: null as unknown, attempt: 0 };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  componentDidCatch(error: unknown) {
    reportSurfaceError(this.props.id, error);
  }

  render() {
    if (this.state.error !== null) return this.props.fallback(this.retry);
    // Keyed by attempt so a retry remounts the subtree from
    // scratch instead of re-rendering the state that threw.
    return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
  }

  private retry = () => {
    this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));
  };
}

export function UaBoundary({
  id,
  fallback,
  children,
}: {
  id: string;
  /** Custom fallback; the default is the inline panel error. */
  fallback?: (retry: () => void) => ReactNode;
  children: ReactNode;
}) {
  return (
    <UaBoundaryCore
      id={id}
      fallback={fallback ?? ((retry) => <UaPanelError onRetry={retry} />)}
    >
      {children}
    </UaBoundaryCore>
  );
}

/** The boundary fallback inside a panel: one error line and a
 *  retry. Used for the results list and small regions. */
export function UaPanelError({ onRetry }: { onRetry: () => void }) {
  const t = useT();
  return (
    <div className="flex items-center gap-3" role="alert">
      <p className="m-0 flex-1 text-help text-error-text">{t("userAgent.panelError")}</p>
      <Button variant="neutral" mode="stroke" size="xsmall" onClick={onRetry}>
        {t("listStates.retry")}
      </Button>
    </div>
  );
}

/** The boundary fallback at card level: the same error and retry
 *  inside a card of the panel's own shape, so a failed card keeps
 *  the page's rhythm. */
export function UaCardError({ text, onRetry }: { text: string; onRetry: () => void }) {
  const t = useT();
  return (
    <Card padding="sm" role="alert">
      <div className="flex items-center gap-3">
        <p className="m-0 flex-1 text-help text-error-text">{text}</p>
        <Button variant="neutral" mode="stroke" size="xsmall" onClick={onRetry}>
          {t("listStates.retry")}
        </Button>
      </div>
    </Card>
  );
}

/** A Studio panel: the kit Card with the app's section-title
 *  header row and an optional actions slot — the shape the
 *  Generate and Results cards share. */
export function UaPanel({
  title,
  actions,
  children,
}: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card padding="sm">
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="m-0 text-section-title text-text-strong-950">{title}</h2>
          {actions != null && <div className="flex items-center gap-1.5">{actions}</div>}
        </div>
        {children}
      </div>
    </Card>
  );
}
