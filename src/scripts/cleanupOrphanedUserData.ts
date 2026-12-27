/**
 * One-off cleanup (#322): the old DELETE /auth/account skipped several collections and
 * all family-member data, so documents may exist whose owner no longer exists.
 *
 * DRY-RUN BY DEFAULT: prints orphan document counts per collection and changes nothing.
 * Pass --execute to actually delete the orphans.
 *
 * Usage:
 *   npx ts-node -r dotenv/config src/scripts/cleanupOrphanedUserData.ts            # dry run
 *   npx ts-node -r dotenv/config src/scripts/cleanupOrphanedUserData.ts --execute  # delete
 *
 * An owner id is "live" if it is an existing User, or an existing FamilyMember whose
 * ownerId is an existing User. Everything else (including family members of deleted
 * users) is an orphan. Review the dry-run output before using --execute.
 */
import mongoose from 'mongoose';
import { User } from '../models/User';
import { FamilyMember } from '../models/FamilyMember';
import { DELETION_REGISTRY } from '../services/accountDeletion';

interface ScriptModel {
  modelName: string;
  distinct(field: string): Promise<unknown[]>;
  countDocuments(filter: Record<string, unknown>): Promise<number>;
  deleteMany(filter: Record<string, unknown>): Promise<{ deletedCount?: number }>;
}

const CHUNK = 1000;

async function main(): Promise<void> {
  const execute = process.argv.includes('--execute');
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI not set');
    process.exit(1);
  }
  await mongoose.connect(uri);
  console.log(execute ? 'MODE: EXECUTE (deleting orphans)' : 'MODE: DRY RUN (no changes will be made)');

  const liveUsers = new Set((await User.distinct('_id')).map(String));
  const members = await FamilyMember.find({}, { _id: 1, ownerId: 1 }).lean();
  const liveMembers = new Set(members.filter((m) => liveUsers.has(String(m.ownerId))).map((m) => String(m._id)));
  const isLive = (id: string): boolean => liveUsers.has(id) || liveMembers.has(id);

  let total = 0;
  for (const { model, field } of DELETION_REGISTRY) {
    const m = model as unknown as ScriptModel;
    const ids = (await m.distinct(field)).map(String);
    // FamilyMember.ownerId points at a User; every userId may be a User or a family member
    const orphans = ids.filter((id) => (field === 'ownerId' ? !liveUsers.has(id) : !isLive(id)));
    let count = 0;
    for (let i = 0; i < orphans.length; i += CHUNK) {
      const filter = { [field]: { $in: orphans.slice(i, i + CHUNK) } };
      count += execute ? (await m.deleteMany(filter)).deletedCount ?? 0 : await m.countDocuments(filter);
    }
    total += count;
    console.log(`${m.modelName.padEnd(26)} orphan owners: ${String(orphans.length).padStart(5)}  documents ${execute ? 'deleted' : 'to delete'}: ${count}`);
  }
  console.log(`TOTAL documents ${execute ? 'deleted' : 'that would be deleted'}: ${total}`);
  if (!execute) console.log('Dry run only. Re-run with --execute after reviewing.');
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
