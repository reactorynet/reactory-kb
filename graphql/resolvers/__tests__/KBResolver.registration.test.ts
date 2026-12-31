/**
 * Regression suite for REACTORY-302016408/20261231/37939952 (LMS Readiness P1-FIX-04).
 *
 * Every KB GraphQL query resolved to null (or errored on a non-nullable field):
 *
 *   getArticle(id)                -> data.getArticle = null, no errors
 *   listKnowledgeBases            -> "Cannot return null for non-nullable field Query.listKnowledgeBases."
 *   getKBArticles / getKBStats / getKBCategories -> the same non-nullable error
 *
 * `graphql/resolvers/index.ts` default-exported the KBResolver CLASS. The server
 * merges a module's `graphDefinitions.Resolvers` into the global resolver map with
 * lodash `merge`, which copies only OWN ENUMERABLE properties - the
 * `prototype.resolver` map the @query / @mutation / @property decorators build is
 * not one of them, so the KB module contributed no resolvers at all. Every other
 * module exports `mergeGraphResolver([...classes])`, which harvests the class into
 * a plain resolver map; reactory-kb was the only one that did not.
 */

import fs from 'fs';
import path from 'path';
import { graphql } from 'graphql';
import { makeExecutableSchema } from '@graphql-tools/schema';

import KBResolver from '../index';
import KBTypeDefinitions from '../../types';

const KB_TYPES_DIR = path.join(__dirname, '..', '..', 'types', 'KB');

const sdlFieldNames = (file: string): string[] => {
  const source = fs.readFileSync(path.join(KB_TYPES_DIR, file), 'utf8');
  return Array.from(new Set(
    Array.from(source.matchAll(/^\s{2}([A-Za-z]\w*)\s*\(/gm)).map((match) => match[1]),
  )).sort();
};

describe('reactory-kb resolver registration', () => {
  it('exports a resolver map, not the decorated resolver class', () => {
    // The bug: the class was the default export, so lodash `merge` harvested nothing.
    expect(typeof KBResolver).toBe('object');
    expect(KBResolver).not.toBeNull();
    expect(Object.keys(KBResolver).length).toBeGreaterThan(0);
  });

  it('resolves every query declared in graphql/types/KB/Queries.graphql', () => {
    const declared = sdlFieldNames('Queries.graphql');
    expect(declared.length).toBeGreaterThan(0);

    const queryMap = (KBResolver as any).Query || {};
    const missing = declared.filter((field) => typeof queryMap[field] !== 'function');

    expect(missing).toEqual([]);
    // spot-check the queries named in the ticket
    ['getArticle', 'getKBArticles', 'listKnowledgeBases', 'getKBStats', 'getKBCategories']
      .forEach((field) => expect(typeof queryMap[field]).toBe('function'));
  });

  it('resolves every mutation declared in graphql/types/KB/Mutations.graphql', () => {
    const declared = sdlFieldNames('Mutations.graphql');
    expect(declared.length).toBeGreaterThan(0);

    const mutationMap = (KBResolver as any).Mutation || {};
    const missing = declared.filter((field) => typeof mutationMap[field] !== 'function');

    expect(missing).toEqual([]);
    expect(typeof mutationMap.createArticle).toBe('function');
    expect(typeof mutationMap.publishArticle).toBe('function');
  });

  it('carries the @property resolvers for the KB object types', () => {
    const map = KBResolver as any;
    expect(typeof map.KBContent?.id).toBe('function');
    expect(typeof map.KBContent?.author).toBe('function');
    expect(typeof map.KBComment?.author).toBe('function');
    expect(typeof map.KBVersion?.author).toBe('function');
  });

  it('is the map the module publishes as graphDefinitions.Resolvers', () => {
    // The module definition in index.ts is what the server reads; it must hand the
    // resolver COMPONENT (this file) over as `Resolvers`. Importing the module here
    // would pull the whole server module graph in (90s+), so the wiring is pinned at
    // the source level and the map itself is covered by the tests above.
    const moduleSource = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'index.ts'), 'utf8');

    expect(moduleSource).toMatch(/import resolvers from '\.\/graphql\/resolvers';/);
    expect(moduleSource).toMatch(/graphDefinitions:\s*\{[^}]*Resolvers:\s*resolvers/s);
  });
});

