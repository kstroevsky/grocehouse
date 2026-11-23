import { useState } from "react";

interface MobileActionFeedbackBindings {
  setBusy(busy: boolean): void;
  setMessage(message: string | null): void;
  setError(error: string | null): void;
}

export function actionErrorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function createMobileActionFeedbackActions(bindings: MobileActionFeedbackBindings) {
  async function runBusy(work: () => Promise<void>): Promise<boolean> {
    bindings.setBusy(true);
    bindings.setError(null);
    bindings.setMessage(null);
    try {
      await work();
      return true;
    } catch (reason) {
      bindings.setError(actionErrorMessage(reason));
      return false;
    } finally {
      bindings.setBusy(false);
    }
  }

  function reportError(reason: unknown) {
    bindings.setError(actionErrorMessage(reason));
  }

  return { runBusy, reportError };
}

export function useMobileActionFeedback() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const actions = createMobileActionFeedbackActions({ setBusy, setMessage, setError });

  return {
    busy,
    message,
    error,
    setMessage,
    setError,
    ...actions,
  };
}
