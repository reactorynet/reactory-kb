/**
 * Regression suite for REACTORY-302016408/20261231/2999155702 (P1-FIX-05).
 *
 * The classroom course-package importer (`ReactoryClassroomCoursePackageImport`)
 * sends `parentContent: parentId ?? undefined` when it creates or updates a
 * nested child article, and the exporter (`ReactoryClassroomCoursePackageService`,
 * `articleKeyForLesson`) rebuilds the nested `articles[]` tree by walking the
 * `parentContent` ancestor chain.
 *
 * `KBContent` is a Mongoose discriminator on the base `Content` model, whose
 * schema has no `parentContent` path. Mongoose runs in strict mode, so the value
 * was dropped silently on create/save: an imported child article came back with
 * `parentContent === undefined`, the exporter then emitted `children: []` for
 * its parent and dropped the un-referenced child from `articles[]` - nesting did
 * not survive an export -> import round trip.
 *
 * What is asserted here is the schema itself, against the REAL Mongoose models
 * (no database needed: strict-mode stripping happens on the document, not in
 * Mongo). The base `Content` model is loaded from reactory-core, so the suite
 * exercises the exact discriminator merge the server performs at boot.
 */

// The reactory-core models index boots typeorm / tenant infrastructure on
// import, which a schema-only suite does not need. Load the real `Content` model
// directly (the discriminator host) and hand it to the KBContent module through
// the import specifier that module uses.
jest.mock('@reactory/server-modules/reactory-core/models', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Content = require('@reactory/server-modules/reactory-core/models/Content').default;
  return { __esModule: true, Content, default: Content };
});

import mongoose from 'mongoose';
import KBContent from '../KBContent';
import { KBContentType } from '../../types';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Content = require('@reactory/server-modules/reactory-core/models/Content').default;

const KB_ID = new mongoose.Types.ObjectId();
const PARENT_ID = new mongoose.Types.ObjectId();
const CHILD_ID = new mongoose.Types.ObjectId();
const GRANDCHILD_ID = new mongoose.Types.ObjectId();

const article = (overrides: Record<string, unknown> = {}): any =>
  new KBContent({
    title: 'Worked Examples: Solving Linear Equations',
    slug: 'linear-equations-worked',
    content: 'x = 4',
    contentType: KBContentType.ARTICLE,
    knowledgeBase: KB_ID,
    parent: KB_ID,
    ...overrides,
  } as any);

/** The plain object an export hands over, reusable as an import payload. */
const exportedShape = (doc: any): Record<string, any> => {
  const plain = { ...doc.toObject() };
  delete plain._id;
  delete plain.__v;
  return plain;
};