describe('reactory-kb resolver map executes against the KB schema', () => {
  const ARTICLE_SERVICE = 'kb.ArticleService@1.0.0';
  const KB_SERVICE = 'kb.KnowledgeBaseService@1.0.0';

  const article = {
    _id: 'article-1',
    slug: 'the-water-cycle',
    title: 'The Water Cycle',
    description: 'Evaporation, condensation and precipitation.',
    content: 'Water evaporates, condenses and precipitates.',
    tags: ['science', 'water-cycle'],
    contentType: 'article',
    status: 'published',
    published: true,
    knowledgeBase: 'kb-1',
    createdBy: { _id: 'tutor-1', firstName: 'Tu', lastName: 'Tor' },
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-02T00:00:00.000Z'),
  };

  const knowledgeBase = {
    _id: 'kb-1',
    slug: 'science-books',
    title: 'Science Books',
    content: 'A shelf of science books.',
    contentType: 'knowledge-base',
    published: true,
    createdBy: article.createdBy,
    createdAt: article.createdAt,
    updatedAt: article.updatedAt,
  };

  const makeContext = () => {
    const articleService = {
      getArticle: jest.fn(async (id: string) => (id === article._id ? article : null)),
    };
    const kbService = {
      listKnowledgeBases: jest.fn(async () => [knowledgeBase]),
      getKBArticles: jest.fn(async () => [article]),
      getKBStatistics: jest.fn(async () => ({
        totalArticles: 3,
        totalViews: 120,
        totalComments: 4,
        totalBookmarks: 2,
        languageCounts: [{ language: 'en', count: 3 }],
        recentActivity: [],
      })),
    };

    const context = {
      user: { _id: 'student-1', roles: ['USER'] },
      hasRole: jest.fn(() => true),
      log: jest.fn(),
      getService: jest.fn((serviceId: string) => {
        if (serviceId === ARTICLE_SERVICE) return articleService;
        if (serviceId === KB_SERVICE) return kbService;
        return undefined;
      }),
    } as any;

    return { articleService, kbService, context };
  };

  const buildSchema = () =>
    makeExecutableSchema({
      resolverValidationOptions: {
        requireResolversForResolveType: 'ignore',
        requireResolversForArgs: 'ignore',
        requireResolversForNonScalar: 'ignore',
        // The KB resolver class also declares comment mutations its SDL does not;
        // the server builds the schema with 'warn' for the same reason.
        requireResolversToMatchSchema: 'ignore',
      },
      typeDefs: [
        `
          scalar DateTime
          scalar JSON
          scalar Any
          scalar Upload
          type User { id: ID }
          type Comment { id: ID }
          type Query { _kbPlaceholder: String }
          type Mutation { _kbPlaceholder: String }
        `,
        ...(KBTypeDefinitions as string[]),
      ],
      resolvers: KBResolver as any,
    });

  it('getArticle returns the article for the classroom BOOK VIEW reader', async () => {
    // The exact selection set the classroom reader runs (forms/components/BookViewReader.tsx);
    // before the fix this answered `getArticle: null` for a published article.
    const { articleService, context } = makeContext();
    const schema = buildSchema();

    const result = await graphql({
      schema,
      source: `
        query getArticle($id: ID!) {
          getArticle(id: $id) {
            id
            title
            description
            content
            contentType
            tags
          }
        }
      `,
      variableValues: { id: article._id },
      contextValue: context,
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.getArticle).toEqual({
      id: 'article-1',
      title: 'The Water Cycle',
      description: 'Evaporation, condensation and precipitation.',
      content: article.content,
      contentType: 'article',
      tags: ['science', 'water-cycle'],
    });
    expect(articleService.getArticle).toHaveBeenCalledWith('article-1');
  });

  it('listKnowledgeBases, getKBArticles and getKBStats return data instead of null', async () => {
    const { kbService, context } = makeContext();
    const schema = buildSchema();

    const result = await graphql({
      schema,
      source: `
        query KBHome($kbId: ID!) {
          listKnowledgeBases { id title slug }
          getKBArticles(kbId: $kbId) { id title }
          getKBStats(kbId: $kbId) { totalArticles totalViews languageCounts { language count } }
        }
      `,
      variableValues: { kbId: 'kb-1' },
      contextValue: context,
    });

    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({
      listKnowledgeBases: [{ id: 'kb-1', title: 'Science Books', slug: 'science-books' }],
      getKBArticles: [{ id: 'article-1', title: 'The Water Cycle' }],
      getKBStats: {
        totalArticles: 3,
        totalViews: 120,
        languageCounts: [{ language: 'en', count: 3 }],
      },
    });
    expect(kbService.listKnowledgeBases).toHaveBeenCalledTimes(1);
    expect(kbService.getKBArticles).toHaveBeenCalledWith('kb-1', {});
    expect(kbService.getKBStatistics).toHaveBeenCalledWith('kb-1');
  });

  it('getArticle answers with null (not an error) when the article does not exist', async () => {
    const { context } = makeContext();
    const schema = buildSchema();

    const result = await graphql({
      schema,
      source: `query { getArticle(id: "missing") { id title } }`,
      contextValue: context,
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.getArticle).toBeNull();
  });
});
