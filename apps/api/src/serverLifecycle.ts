import type { FastifyInstance } from "fastify";

type ShutdownSignal = "SIGINT" | "SIGTERM";
type ShutdownListener = () => void;

interface ShutdownSignalSource {
  once(signal: ShutdownSignal, listener: ShutdownListener): unknown;
  off(signal: ShutdownSignal, listener: ShutdownListener): unknown;
}

export function installGracefulShutdown(
  app: FastifyInstance,
  signalSource: ShutdownSignalSource = process,
  onCloseError: () => void = () => {},
) {
  let closing: Promise<void> | undefined;

  app.addHook("onResponse", async () => {
    if (closing && typeof app.server.closeIdleConnections === "function") {
      app.server.closeIdleConnections();
    }
  });

  const dispose = () => {
    signalSource.off("SIGINT", handleSignal);
    signalSource.off("SIGTERM", handleSignal);
  };

  const shutdown = () => {
    if (!closing) {
      closing = app.close();
      void closing.then(dispose, () => {
        dispose();
        onCloseError();
      });
    }
    return closing;
  };

  function handleSignal() {
    void shutdown();
  }

  signalSource.once("SIGINT", handleSignal);
  signalSource.once("SIGTERM", handleSignal);
  return { shutdown, dispose };
}
