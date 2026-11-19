import { openDatabase } from "./client.js";

const db = await openDatabase();
try {
  await db.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  console.log(`database reset via ${db.kind}`);
} finally {
  await db.close();
}
