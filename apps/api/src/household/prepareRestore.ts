import { open } from "node:fs/promises";
import type { Database } from "../db/database.js";
import type { AccessContext } from "./accessContext.js";
import { decodeHouseholdTransferBackup, householdTransferPendingState } from "./householdTransferBackup.js";
import { readHouseholdTransferJson } from "./householdTransferImportJson.js";
import {
  createImportReader, createTransferMetadata, describeImport, expectedChunkSize,
  HOUSEHOLD_TRANSFER_SESSION_TTL_MS,
} from "./householdTransferStoreShared.js";

// Offline operator step only. A fresh server cannot authenticate a member for
// the normal transfer route until their exact archived identity exists there.
export async function prepareHouseholdRestore(
  db: Database, access: AccessContext, path: string, expectedSha256: string,
) {
  const { householdId, memberId } = access;
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("A regular household archive file is required");
    const metadata = createTransferMetadata("local-restore", "import", householdId, info.size,
      expectedSha256, new Date(), HOUSEHOLD_TRANSFER_SESSION_TTL_MS);
    const received = Array.from({ length: metadata.chunkCount }, (_, index) => index);
    const reader = createImportReader(metadata, describeImport(metadata, received), async index => {
      const buffer = Buffer.alloc(expectedChunkSize(metadata, index));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, index * metadata.chunkSizeBytes + offset);
        if (!bytesRead) throw new Error("Household archive was truncated");
        offset += bytesRead;
      }
      return buffer;
    });
    const archive = decodeHouseholdTransferBackup(await readHouseholdTransferJson(reader), householdId);
    if (archive.formatVersion !== 6 && archive.formatVersion !== 7) throw new Error("Prepare a fresh household export from the source installation");
    householdTransferPendingState(archive, memberId);
    const home = archive.tables.households[0]!;
    const member = archive.tables.members.find(row => row.id === memberId);
    const membership = archive.tables.household_memberships.find(row => row.member_id === memberId);
    if (!member || !membership) throw new Error("Exporting member does not belong to this household");

    // Plain inserts deliberately reject every ID collision. A matching name is
    // never enough to grant access to data already present on this installation.
    await db.transaction(async tx => {
      await tx.query("INSERT INTO households(id,display_name,created_at) VALUES($1,$2,$3)",
        [householdId, home.display_name, home.created_at]);
      await tx.query("INSERT INTO members(id,display_name,created_at) VALUES($1,$2,$3)",
        [memberId, member.display_name, member.created_at]);
      await tx.query("INSERT INTO household_memberships(household_id,member_id,joined_at) VALUES($1,$2,$3)",
        [householdId, memberId, membership.joined_at]);
    });
  } finally {
    await file.close();
  }
}
