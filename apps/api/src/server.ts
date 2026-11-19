import Fastify from "fastify";
import multipart from "@fastify/multipart";
import { openDatabase } from "./db/client.js";
import { registerP1Routes } from "./p1.js";

const app = Fastify({ logger: true });
const db = await openDatabase();

await app.register(multipart, {
  limits: { files: 1, fileSize: 25 * 1024 * 1024 },
});
app.get("/health", async () => ({ status: "ok", service: "groceries-api", phase: "P2", database: db.kind }));
registerP1Routes(app, db);
app.addHook("onClose", async () => db.close());

const port = Number(process.env.PORT ?? 4310);
await app.listen({ host: "127.0.0.1", port });
