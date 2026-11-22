import { openDatabase } from "./db/client.js";
import { createApiApp } from "./apiApp.js";

const db = await openDatabase();
const app = await createApiApp(db, { logger: true });

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 4310);
await app.listen({ host, port });
