/**
 * Account deletion (#322). No database: every registered model's deleteMany /
 * the FamilyMember lookup are replaced with an in-memory fake store, so we can
 * assert what is (and is not) removed.
 */
import fs from 'fs';
import path from 'path';
import mongoose, { Types } from 'mongoose';

import {
  DELETION_REGISTRY,
  NOT_USER_OWNED,
  deleteUserData,
  AccountDeletionError,
} from '../services/accountDeletion';
import { FamilyMember } from '../models/FamilyMember';
import { User } from '../models/User';

// Load every model file so mongoose.modelNames() is complete.
const modelsDir = path.join(__dirname, '..', 'models');
for (const f of fs.readdirSync(modelsDir)) {
  if (f.endsWith('.ts')) require(path.join(modelsDir, f));
}

type Doc = Record<string, unknown>;
type Filter = Record<string, unknown>;

const OWNER_FIELDS = ['userId', 'ownerId'];

function matches(doc: Doc, filter: Filter): boolean {
  return Object.entries(filter).every(([k, v]) => {
    const val = String(doc[k]);
    if (v && typeof v === 'object' && '$in' in (v as Filter)) {
      return ((v as { $in: unknown[] }).$in).map(String).includes(val);
    }
    return val === String(v);
  });
}

describe('account deletion registry (guard)', () => {
  const ownerFieldOf = (name: string): string | undefined => {
    const schema = mongoose.model(name).schema;
    return OWNER_FIELDS.find((f) => schema.path(f));
  };

  it('covers every model that has a userId/ownerId field, or allow-lists it with a reason', () => {
    const registered = new Set(DELETION_REGISTRY.map((e) => e.model.modelName));
    const missing = mongoose
      .modelNames()
      .filter((n) => ownerFieldOf(n) && !registered.has(n) && !(n in NOT_USER_OWNED));
    // If this fails: add the new model to DELETION_REGISTRY in
    // src/services/accountDeletion.ts (or to NOT_USER_OWNED with a reason).
    expect(missing).toEqual([]);
  });

  it('forces a decision for every model (registered, allow-listed, or the User itself)', () => {
    const registered = new Set(DELETION_REGISTRY.map((e) => e.model.modelName));
    const undecided = mongoose
      .modelNames()
      .filter((n) => n !== 'User' && !registered.has(n) && !(n in NOT_USER_OWNED));
    expect(undecided).toEqual([]);
  });

  it('registers each model with the owner field it really has', () => {
    for (const e of DELETION_REGISTRY) {
      expect(e.model.schema.path(e.field)).toBeTruthy();
    }
  });

  it('has no model both registered and allow-listed, and every allow-list entry has a reason', () => {
    const registered = new Set(DELETION_REGISTRY.map((e) => e.model.modelName));
    for (const [name, reason] of Object.entries(NOT_USER_OWNED)) {
      expect(registered.has(name)).toBe(false);
      expect(reason.length).toBeGreaterThan(10);
      expect(mongoose.modelNames()).toContain(name);
    }
  });

  it('deletes FamilyMember after every userId-scoped model (retry safety)', () => {
    const idx = DELETION_REGISTRY.findIndex((e) => e.model.modelName === 'FamilyMember');
    expect(idx).toBe(DELETION_REGISTRY.length - 1);
  });
});

