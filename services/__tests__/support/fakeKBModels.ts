/**
 * In-memory stand-in for the KBContent / KBVersion Mongoose models.
 *
 * The KB services talk to `KBContent` through a small slice of the Mongoose
 * query API (create / findOne / find + sort/skip/limit/lean + select /
 * countDocuments / deleteMany / aggregate). This helper backs that slice with
 * a plain array so the service code under test runs unmodified - no live
 * MongoDB, no mocked-out service methods.
 *
 * Supported query shapes: direct equality (including dotted paths and arrays
 * of scalars), `{ $in }`, `{ $ne }`, `{ $regex }`, `$or` and `$and`.
 * Supported aggregation stages: `$match` and `$group` with `$sum` on a path.
 */

export type FakeDoc = Record<string, any>;

function valueAt(doc: FakeDoc, path: string): any {
  return path.split('.').reduce((current: any, part: string) => {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      return current.flatMap((item) => (item === null || item === undefined ? [] : [item[part]]));
    }
    return current[part];
  }, doc);
}

function equals(actual: any, expected: any): boolean {
  if (Array.isArray(actual)) return actual.some((item) => String(item) === String(expected));
  if (actual === null || actual === undefined) return expected === null || expected === undefined;
  return String(actual) === String(expected);
}

function matches(doc: FakeDoc, query: FakeDoc): boolean {
  return Object.entries(query ?? {}).every(([key, condition]) => {
    if (key === '$or') return (condition as FakeDoc[]).some((sub) => matches(doc, sub));
    if (key === '$and') return (condition as FakeDoc[]).every((sub) => matches(doc, sub));

    const actual = valueAt(doc, key);

    if (condition !== null && typeof condition === 'object' && !(condition instanceof Date) && !Array.isArray(condition)) {
      if ('$in' in condition) return (condition.$in as any[]).some((value) => equals(actual, value));
      if ('$ne' in condition) return !equals(actual, condition.$ne);
      if ('$regex' in condition) {
        return new RegExp(condition.$regex, condition.$options ?? '').test(String(actual ?? ''));
      }
      return false;
    }

    return equals(actual, condition);
  });
}

/**
 * Create a fake model backed by its own document collection.
 */
export function createFakeModel() {
  const documents: FakeDoc[] = [];
  let sequence = 0;

  const clone = (doc: FakeDoc): FakeDoc => ({ ...doc });

  const wrap = (doc: FakeDoc): FakeDoc => {
    if (!doc.__fakeDoc) {
      Object.defineProperties(doc, {
        __fakeDoc: { value: true, enumerable: false },
        toObject: { value: () => ({ ...doc }), enumerable: false },
        save: { value: async () => doc, enumerable: false },
        deleteOne: {
          value: async () => {
            const index = documents.indexOf(doc);
            if (index >= 0) documents.splice(index, 1);
            return { deletedCount: index >= 0 ? 1 : 0 };
          },
          enumerable: false,
        },
      });
    }
    return doc;
  };

  const findQuery = (query: FakeDoc) => {
    let results = documents.filter((doc) => matches(doc, query));

    const api: any = {
      sort(spec: Record<string, number>) {
        const [field, direction] = Object.entries(spec)[0] ?? [];
        if (field) {
          results = [...results].sort((left, right) => {
            const a = left[field] instanceof Date ? left[field].getTime() : left[field];
            const b = right[field] instanceof Date ? right[field].getTime() : right[field];
            if (a === b) return 0;
            return (a > b ? 1 : -1) * (direction === 1 ? 1 : -1);
          });
        }
        return api;
      },
      skip(offset: number) {
        results = results.slice(offset);
        return api;
      },
      limit(count: number) {
        results = results.slice(0, count);
        return api;
      },
      select() {
        return Promise.resolve(results.map(clone));
      },
      lean() {
        return Promise.resolve(results.map(clone));
      },
    };

    return api;
  };

  const model: any = {
    async create(payload: FakeDoc) {
      sequence += 1;
      const doc: FakeDoc = { _id: payload._id ?? `fake-${sequence}`, ...payload };
      documents.push(doc);
      return wrap(doc);
    },

    find(query: FakeDoc = {}) {
      return findQuery(query);
    },

    findOne(query: FakeDoc = {}) {
      const doc = documents.find((candidate) => matches(candidate, query));
      return doc ? wrap(doc) : null;
    },

    async countDocuments(query: FakeDoc = {}) {
      return documents.filter((doc) => matches(doc, query)).length;
    },

    async deleteMany(query: FakeDoc = {}) {
      const keep = documents.filter((doc) => !matches(doc, query));
      const deletedCount = documents.length - keep.length;
      documents.length = 0;
      documents.push(...keep);
      return { deletedCount };
    },

    async aggregate(pipeline: FakeDoc[]) {
      let current = [...documents];

      for (const stage of pipeline) {
        if (stage.$match) {
          current = current.filter((doc) => matches(doc, stage.$match));
        }

        if (stage.$group) {
          const grouped: FakeDoc = { _id: null };
          for (const [field, spec] of Object.entries(stage.$group as FakeDoc)) {
            if (field === '_id' || !spec) continue;
            const sum = (spec as FakeDoc).$sum;
            if (typeof sum === 'string' && sum.startsWith('$')) {
              const path = sum.slice(1);
              grouped[field] = current.reduce((total, doc) => total + (Number(valueAt(doc, path)) || 0), 0);
            }
          }
          current = [grouped];
        }
      }

      return current;
    },

    async findByIdAndUpdate(id: string, update: FakeDoc) {
      const doc = documents.find((candidate) => String(candidate._id) === String(id));
      if (!doc) return null;

      if (update.$inc) {
        for (const [field, amount] of Object.entries(update.$inc as Record<string, number>)) {
          doc[field] = (Number(doc[field]) || 0) + amount;
        }
      }
      if (update.$set) Object.assign(doc, update.$set);

      return wrap(doc);
    },
  };

  return model;
}

/** Fake KBContent collection shared by every service in the test. */
export const fakeKBContent = createFakeModel();

/** Fake KBVersion collection shared by every service in the test. */
export const fakeKBVersion = createFakeModel();
