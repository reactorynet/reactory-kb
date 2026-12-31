/**
 * Regression suite for REACTORY-302016408/20261231/2999155702 (P1-FIX-05),
 * service level.
 *
 * `ArticleService.createArticle` / `updateArticle` accept `parentContent` and the
 * classroom course-package importer sends it for every nested child article.
 * The KBContent schema now declares the path (see
 * models/__tests__/KBContent.parentContent.test.ts for the strict-mode proof),
 * so the value has to travel from the service call to the document and back out
 * through `getArticle` - which is what the exporter reads when it rebuilds the
 * nested `articles[]` tree.
 *
 * The services run unmodified against an in-memory stand-in for the Mongoose
 * models (./support/fakeKBModels), so the assertions are about the documents the
 * services actually write.
 */

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    verbose: jest.fn(),
    silly: jest.fn(),
  },
}));

jest.mock('@reactory/server-modules/reactory-core/models', () => {
  const { fakeKBContent } = require('./support/fakeKBModels');
  return { __esModule: true, Content: fakeKBContent };
});

jest.mock('../../models', () => {
  const { fakeKBContent, fakeKBVersion } = require('./support/fakeKBModels');
  return {
    __esModule: true,
    KBContent: fakeKBContent,
    KBVersion: fakeKBVersion,
    KBComment: fakeKBContent,
    KBBookmark: fakeKBContent,
    KBAttachment: fakeKBContent,
    default: [fakeKBContent, fakeKBVersion],
  };
});

import ArticleService from '../ArticleService';
import KnowledgeBaseService from '../KnowledgeBaseService';
import { KBContent } from '../../models';
import { KBContentType, type ICreateArticleInput } from '../../types';

const fakeKBContent = KBContent as any;

const idOf = (doc: unknown): string => String((doc as { _id?: unknown })?._id ?? '');

const KB_ID = 'kb-course-1';
const NEW_KB_ID = 'kb-course-2';
const USER_ID = 'user-1';

const context: any = {
  user: { _id: USER_ID, roles: ['USER', 'ADMIN'], il8n: { locale: 'en' } },
  partner: { _id: 'partner-1', organization: 'org-1' },
  hasRole: (role: string): boolean => ['USER', 'ADMIN', 'SYSTEM'].includes(role),
  services: { core: { UserService: { findById: async (): Promise<null> => null } } },
  getService: (): null => null,
  log: jest.fn(),
};

const articleInput = (overrides: Partial<ICreateArticleInput> = {}): ICreateArticleInput => ({
  kbId: KB_ID,
  title: 'Linear Equations',
  content: '# Linear Equations\n\nSolve for x.',
  lng: 'en',
  ...overrides,
});

const seedKnowledgeBase = async (id: string, slug: string) => {
  await fakeKBContent.create({
    _id: id,
    title: `KB ${slug}`,
    slug,
    contentType: KBContentType.KNOWLEDGE_BASE,
    visibility: 'public',
    createdBy: USER_ID,
    createdAt: new Date(),
  });
};

