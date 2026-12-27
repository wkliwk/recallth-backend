import { Types } from 'mongoose';
import { BloodworkEntry } from '../models/BloodworkEntry';
import { BodyStatEntry } from '../models/BodyStatEntry';
import { CabinetChangeLog } from '../models/CabinetChangeLog';
import { CabinetItem } from '../models/CabinetItem';
import { Conversation } from '../models/Conversation';
import { DailyLog } from '../models/DailyLog';
import { DoseEffect } from '../models/DoseEffect';
import { DoseLog } from '../models/DoseLog';
import { ExerciseSession } from '../models/ExerciseSession';
import { ExtractionReview } from '../models/ExtractionReview';
import { FamilyMember } from '../models/FamilyMember';
import { GoalCheckIn } from '../models/GoalCheckIn';
import { HealthProfile } from '../models/HealthProfile';
import { InsightCache } from '../models/InsightCache';
import { IntakeLog } from '../models/IntakeLog';
import { MealEntry, UserNutritionCategory, UserNutritionCustomConfig } from '../models/Nutrition';
import { PasswordResetToken } from '../models/PasswordResetToken';
import { RateLimit } from '../models/RateLimit';
import { SharedStack } from '../models/SharedStack';
import { SideEffect } from '../models/SideEffect';
import { User } from '../models/User';
import { UserFoodItem } from '../models/UserFoodItem';
import { UserSettings } from '../models/UserSettings';
import { WeeklyDigest } from '../models/WeeklyDigest';

/** The slice of a Mongoose model this service needs (keeps the registry typed without `any`). */
export interface DeletableModel {
  modelName: string;
  schema: { path(p: string): unknown };
  deleteMany(filter: Record<string, unknown>): PromiseLike<{ deletedCount?: number }>;
}

export interface DeletionEntry {
  model: DeletableModel;
  field: 'userId' | 'ownerId';
}

const byUserId = (model: DeletableModel): DeletionEntry => ({ model, field: 'userId' });

/**
 * EVERY model that stores data owned by a user. `userId` models are deleted for the
 * user AND for each of their family members (member data is keyed by the
 * FamilyMember _id stored in `userId`, see routes/profile.ts and routes/cabinet.ts).
 *
 * ADD NEW MODELS HERE. The guard test in __tests__/accountDeletion.test.ts fails if
 * a model with a userId/ownerId field is neither listed here nor in NOT_USER_OWNED.
 *
 * Photos/reports are stored as data URLs inside these documents (e.g.
 * CabinetItem.imageUrl); no files exist in external storage, so deleting the
 * documents deletes them.
 *
 * ORDER MATTERS: FamilyMember must stay last. Member-scoped data is found via the
 * FamilyMember documents, so they are removed only after all data keyed by their ids.
 */
export const DELETION_REGISTRY: DeletionEntry[] = [
  byUserId(BloodworkEntry),
  byUserId(BodyStatEntry),
  byUserId(CabinetChangeLog),
  byUserId(CabinetItem),
  byUserId(Conversation),
  byUserId(DailyLog),
  byUserId(DoseEffect),
  byUserId(DoseLog),
  byUserId(ExerciseSession),
  byUserId(ExtractionReview),
  byUserId(GoalCheckIn),
  byUserId(HealthProfile),
  byUserId(InsightCache),
  byUserId(IntakeLog),
  byUserId(MealEntry),
  byUserId(PasswordResetToken),
  byUserId(RateLimit),
  byUserId(SharedStack), // removes the public share link (token -> userId)
  byUserId(SideEffect),
  byUserId(UserFoodItem),
  byUserId(UserNutritionCategory),
  byUserId(UserNutritionCustomConfig),
  byUserId(UserSettings),
  byUserId(WeeklyDigest),
  { model: FamilyMember, field: 'ownerId' },
];

/** Models intentionally NOT deleted per user, with the reason. */
export const NOT_USER_OWNED: Record<string, string> = {
  AiCache: 'Shared AI response cache keyed by content hash, no user reference, expires after 24h (TTL).',
  CommunityFoodItem: 'Anonymous community food contributions with no user reference.',
  FoodImageCache: 'Shared product-image cache keyed by food name, no user reference.',
  FoodItem: 'Shared food library, not user data.',
  NutritionOffCache: 'Shared Open Food Facts lookup cache, no user reference.',
};

export class AccountDeletionError extends Error {
  constructor(public readonly step: string, cause: unknown) {
    super(`Account deletion failed at step "${step}": ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'AccountDeletionError';
  }
}

/**
 * Delete a user and ALL their data, including their family members' data.
 *
 * Sequential, user document LAST: if any step fails the user (and therefore their
 * login) still exists, and calling this again finishes the job (every step is a
 * deleteMany, so it is idempotent).
 */
export async function deleteUserData(userId: string): Promise<{ deleted: Record<string, number> }> {
  if (!Types.ObjectId.isValid(userId)) throw new Error('Invalid user id');

  const deleted: Record<string, number> = {};
  let memberIds: unknown[];
  try {
    memberIds = await FamilyMember.distinct('_id', { ownerId: userId });
  } catch (err) {
    throw new AccountDeletionError('FamilyMember lookup', err);
  }
  const scopedIds = [userId, ...memberIds.map(String)];

  for (const { model, field } of DELETION_REGISTRY) {
    const filter = field === 'ownerId' ? { ownerId: userId } : { userId: { $in: scopedIds } };
    try {
      const res = await model.deleteMany(filter);
      deleted[model.modelName] = res.deletedCount ?? 0;
    } catch (err) {
      throw new AccountDeletionError(model.modelName, err);
    }
  }

  try {
    const res = await User.deleteOne({ _id: userId });
    deleted.User = res.deletedCount ?? 0;
  } catch (err) {
    throw new AccountDeletionError('User', err);
  }
  return { deleted };
}