describe('KBContent schema - parentContent (P1-FIX-05)', () => {
  describe('schema declaration', () => {
    it('is not a path on the base Content schema (that is why strict mode ate it)', () => {
      expect(Content.schema.path('parentContent')).toBeUndefined();
    });

    it('declares parentContent as an ObjectId reference to Content', () => {
      const path: any = KBContent.schema.path('parentContent');

      expect(path).toBeDefined();
      expect(path.instance).toBe('ObjectId');
      expect(path.options.ref).toBe('Content');
    });

    it('indexes parentContent for the child lookups readers perform', () => {
      const indexes = KBContent.schema.indexes() as unknown as Array<[Record<string, number>, any]>;

      expect(indexes.some(([fields]) => fields.parentContent === 1)).toBe(true);
    });

    it('keeps the sibling hierarchy paths (parent, children, order) on the schema', () => {
      expect(KBContent.schema.path('parent')).toBeDefined();
      expect(KBContent.schema.path('children')).toBeDefined();
      expect(KBContent.schema.path('order')).toBeDefined();
    });
  });

  describe('strict mode (the actual failure mode)', () => {
    it('still drops an undeclared path - strict is on, so the declaration is what matters', () => {
      const doc = article({ notADeclaredField: 'should be dropped' });

      expect(doc.notADeclaredField).toBeUndefined();
      expect((doc.toObject() as any).notADeclaredField).toBeUndefined();
    });

    it('keeps parentContent on the document the importer creates', () => {
      const doc = article({ parentContent: PARENT_ID });

      expect(String(doc.parentContent)).toBe(String(PARENT_ID));
      // the shape ArticleService hands back (toObject) carries it too
      expect(String(doc.toObject().parentContent)).toBe(String(PARENT_ID));
    });

    it('accepts a plain hex string, as the importer sends it', () => {
      const doc = article({ parentContent: String(PARENT_ID) });

      expect(String(doc.parentContent)).toBe(String(PARENT_ID));
      expect(doc.parentContent).toBeInstanceOf(mongoose.Types.ObjectId);
    });

    it('validates without errors for a nested child article', () => {
      const doc = article({ parentContent: PARENT_ID });

      expect(doc.validateSync()).toBeUndefined();
    });

    it('leaves parentContent undefined for a top-level article (no regression)', () => {
      const doc = article();

      expect(doc.parentContent).toBeUndefined();
      expect((doc.toObject() as any).parentContent).toBeUndefined();
    });
  });

  describe('export -> import -> export round trip', () => {
    it('carries the parent link through a re-import into a new KB', () => {
      const child = article({ _id: CHILD_ID, parentContent: PARENT_ID });

      // export: the plain object the package builder hands over
      const exported = exportedShape(child);
      expect(String(exported.parentContent)).toBe(String(PARENT_ID));

      // import into a fresh KB: brand-new _id
      const reimported: any = new KBContent({
        ...exported,
        _id: new mongoose.Types.ObjectId(),
        knowledgeBase: new mongoose.Types.ObjectId(),
      } as any);

      expect(String(reimported.parentContent)).toBe(String(PARENT_ID));

      // export again - the second export agrees with the first
      expect(String(exportedShape(reimported).parentContent)).toBe(String(PARENT_ID));
    });

    it('keeps a three-level chain intact and walkable the way the exporter walks it', () => {
      const parent = article({
        _id: PARENT_ID,
        title: 'Linear Equations',
        slug: 'linear-equations',
      });
      const child = article({ _id: CHILD_ID, parentContent: PARENT_ID });
      const grandchild = article({
        _id: GRANDCHILD_ID,
        title: 'Extra Practice',
        slug: 'linear-equations-extra',
        parentContent: CHILD_ID,
      });

      // Re-import into a new KB the way the course-package importer does: the
      // package carries the nesting (children[]), the importer walks it
      // parent-first and sends `parentContent: <the id it just created for the
      // parent>`. The old ObjectIds cannot survive into a new KB, so they are
      // remapped here exactly as the importer's `walk(nodes, parentId)` does.
      const idMap = new Map<string, any>();
      const store = [parent, child, grandchild].map((doc) => {
        const originalParent = doc.parentContent ? String(doc.parentContent) : null;
        const parentId = originalParent ? idMap.get(originalParent) : undefined;

        expect(originalParent === null || Boolean(parentId)).toBe(true);

        const newId = new mongoose.Types.ObjectId();
        idMap.set(String(doc._id), newId);

        return new KBContent({
          ...exportedShape(doc),
          _id: newId,
          parentContent: parentId,
        } as any) as any;
      });

      expect(store[0].parentContent).toBeUndefined();
      expect(String(store[1].parentContent)).toBe(String(store[0]._id));
      expect(String(store[2].parentContent)).toBe(String(store[1]._id));

      // the exporter's ancestor walk: follow parentContent upwards from the leaf
      const byId = new Map<string, any>(store.map((doc) => [String(doc._id), doc]));
      const titles: string[] = [];
      let cursor: any = store[2];

      while (cursor?.parentContent) {
        titles.push(String(cursor.title));
        cursor = byId.get(String(cursor.parentContent));
        if (!cursor) break;
      }

      expect(titles).toEqual([
        'Extra Practice',
        'Worked Examples: Solving Linear Equations',
      ]);
      // the walk terminates on the root, whose parentContent is empty
      expect(String(cursor.title)).toBe('Linear Equations');
      expect(cursor.parentContent).toBeUndefined();
    });

    it('lets the parent be found by a parentContent query (child listing)', () => {
      const child = article({ parentContent: PARENT_ID });
      const { parentContent } = child.toObject();

      // what a "children of PARENT_ID" query filters on resolves to the parent id
      expect(String(parentContent)).toBe(String(PARENT_ID));
    });
  });
});