describe('ArticleService - parentContent nesting (P1-FIX-05)', () => {
  let articleService: ArticleService;
  let kbService: KnowledgeBaseService;

  beforeEach(async () => {
    await fakeKBContent.deleteMany({});

    kbService = new KnowledgeBaseService({} as any, context);
    articleService = new ArticleService({} as any, context);
    articleService.setKBService(kbService);

    await seedKnowledgeBase(KB_ID, 'course-algebra');
    await seedKnowledgeBase(NEW_KB_ID, 'course-algebra-copy');
  });

  it('createArticle writes parentContent to the document it creates', async () => {
    const parent = await articleService.createArticle(articleInput());
    const child = await articleService.createArticle(
      articleInput({
        title: 'Worked Examples: Solving Linear Equations',
        content: 'x = 4',
        parentContent: idOf(parent),
      }),
    );

    expect(child.parentContent).toEqual(idOf(parent));

    const stored = await fakeKBContent.findOne({ _id: idOf(child) });
    expect(stored.parentContent).toEqual(idOf(parent));
  });

  it('getArticle returns the parentContent the exporter walks', async () => {
    const parent = await articleService.createArticle(articleInput());
    const child = await articleService.createArticle(
      articleInput({ title: 'Worked Examples', parentContent: idOf(parent) }),
    );

    const readBack = await articleService.getArticle(idOf(child));

    expect(readBack.parentContent).toEqual(idOf(parent));
  });

  it('leaves the root article without a parentContent', async () => {
    const parent = await articleService.createArticle(articleInput());

    const stored = await fakeKBContent.findOne({ _id: idOf(parent) });

    expect(parent.parentContent).toBeUndefined();
    expect(stored.parentContent).toBeUndefined();
  });

  it('updateArticle persists a new parentContent (mode: update re-import)', async () => {
    const parent = await articleService.createArticle(articleInput());
    const orphan = await articleService.createArticle(
      articleInput({ title: 'Worked Examples' }),
    );

    expect(orphan.parentContent).toBeUndefined();

    const updated = await articleService.updateArticle(idOf(orphan), {
      content: 'x = 4',
      parentContent: idOf(parent),
    });

    expect(updated.parentContent).toEqual(idOf(parent));

    const stored = await fakeKBContent.findOne({ _id: idOf(orphan) });
    expect(stored.parentContent).toEqual(idOf(parent));
  });

  it('keeps the nesting across an import into a new KB (parent -> child link intact)', async () => {
    // first import: parent + child
    const parent = await articleService.createArticle(articleInput());
    const child = await articleService.createArticle(
      articleInput({
        title: 'Worked Examples: Solving Linear Equations',
        content: 'x = 4',
        parentContent: idOf(parent),
      }),
    );

    // "export": the documents the exporter reads
    const exported = [parent, child].map((doc) => ({
      title: doc.title,
      content: doc.content,
      parentContent: doc.parentContent,
    }));

    // second import into a fresh KB, parent-first, remapping the parent id the
    // way the importer's walk(nodes, parentId) does
    const idMap = new Map<string, string>();
    const reimported: any[] = [];

    for (let index = 0; index < exported.length; index += 1) {
      const node = exported[index];
      const sourceId = idOf(index === 0 ? parent : child);
      const parentId = node.parentContent ? idMap.get(String(node.parentContent)) : undefined;
      const created = await articleService.createArticle(
        articleInput({
          kbId: NEW_KB_ID,
          title: node.title,
          content: node.content,
          parentContent: parentId,
        }),
      );
      idMap.set(sourceId, idOf(created));
      reimported.push(created);
    }

    expect(reimported[0].parentContent).toBeUndefined();
    expect(reimported[1].parentContent).toEqual(idOf(reimported[0]));
    // the link points at the NEW parent, not the one from the first KB
    expect(reimported[1].parentContent).not.toEqual(idOf(parent));

    // the exporter's ancestor walk finds the parent from the child
    const byId = new Map<string, any>(reimported.map((doc) => [idOf(doc), doc]));
    const walkedParent = byId.get(String(reimported[1].parentContent));

      expect(walkedParent?.title).toEqual('Linear Equations');
    expect(idOf(walkedParent)).toEqual(idOf(reimported[0]));
  });

  it('clears parentContent when null is passed (moves the article to the top level)', async () => {
    const parent = await articleService.createArticle(articleInput());
    const child = await articleService.createArticle(
      articleInput({ title: 'Worked Examples', parentContent: idOf(parent) }),
    );

    expect(child.parentContent).toEqual(idOf(parent));

    const moved = await articleService.updateArticle(idOf(child), { parentContent: null });

    expect(moved.parentContent).toBeNull();
    const stored = await fakeKBContent.findOne({ _id: idOf(child) });
    expect(stored.parentContent).toBeNull();

    // and it no longer shows up as a child of the old parent
    await expect(
      articleService.listArticles({ parentContentId: idOf(parent) }),
    ).resolves.toEqual([]);
  });

  it('leaves parentContent alone when the update does not mention it', async () => {
    const parent = await articleService.createArticle(articleInput());
    const child = await articleService.createArticle(
      articleInput({ title: 'Worked Examples', parentContent: idOf(parent) }),
    );

    const updated = await articleService.updateArticle(idOf(child), { content: 'changed' });

    expect(updated.parentContent).toEqual(idOf(parent));
  });

  // ---------------------------------------------------------------------------
  // Listing children (the downward half of the exporter's walk)
  // ---------------------------------------------------------------------------

  describe('listArticles({ parentContentId }) - children lookup', () => {
    it('returns the direct children of a parent article and nothing else', async () => {
      const parent = await articleService.createArticle(articleInput({ title: 'Linear Equations' }));
      const child = await articleService.createArticle(
        articleInput({
          title: 'Worked Examples: Solving Linear Equations',
          parentContent: idOf(parent),
        }),
      );
      const grandchild = await articleService.createArticle(
        articleInput({ title: 'Extra Practice', parentContent: idOf(child) }),
      );
      // an unrelated article: same KB, no parentContent
      await articleService.createArticle(articleInput({ title: 'Inequalities' }));

      const children = await articleService.listArticles({ parentContentId: idOf(parent) });

      // the child, and only the child - not the grandchild and not the root articles
      expect(children.map(idOf)).toEqual([idOf(child)]);
      expect(children.map(idOf)).not.toContain(idOf(grandchild));
      expect(children.map(idOf)).not.toContain(idOf(parent));
    });

    it('walks down a chain one level at a time, the way the exporter does', async () => {
      const parent = await articleService.createArticle(articleInput({ title: 'Linear Equations' }));
      const child = await articleService.createArticle(
        articleInput({ title: 'Worked Examples', parentContent: idOf(parent) }),
      );
      const grandchild = await articleService.createArticle(
        articleInput({ title: 'Extra Practice', parentContent: idOf(child) }),
      );

      const level1 = await articleService.listArticles({ parentContentId: idOf(parent) });
      const level2 = await articleService.listArticles({ parentContentId: idOf(child) });

      expect(level1.map(idOf)).toEqual([idOf(child)]);
      expect(level2.map(idOf)).toEqual([idOf(grandchild)]);
    });

    it('returns nothing for a leaf article (no children)', async () => {
      const leaf = await articleService.createArticle(articleInput({ title: 'Quadratics' }));

      await expect(
        articleService.listArticles({ parentContentId: idOf(leaf) }),
      ).resolves.toEqual([]);
    });

    it('can be narrowed to a knowledge base as well', async () => {
      const parent = await articleService.createArticle(articleInput({ title: 'Linear Equations' }));
      const child = await articleService.createArticle(
        articleInput({ title: 'Worked Examples', parentContent: idOf(parent) }),
      );

      const inKb = await articleService.listArticles({
        knowledgeBaseId: KB_ID,
        parentContentId: idOf(parent),
      });
      const inOtherKb = await articleService.listArticles({
        knowledgeBaseId: NEW_KB_ID,
        parentContentId: idOf(parent),
      });

      expect(inKb.map(idOf)).toEqual([idOf(child)]);
      expect(inOtherKb).toEqual([]);
    });
  });
});
