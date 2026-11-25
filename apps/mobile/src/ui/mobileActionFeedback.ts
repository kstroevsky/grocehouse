import { useRef, useState } from "react";

interface MobileActionFeedbackBindings {
  setBusy(busy: boolean): void;
  setMessage(message: string | null): void;
  setError(error: string | null): void;
}

export interface MobileActionFeedbackActivity {
  activeBusyActions: number;
}

export function actionErrorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function createMobileActionFeedbackActions(
  bindings: MobileActionFeedbackBindings,
  activity: MobileActionFeedbackActivity = { activeBusyActions: 0 },
) {
  async function runBusy(work: () => Promise<void>): Promise<boolean> {
    activity.activeBusyActions += 1;
    if (activity.activeBusyActions === 1) bindings.setBusy(true);
    bindings.setError(null);
    bindings.setMessage(null);
    try {
      await work();
      return true;
    } catch (reason) {
      bindings.setError(actionErrorMessage(reason));
      return false;
    } finally {
      activity.activeBusyActions -= 1;
      if (activity.activeBusyActions === 0) bindings.setBusy(false);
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
  const activityRef = useRef<MobileActionFeedbackActivity>({ activeBusyActions: 0 });
  const actions = createMobileActionFeedbackActions({ setBusy, setMessage, setError }, activityRef.current);

  return {
    busy,
    message,
    error,
    setMessage,
    setError,
    ...actions,
  };
}
