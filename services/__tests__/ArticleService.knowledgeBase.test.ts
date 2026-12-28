/**
 * Regression suite for REACTORY-302016408/20261228/2743939906 (P1-00A / B7).
 *
 * `ArticleService.createArticle` wrote `parent: input.kbId` but never
 * `knowledgeBase: input.kbId`, and `knowledgeBase` is the field every KB reader
 * queries on (getKBArticles, getKBStatistics, getKBCategories,
 * deleteKnowledgeBase, AIIntegrationService.getArticlesForAI). An article made
 * by createArticle was therefore invisible to the KB that supposedly owns it.
 *
 * The services run unmodified against an in-memory stand-in for the Mongoose
 * models (./support/fakeKBModels), so the assertions are about the queries the
 * services actually execute.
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

// ArticleService / AIIntegrationService query the base Content model directly for
// AI consumption; give them the same in-memory collection as KBContent.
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
import AIIntegrationService from '../AIIntegrationService';
import { KBContent } from '../../models';
import { KBContentType, type ICreateArticleInput } from '../../types';

const fakeKBContent = KBContent as any;

/**
 * `IKBContent` declares `id`; the services hand back documents carrying the
 * Mongo `_id`, so read the id the way the runtime object actually stores it.
 */
const idOf = (doc: unknown): string => String((doc as { _id?: unknown })?._id ?? '');

const KB_ID = 'kb-course-1';
const OTHER_KB_ID = 'kb-course-2';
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
  title: 'Lesson One - Fractions',
  content: '# Fractions\n\nAn introduction.',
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

describe('ArticleService.createArticle - knowledgeBase linkage (P1-00A / B7)', () => {
  let articleService: ArticleService;
  let kbService: KnowledgeBaseService;
  let aiService: AIIntegrationService;

  beforeEach(async () => {
    await fakeKBContent.deleteMany({});

    articleService = new ArticleService({} as any, context);
    kbService = new KnowledgeBaseService({} as any, context);
    aiService = new AIIntegrationService({} as any, context);

    articleService.setKBService(kbService);

    await seedKnowledgeBase(KB_ID, 'course-fractions');
    await seedKnowledgeBase(OTHER_KB_ID, 'course-algebra');
  });

  it('writes knowledgeBase = input.kbId and keeps parent = input.kbId', async () => {
    const article = await articleService.createArticle(articleInput());

    expect(article.knowledgeBase).toEqual(KB_ID);
    // `parent` is still written: ArticleService.buildQuery filters on it.
    expect(article.parent).toEqual(KB_ID);

    const stored = await fakeKBContent.findOne({ _id: idOf(article) });
    expect(stored.knowledgeBase).toEqual(KB_ID);
  });

  it('makes the article visible to getKBArticles(kbId)', async () => {
    const article = await articleService.createArticle(articleInput());

    const articles = await kbService.getKBArticles(KB_ID);

    expect(articles).toHaveLength(1);
    expect(idOf(articles[0])).toEqual(idOf(article));

    // and it does not leak into another KB
    await expect(kbService.getKBArticles(OTHER_KB_ID)).resolves.toHaveLength(0);
  });

  it('is counted by getKBStatistics(kbId)', async () => {
    await articleService.createArticle(articleInput());

    const stats = await kbService.getKBStatistics(KB_ID);

    expect(stats.totalArticles).toBe(1);
    expect(stats.draftArticles).toBe(1);
    expect(stats.publishedArticles).toBe(0);
    expect(stats.availableLanguages).toContain('en');
  });

  it('leaves getKBCategories(kbId) listing only the KB categories', async () => {
    await articleService.createArticle(articleInput());
    await fakeKBContent.create({
      _id: 'category-1',
      title: 'Algebra',
      slug: 'algebra',
      contentType: KBContentType.CATEGORY,
      knowledgeBase: KB_ID,
      createdBy: USER_ID,
      createdAt: new Date(),
    });

    const categories = await kbService.getKBCategories(KB_ID);

    expect(categories).toHaveLength(1);
    expect(idOf(categories[0])).toEqual('category-1');
  });

  it('is removed by deleteKnowledgeBase(kbId)', async () => {
    await articleService.createArticle(articleInput());

    await kbService.deleteKnowledgeBase(KB_ID);

    const remainingArticles = await fakeKBContent.countDocuments({
      contentType: KBContentType.ARTICLE,
    });
    expect(remainingArticles).toBe(0);
    await expect(fakeKBContent.find({ _id: KB_ID }).lean()).resolves.toHaveLength(0);
  });

  it('is returned by AIIntegrationService.getArticlesForAI(kbId) once published', async () => {
    const article = await articleService.createArticle(articleInput());
    await articleService.publishArticle(idOf(article));

    const summaries = await aiService.getArticlesForAI(KB_ID);

    expect(summaries).toHaveLength(1);
    expect(summaries[0].title).toEqual('Lesson One - Fractions');
  });

  it('is still found by ArticleService.listArticles({ knowledgeBaseId }) via the parent filter', async () => {
    const article = await articleService.createArticle(articleInput());

    const listed = await articleService.listArticles({ knowledgeBaseId: KB_ID });

    expect(listed).toHaveLength(1);
    expect(idOf(listed[0])).toEqual(idOf(article));
  });
});