describe('deleteUserData', () => {
  const USER = new Types.ObjectId();
  const OTHER = new Types.ObjectId();
  const MEMBER = new Types.ObjectId();
  const OTHER_MEMBER = new Types.ObjectId();

  let store: Record<string, Doc[]>;
  let calls: string[];
  let failOn: string | null;

  beforeEach(() => {
    calls = [];
    failOn = null;
    store = {};
    for (const e of DELETION_REGISTRY) {
      const n = e.model.modelName;
      if (n === 'FamilyMember') {
        store[n] = [
          { _id: MEMBER, ownerId: USER },
          { _id: OTHER_MEMBER, ownerId: OTHER },
        ];
        continue;
      }
      // own doc, family-member doc (keyed by member id), other user's doc
      store[n] = [
        { userId: USER, tag: 'own' },
        { userId: MEMBER, tag: 'member' },
        { userId: OTHER, tag: 'other' },
        { userId: OTHER_MEMBER, tag: 'other-member' },
      ];
    }
    store.User = [{ _id: USER }, { _id: OTHER }];

    for (const e of DELETION_REGISTRY) {
      jest.spyOn(e.model, 'deleteMany').mockImplementation(((filter: Filter) => {
        const n = e.model.modelName;
        calls.push(n);
        if (failOn === n) return Promise.reject(new Error('boom'));
        const before = store[n].length;
        store[n] = store[n].filter((d) => !matches(d, filter));
        return Promise.resolve({ deletedCount: before - store[n].length });
      }) as never);
    }
    jest.spyOn(FamilyMember, 'distinct').mockImplementation(((_f: string, filter: Filter) =>
      Promise.resolve(store.FamilyMember.filter((d) => matches(d, filter)).map((d) => d._id))) as never);
    jest.spyOn(User, 'deleteOne').mockImplementation(((filter: Filter) => {
      calls.push('User');
      if (failOn === 'User') return Promise.reject(new Error('boom'));
      store.User = store.User.filter((d) => !matches(d, filter));
      return Promise.resolve({ deletedCount: 1 });
    }) as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it('leaves no document for the user or their family members in ANY registered model', async () => {
    await deleteUserData(USER.toString());
    for (const e of DELETION_REGISTRY) {
      const left = store[e.model.modelName].filter(
        (d) => [USER, MEMBER].map(String).includes(String(d[e.field])) || String(d._id) === String(MEMBER),
      );
      expect({ model: e.model.modelName, left: left.length }).toEqual({ model: e.model.modelName, left: 0 });
    }
    expect(store.User.map((d) => String(d._id))).toEqual([OTHER.toString()]);
  });

  it('removes family members and their member-keyed data', async () => {
    await deleteUserData(USER.toString());
    expect(store.FamilyMember.map((d) => String(d._id))).toEqual([OTHER_MEMBER.toString()]);
    expect(store.HealthProfile.map((d) => d.tag)).not.toContain('member');
    expect(store.CabinetItem.map((d) => d.tag)).not.toContain('member');
  });

  it('removes ExerciseSession, DoseEffect, WeeklyDigest, SharedStack, PasswordResetToken and RateLimit', async () => {
    await deleteUserData(USER.toString());
    for (const n of ['ExerciseSession', 'DoseEffect', 'WeeklyDigest', 'SharedStack', 'PasswordResetToken', 'RateLimit']) {
      expect(store[n].map((d) => d.tag)).toEqual(['other', 'other-member']);
    }
  });

  it("does not touch other users' data", async () => {
    await deleteUserData(USER.toString());
    for (const e of DELETION_REGISTRY) {
      if (e.model.modelName === 'FamilyMember') continue;
      expect(store[e.model.modelName].map((d) => d.tag)).toEqual(['other', 'other-member']);
    }
  });

  it('deletes the user document LAST', async () => {
    await deleteUserData(USER.toString());
    expect(calls[calls.length - 1]).toBe('User');
    expect(calls.indexOf('FamilyMember')).toBe(calls.length - 2);
  });

  it('keeps the user document and reports the failing step when a deletion throws', async () => {
    failOn = 'DoseEffect';
    await expect(deleteUserData(USER.toString())).rejects.toBeInstanceOf(AccountDeletionError);
    expect(store.User.map((d) => String(d._id))).toContain(USER.toString());
    expect(calls).not.toContain('User');
    await deleteUserData(USER.toString()).catch((e: AccountDeletionError) => expect(e.step).toBe('DoseEffect'));
  });

  it('is retryable: a second call after a partial failure finishes the job', async () => {
    failOn = 'WeeklyDigest';
    await expect(deleteUserData(USER.toString())).rejects.toThrow(/WeeklyDigest/);
    failOn = null;
    await expect(deleteUserData(USER.toString())).resolves.toBeDefined();
    expect(store.WeeklyDigest.map((d) => d.tag)).toEqual(['other', 'other-member']);
    expect(store.User.map((d) => String(d._id))).toEqual([OTHER.toString()]);
  });

  it('is retryable when the failure happens at the final User deletion (member data already gone)', async () => {
    failOn = 'User';
    await expect(deleteUserData(USER.toString())).rejects.toThrow(/User/);
    expect(store.FamilyMember.map((d) => String(d._id))).toEqual([OTHER_MEMBER.toString()]);
    failOn = null;
    await deleteUserData(USER.toString());
    expect(store.User.map((d) => String(d._id))).toEqual([OTHER.toString()]);
  });

  it('is idempotent on an already-deleted user', async () => {
    await deleteUserData(USER.toString());
    await expect(deleteUserData(USER.toString())).resolves.toBeDefined();
  });

  it('rejects an invalid user id without deleting anything', async () => {
    await expect(deleteUserData('not-an-id')).rejects.toThrow(/Invalid user id/);
    expect(calls).toEqual([]);
  });
});
